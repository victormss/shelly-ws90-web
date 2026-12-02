"""Unit tests for the Telegram webhook endpoint and bot update handlers."""

from contextlib import asynccontextmanager
from datetime import datetime, time, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from app.main import _fetch_telegram_bot_username, _register_telegram_bot, app
from app.models import TelegramAlert
from app.services.telegram.alerts import MAX_ALERTS_PER_USER
from app.services.telegram.client import TelegramAPIError
from app.services.telegram.formatters import _format_value, _format_wind_direction
from app.services.telegram.handlers import _parse_positive_int, handle_telegram_update
from app.services.telegram.scheduler import MAX_SCHEDULES_PER_USER


def _session_factory(sessions: list[AsyncMock]):
    """Build an AsyncSessionLocal replacement yielding each mock session in sequence."""
    iterator = iter(sessions)

    @asynccontextmanager
    async def _ctx():
        yield next(iterator)

    return _ctx


def _make_settings(**overrides):
    """Create a lightweight Settings-like object for Telegram tests."""
    defaults = {
        "telegram_enabled": True,
        "telegram_bot_token": "123456:TEST_TOKEN",
        "telegram_webhook_secret": "webhook-secret-xyz",
        "allowed_telegram_chat_ids": set(),
        "tz": "Europe/Madrid",
    }
    defaults.update(overrides)
    return SimpleNamespace(**defaults)


def _upsert_session(
    chat_state: str | None = None,
    state_data: dict | None = None,
    state_updated_at: datetime | None = None,
) -> AsyncMock:
    """Build a mock DB session for _upsert_user returning the given conversation state."""
    res = MagicMock()
    res.one.return_value = SimpleNamespace(
        chat_state=chat_state,
        chat_state_data=state_data,
        state_updated_at=state_updated_at,
    )
    db = AsyncMock()
    db.execute.return_value = res
    return db


def _scalars_result(items: list) -> MagicMock:
    """Build a SQLAlchemy-like Result whose .scalars().all() returns items."""
    scalars = MagicMock()
    scalars.all.return_value = items
    res = MagicMock()
    res.scalars.return_value = scalars
    return res


def _scalar_one_result(value) -> MagicMock:
    """Build a SQLAlchemy-like Result whose .scalar_one_or_none() returns value."""
    res = MagicMock()
    res.scalar_one_or_none.return_value = value
    return res


def _message_update(
    chat_id: int,
    text: str,
    chat_type: str = "private",
    first_name: str = "Victor",
    username: str = "victor",
) -> dict:
    """Build a Telegram message update payload."""
    return {
        "update_id": 100,
        "message": {
            "message_id": 1,
            "chat": {"id": chat_id, "type": chat_type},
            "from": {"id": chat_id, "first_name": first_name, "username": username},
            "text": text,
        },
    }


def _callback_update(
    chat_id: int,
    data: str,
    chat_type: str = "private",
    message_id: int = 50,
    cb_id: str = "cb-123",
) -> dict:
    """Build a Telegram callback_query update payload."""
    return {
        "update_id": 101,
        "callback_query": {
            "id": cb_id,
            "from": {"id": chat_id, "first_name": "Victor", "username": "victor"},
            "message": {
                "message_id": message_id,
                "chat": {"id": chat_id, "type": chat_type},
            },
            "data": data,
        },
    }


# ─── Webhook Endpoint Tests ───


@pytest.mark.asyncio
async def test_webhook_returns_404_when_disabled():
    """POST /api/telegram/webhook returns 404 when telegram_enabled is False."""
    settings = _make_settings(telegram_enabled=False)
    transport = httpx.ASGITransport(app=app)
    with patch("app.routers.telegram.get_settings", return_value=settings):
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.post("/api/telegram/webhook", json={"update_id": 1})

    assert resp.status_code == 404


@pytest.mark.asyncio
async def test_webhook_returns_503_when_secret_missing():
    """POST /api/telegram/webhook fails closed with 503 when webhook secret is unset."""
    settings = _make_settings(telegram_webhook_secret="")
    transport = httpx.ASGITransport(app=app)
    with patch("app.routers.telegram.get_settings", return_value=settings):
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.post("/api/telegram/webhook", json={"update_id": 1})

    assert resp.status_code == 503


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"X-Telegram-Bot-Api-Secret-Token": "wrong-secret"},
    ],
)
async def test_webhook_returns_403_on_missing_or_wrong_secret(headers: dict):
    """POST /api/telegram/webhook rejects missing or mismatched secret headers with 403."""
    settings = _make_settings()
    transport = httpx.ASGITransport(app=app)
    with patch("app.routers.telegram.get_settings", return_value=settings):
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.post("/api/telegram/webhook", headers=headers, json={"update_id": 1})

    assert resp.status_code == 403


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content",
    [
        b"{not-valid-json",
        b"[1, 2, 3]",
    ],
)
async def test_webhook_returns_400_on_invalid_or_non_dict_json(content: bytes):
    """POST /api/telegram/webhook returns 400 for malformed JSON or non-object JSON."""
    settings = _make_settings()
    transport = httpx.ASGITransport(app=app)
    headers = {
        "X-Telegram-Bot-Api-Secret-Token": settings.telegram_webhook_secret,
        "Content-Type": "application/json",
    }
    with patch("app.routers.telegram.get_settings", return_value=settings):
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.post("/api/telegram/webhook", headers=headers, content=content)

    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_webhook_valid_request_returns_ok_and_schedules_handler():
    """Valid webhook request returns 200 {'ok': True} and runs handle_telegram_update."""
    settings = _make_settings()
    update_payload = _message_update(chat_id=1001, text="/start")
    mock_client = MagicMock()
    prev_client = getattr(app.state, "telegram_client", None)
    app.state.telegram_client = mock_client

    transport = httpx.ASGITransport(app=app)
    try:
        with (
            patch("app.routers.telegram.get_settings", return_value=settings),
            patch("app.routers.telegram.handle_telegram_update", new=AsyncMock()) as mock_handler,
        ):
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                resp = await client.post(
                    "/api/telegram/webhook",
                    headers={"X-Telegram-Bot-Api-Secret-Token": settings.telegram_webhook_secret},
                    json=update_payload,
                )
    finally:
        if prev_client is None and hasattr(app.state, "telegram_client"):
            delattr(app.state, "telegram_client")
        elif prev_client is not None:
            app.state.telegram_client = prev_client

    assert resp.status_code == 200
    assert resp.json() == {"ok": True}
    mock_handler.assert_awaited_once_with(update_payload, mock_client)


# ─── Group Chat & Allowlist Tests ───


@pytest.mark.asyncio
@pytest.mark.parametrize("chat_type", ["group", "supergroup", "channel"])
async def test_handlers_ignore_non_private_chats(chat_type: str):
    """Messages and callbacks from groups or channels are silently ignored."""
    client = AsyncMock()
    settings = _make_settings()

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal") as session_cls,
    ):
        await handle_telegram_update(_message_update(-100, "/start", chat_type=chat_type), client)
        await handle_telegram_update(_callback_update(-100, "wx:now", chat_type=chat_type), client)

    session_cls.assert_not_called()
    client.send_message.assert_not_awaited()
    client.edit_message_text.assert_not_awaited()
    client.answer_callback_query.assert_not_awaited()


@pytest.mark.asyncio
async def test_handlers_allowlist_blocks_unauthorized_with_zero_db_writes():
    """Unauthorized users receive a polite denial and trigger zero DB operations."""
    client = AsyncMock()
    settings = _make_settings(allowed_telegram_chat_ids={1001})

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal") as session_cls,
    ):
        await handle_telegram_update(_message_update(9999, "/start"), client)
        await handle_telegram_update(_callback_update(9999, "wx:now"), client)

    session_cls.assert_not_called()
    client.send_message.assert_awaited_once()
    assert "restringido" in client.send_message.call_args.kwargs["text"]
    client.answer_callback_query.assert_awaited_once()
    assert client.answer_callback_query.call_args.kwargs["show_alert"] is True


@pytest.mark.asyncio
async def test_handlers_allowlist_allows_authorized_user():
    """Authorized user passes allowlist check and receives HTML-escaped /start welcome."""
    client = AsyncMock()
    settings = _make_settings(allowed_telegram_chat_ids={1001})
    sessions = [_upsert_session(), AsyncMock()]  # _upsert_user, _clear_state

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal", _session_factory(sessions)),
    ):
        await handle_telegram_update(
            _message_update(1001, "/start", first_name="<script>alert(1)</script>"),
            client,
        )

    client.send_message.assert_awaited_once()
    sent_text = client.send_message.call_args.kwargs["text"]
    assert "<script>" not in sent_text
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in sent_text
    assert client.send_message.call_args.kwargs["reply_markup"] is not None


# ─── Weather & Records Callbacks ───


@pytest.mark.asyncio
async def test_weather_and_records_callbacks():
    """wx:now, wx:today, and rec:weekly edit messages with formatted weather data."""
    ts = datetime(2026, 12, 2, 11, 0, tzinfo=timezone.utc)
    weather_row = SimpleNamespace(
        time=ts,
        temperature=18.5,
        humidity=60.0,
        pressure=1015.0,
        wind_speed=12.0,
        wind_direction=90.0,
        wind_gust=20.0,
        rain=0.0,
        uv_index=2.5,
        illuminance=25000.0,
    )

    # wx:now -> upsert + fetch_current_weather
    now_res = MagicMock()
    now_res.fetchone.return_value = weather_row
    now_db = AsyncMock()
    now_db.execute.return_value = now_res

    # wx:today -> upsert + fetch_today_summary (current + records + keys)
    today_cur = MagicMock()
    today_cur.fetchone.return_value = weather_row
    today_recs = MagicMock()
    today_recs.fetchall.return_value = [
        SimpleNamespace(metric="temperature", stat_type="max", value=19.2, recorded_at=ts),
    ]
    today_keys = MagicMock()
    today_keys.fetchall.return_value = [SimpleNamespace(period_key="2026-12-02")]
    today_db = AsyncMock()
    today_db.execute.side_effect = [today_cur, today_recs, today_keys]

    # rec:weekly -> upsert + fetch_period_records (records + keys)
    rec_rows = MagicMock()
    rec_rows.fetchall.return_value = [
        SimpleNamespace(metric="wind_gust", stat_type="max", value=45.0, recorded_at=ts),
    ]
    rec_keys = MagicMock()
    rec_keys.fetchall.return_value = [SimpleNamespace(period_key="2026-W49")]
    rec_db = AsyncMock()
    rec_db.execute.side_effect = [rec_rows, rec_keys]

    client = AsyncMock()
    settings = _make_settings()
    sessions = [
        _upsert_session(),
        now_db,
        _upsert_session(),
        today_db,
        _upsert_session(),
        rec_db,
    ]

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal", _session_factory(sessions)),
    ):
        await handle_telegram_update(_callback_update(1001, "wx:now"), client)
        await handle_telegram_update(_callback_update(1001, "wx:today"), client)
        await handle_telegram_update(_callback_update(1001, "rec:weekly"), client)

    assert client.edit_message_text.await_count == 3
    now_text = client.edit_message_text.call_args_list[0].kwargs["text"]
    today_text = client.edit_message_text.call_args_list[1].kwargs["text"]
    rec_text = client.edit_message_text.call_args_list[2].kwargs["text"]
    assert "18.5 °C" in now_text
    assert "Resumen de hoy" in today_text
    assert "19.2 °C" in today_text
    assert "Esta semana" in rec_text
    assert "45.0 km/h" in rec_text


# ─── Alert Wizard, Custom Input, IDOR, and Cap Tests ───


@pytest.mark.asyncio
async def test_alert_wizard_preset_flow_creates_alert():
    """al:new -> al:m:temperature -> al:op:temperature:gte -> al:set:temperature:gte:30 creates alert."""
    created_alert = SimpleNamespace(id=1, metric="temperature", operator="gte", threshold=30.0, enabled=True)

    # Step 1: al:new -> upsert + list_alerts
    list_db = AsyncMock()
    list_db.execute.return_value = _scalars_result([])

    # Step 4: al:set -> upsert + create_alert_tx (lock, existing, clear_state, updated)
    create_db = AsyncMock()
    create_db.add = MagicMock()
    create_db.execute.side_effect = [
        MagicMock(),
        _scalars_result([]),
        MagicMock(),
        _scalars_result([created_alert]),
    ]

    client = AsyncMock()
    settings = _make_settings()
    sessions = [
        _upsert_session(),
        list_db,
        _upsert_session(),
        _upsert_session(),
        _upsert_session(),
        create_db,
    ]

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal", _session_factory(sessions)),
    ):
        await handle_telegram_update(_callback_update(1001, "al:new"), client)
        await handle_telegram_update(_callback_update(1001, "al:m:temperature"), client)
        await handle_telegram_update(_callback_update(1001, "al:op:temperature:gte"), client)
        await handle_telegram_update(_callback_update(1001, "al:set:temperature:gte:30"), client)

    assert "FOR UPDATE" in str(create_db.execute.call_args_list[0].args[0])
    assert create_db.execute.call_args_list[0].args[1] == {"chat_id": 1001}
    added_obj = create_db.add.call_args.args[0]
    assert isinstance(added_obj, TelegramAlert)
    assert (added_obj.chat_id, added_obj.metric, added_obj.operator, added_obj.threshold) == (
        1001,
        "temperature",
        "gte",
        30.0,
    )
    assert "Alerta creada" in client.answer_callback_query.call_args_list[-1].kwargs["text"]
    assert "30.0 °C" in client.edit_message_text.call_args_list[-1].kwargs["text"]


@pytest.mark.asyncio
async def test_alert_custom_input_valid_and_invalid():
    """al:cust sets state; '27,5' creates alert while 'abc', 'NaN', '999' are rejected."""
    now = datetime.now(timezone.utc)
    list_db = AsyncMock()
    list_db.execute.return_value = _scalars_result([])
    set_state_db = AsyncMock()

    created_alert = SimpleNamespace(id=2, metric="temperature", operator="gte", threshold=27.5, enabled=True)
    create_db = AsyncMock()
    create_db.add = MagicMock()
    create_db.execute.side_effect = [
        MagicMock(),
        _scalars_result([]),
        MagicMock(),
        _scalars_result([created_alert]),
    ]

    state_data = {"metric": "temperature", "operator": "gte"}
    client = AsyncMock()
    settings = _make_settings()
    sessions = [
        _upsert_session(),
        list_db,
        set_state_db,
        _upsert_session("awaiting_alert_value", state_data, now),
        _upsert_session("awaiting_alert_value", state_data, now),
        _upsert_session("awaiting_alert_value", state_data, now),
        _upsert_session("awaiting_alert_value", state_data, now),
        create_db,
    ]

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal", _session_factory(sessions)),
    ):
        await handle_telegram_update(_callback_update(1001, "al:cust:temperature:gte"), client)
        for bad_val in ("abc", "NaN", "999"):
            await handle_telegram_update(_message_update(1001, bad_val), client)
        await handle_telegram_update(_message_update(1001, "27,5"), client)

    set_params = set_state_db.execute.call_args.args[1]
    assert set_params["state"] == "awaiting_alert_value"
    assert client.send_message.await_count == 4
    for idx in range(3):
        assert "⚠️" in client.send_message.call_args_list[idx].kwargs["text"]
    assert create_db.add.call_args.args[0].threshold == 27.5
    assert "Alerta creada correctamente" in client.send_message.call_args_list[3].kwargs["text"]


@pytest.mark.asyncio
async def test_alert_toggle_delete_ownership_and_idor():
    """al:tog and al:del enforce chat_id ownership and block IDOR attempts."""
    # Owned toggle succeeds; foreign toggle and foreign delete find no matching row
    owned_tog_db = AsyncMock()
    owned_tog_db.execute.side_effect = [_scalar_one_result(42), _scalars_result([])]

    idor_tog_db = AsyncMock()
    idor_tog_db.execute.side_effect = [_scalar_one_result(None), _scalars_result([])]

    idor_del_db = AsyncMock()
    idor_del_db.execute.side_effect = [_scalar_one_result(None), _scalars_result([])]

    client = AsyncMock()
    settings = _make_settings()
    sessions = [
        _upsert_session(),
        owned_tog_db,
        _upsert_session(),
        idor_tog_db,
        _upsert_session(),
        idor_del_db,
    ]

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal", _session_factory(sessions)),
    ):
        await handle_telegram_update(_callback_update(1001, "al:tog:42"), client)
        await handle_telegram_update(_callback_update(2002, "al:tog:42"), client)
        await handle_telegram_update(_callback_update(2002, "al:del:42"), client)

    # First execute on each mutation binds chat_id for ownership enforcement
    assert owned_tog_db.execute.call_args_list[0].args[1] == {"id": 42, "chat_id": 1001}
    assert idor_tog_db.execute.call_args_list[0].args[1] == {"id": 42, "chat_id": 2002}
    assert idor_del_db.execute.call_args_list[0].args[1] == {"id": 42, "chat_id": 2002}

    # Only the owned call edited the list; IDOR attempts got show_alert error
    assert client.edit_message_text.await_count == 1
    assert client.answer_callback_query.call_args_list[1].kwargs["show_alert"] is True
    assert "no encontrada" in client.answer_callback_query.call_args_list[1].kwargs["text"]
    assert client.answer_callback_query.call_args_list[2].kwargs["show_alert"] is True


@pytest.mark.asyncio
async def test_alert_max_cap_enforced():
    """MAX_ALERTS_PER_USER blocks both al:new and al:set when user is at capacity."""
    full_alerts = [
        SimpleNamespace(id=i, metric="temperature", operator="gte", threshold=30.0, enabled=True)
        for i in range(1, MAX_ALERTS_PER_USER + 1)
    ]

    new_list_db = AsyncMock()
    new_list_db.execute.return_value = _scalars_result(full_alerts)

    set_db = AsyncMock()
    set_db.add = MagicMock()
    set_db.execute.side_effect = [MagicMock(), _scalars_result(full_alerts), MagicMock()]

    client = AsyncMock()
    settings = _make_settings()
    sessions = [_upsert_session(), new_list_db, _upsert_session(), set_db]

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal", _session_factory(sessions)),
    ):
        await handle_telegram_update(_callback_update(1001, "al:new"), client)
        await handle_telegram_update(_callback_update(1001, "al:set:temperature:gte:30"), client)

    set_db.add.assert_not_called()
    assert client.answer_callback_query.call_args_list[0].kwargs["show_alert"] is True
    assert client.answer_callback_query.call_args_list[1].kwargs["show_alert"] is True


# ─── Schedule Wizard, Custom HH:MM, IDOR, and Cap Tests ───


@pytest.mark.asyncio
async def test_schedule_wizard_flow_creates_schedule():
    """sc:new -> sc:h:8 -> sc:m:8:30 -> sc:d:8:30:weekdays creates schedule."""
    created_sched = SimpleNamespace(id=5, notify_time=time(8, 30), days_mode="weekdays", enabled=True)

    list_db = AsyncMock()
    list_db.execute.return_value = _scalars_result([])

    create_db = AsyncMock()
    create_db.execute.side_effect = [
        MagicMock(),
        _scalars_result([]),
        _scalar_one_result(5),
        MagicMock(),
        _scalars_result([created_sched]),
    ]

    client = AsyncMock()
    settings = _make_settings()
    sessions = [
        _upsert_session(),
        list_db,
        _upsert_session(),
        _upsert_session(),
        _upsert_session(),
        create_db,
    ]

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal", _session_factory(sessions)),
    ):
        await handle_telegram_update(_callback_update(1001, "sc:new"), client)
        await handle_telegram_update(_callback_update(1001, "sc:h:8"), client)
        await handle_telegram_update(_callback_update(1001, "sc:m:8:30"), client)
        await handle_telegram_update(_callback_update(1001, "sc:d:8:30:weekdays"), client)

    assert "FOR UPDATE" in str(create_db.execute.call_args_list[0].args[0])
    assert create_db.execute.call_args_list[0].args[1] == {"chat_id": 1001}
    insert_params = create_db.execute.call_args_list[2].args[1]
    assert insert_params == {
        "chat_id": 1001,
        "notify_time": time(8, 30),
        "days_mode": "weekdays",
    }
    assert "Aviso programado" in client.answer_callback_query.call_args_list[-1].kwargs["text"]
    assert "08:30" in client.edit_message_text.call_args_list[-1].kwargs["text"]


@pytest.mark.asyncio
async def test_schedule_custom_time_valid_and_invalid():
    """sc:cust sets state; '08:15' shows day-mode keyboard while '25:99' is rejected."""
    now = datetime.now(timezone.utc)
    list_db = AsyncMock()
    list_db.execute.return_value = _scalars_result([])
    set_state_db = AsyncMock()
    clear_state_db = AsyncMock()

    client = AsyncMock()
    settings = _make_settings()
    sessions = [
        _upsert_session(),
        list_db,
        set_state_db,
        _upsert_session("awaiting_schedule_time", {}, now),
        _upsert_session("awaiting_schedule_time", {}, now),
        clear_state_db,
    ]

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal", _session_factory(sessions)),
    ):
        await handle_telegram_update(_callback_update(1001, "sc:cust"), client)
        await handle_telegram_update(_message_update(1001, "25:99"), client)
        await handle_telegram_update(_message_update(1001, "08:15"), client)

    assert set_state_db.execute.call_args.args[1]["state"] == "awaiting_schedule_time"
    assert "Formato de hora no válido" in client.send_message.call_args_list[0].kwargs["text"]
    ok_call = client.send_message.call_args_list[1].kwargs
    assert "08:15" in ok_call["text"]
    callbacks = [btn["callback_data"] for row in ok_call["reply_markup"]["inline_keyboard"] for btn in row]
    assert "sc:d:8:15:weekdays" in callbacks


@pytest.mark.asyncio
async def test_schedule_toggle_delete_ownership_and_idor():
    """sc:tog and sc:del enforce chat_id ownership and block IDOR attempts."""
    owned_del_db = AsyncMock()
    owned_del_db.execute.side_effect = [_scalar_one_result(7), _scalars_result([])]

    idor_tog_db = AsyncMock()
    idor_tog_db.execute.side_effect = [_scalar_one_result(None), _scalars_result([])]

    idor_del_db = AsyncMock()
    idor_del_db.execute.side_effect = [_scalar_one_result(None), _scalars_result([])]

    client = AsyncMock()
    settings = _make_settings()
    sessions = [
        _upsert_session(),
        owned_del_db,
        _upsert_session(),
        idor_tog_db,
        _upsert_session(),
        idor_del_db,
    ]

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal", _session_factory(sessions)),
    ):
        await handle_telegram_update(_callback_update(1001, "sc:del:7"), client)
        await handle_telegram_update(_callback_update(2002, "sc:tog:7"), client)
        await handle_telegram_update(_callback_update(2002, "sc:del:7"), client)

    assert owned_del_db.execute.call_args_list[0].args[1] == {"id": 7, "chat_id": 1001}
    assert idor_tog_db.execute.call_args_list[0].args[1] == {"id": 7, "chat_id": 2002}
    assert idor_del_db.execute.call_args_list[0].args[1] == {"id": 7, "chat_id": 2002}

    assert client.edit_message_text.await_count == 1
    assert client.answer_callback_query.call_args_list[1].kwargs["show_alert"] is True
    assert "no encontrado" in client.answer_callback_query.call_args_list[1].kwargs["text"]
    assert client.answer_callback_query.call_args_list[2].kwargs["show_alert"] is True


@pytest.mark.asyncio
async def test_schedule_max_cap_enforced():
    """MAX_SCHEDULES_PER_USER blocks sc:new and sc:d when user is at capacity."""
    full_schedules = [
        SimpleNamespace(id=i, notify_time=time(8 + i, 0), days_mode="daily", enabled=True)
        for i in range(1, MAX_SCHEDULES_PER_USER + 1)
    ]

    new_list_db = AsyncMock()
    new_list_db.execute.return_value = _scalars_result(full_schedules)

    create_db = AsyncMock()
    create_db.execute.side_effect = [MagicMock(), _scalars_result(full_schedules), MagicMock()]

    client = AsyncMock()
    settings = _make_settings()
    sessions = [_upsert_session(), new_list_db, _upsert_session(), create_db]

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal", _session_factory(sessions)),
    ):
        await handle_telegram_update(_callback_update(1001, "sc:new"), client)
        await handle_telegram_update(_callback_update(1001, "sc:d:8:30:daily"), client)

    assert create_db.execute.call_count == 3  # FOR UPDATE lock + existing SELECT + _CLEAR_STATE_SQL, no INSERT
    assert client.answer_callback_query.call_args_list[0].kwargs["show_alert"] is True
    assert client.answer_callback_query.call_args_list[1].kwargs["show_alert"] is True


# ─── Security Hardening Tests ───


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("1", 1),
        ("9223372036854775807", 9_223_372_036_854_775_807),
        ("0", None),
        ("-5", None),
        ("+1", None),
        (" 1 ", None),
        ("9223372036854775808", None),
        ("١٢٣", None),
        ("abc", None),
        ("", None),
    ],
)
def test_parse_positive_int_bounds_and_ascii(raw: str, expected: int | None):
    """_parse_positive_int enforces ASCII digits and signed 64-bit integer bounds."""
    assert _parse_positive_int(raw) == expected


@pytest.mark.asyncio
async def test_callback_query_rejects_bool_ids_and_sender_mismatch():
    """Callbacks with bool message_id/from.id or mismatched from.id are ignored with zero DB writes."""
    client = AsyncMock()
    settings = _make_settings()

    bool_msg_id = _callback_update(1001, "wx:now", message_id=True)  # type: ignore[arg-type]
    bool_from_id = {
        "update_id": 102,
        "callback_query": {
            "id": "cb-bool",
            "from": {"id": True},
            "message": {"message_id": 50, "chat": {"id": 1, "type": "private"}},
            "data": "wx:now",
        },
    }
    mismatch_from_id = {
        "update_id": 103,
        "callback_query": {
            "id": "cb-mismatch",
            "from": {"id": 2002},
            "message": {"message_id": 50, "chat": {"id": 1001, "type": "private"}},
            "data": "wx:now",
        },
    }

    with (
        patch("app.services.telegram.handlers.get_settings", return_value=settings),
        patch("app.services.telegram.handlers.AsyncSessionLocal") as session_cls,
    ):
        await handle_telegram_update(bool_msg_id, client)
        await handle_telegram_update(bool_from_id, client)
        await handle_telegram_update(mismatch_from_id, client)

    session_cls.assert_not_called()
    client.answer_callback_query.assert_not_awaited()
    client.edit_message_text.assert_not_awaited()


@pytest.mark.parametrize("bad_val", [None, float("nan"), float("inf"), float("-inf")])
def test_formatters_return_nd_for_non_finite_values(bad_val):
    """_format_value and _format_wind_direction return 'N/D' for None or non-finite values."""
    assert _format_value(bad_val, "°C", 1) == "N/D"
    assert _format_wind_direction(bad_val) == "N/D"


@pytest.mark.asyncio
async def test_register_telegram_bot_uses_autocommit_and_invalidates_on_unlock_failure():
    """_register_telegram_bot sets AUTOCOMMIT and invalidates conn if advisory unlock fails."""
    conn = AsyncMock()
    conn.scalar.return_value = True
    conn.execute.side_effect = RuntimeError("connection lost")

    @asynccontextmanager
    async def _connect():
        yield conn

    fake_engine = MagicMock()
    fake_engine.connect = _connect
    client = AsyncMock()
    fake_settings = SimpleNamespace(telegram_webhook_url="", telegram_webhook_secret="")

    with (
        patch("app.main.engine", fake_engine),
        patch("app.main.settings", fake_settings),
    ):
        await _register_telegram_bot(client)

    conn.execution_options.assert_awaited_once_with(isolation_level="AUTOCOMMIT")
    client.set_my_commands.assert_awaited_once()
    conn.invalidate.assert_awaited_once()


# ─── Public Info Endpoint & Startup Bot Username Tests ───


@pytest.mark.asyncio
async def test_telegram_info_when_disabled():
    """GET /api/telegram/info returns disabled metadata when Telegram is off."""
    settings = _make_settings(telegram_enabled=False)
    transport = httpx.ASGITransport(app=app)
    with patch("app.routers.telegram.get_settings", return_value=settings):
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.get("/api/telegram/info")

    assert resp.status_code == 200
    assert resp.json() == {"enabled": False, "username": None, "url": None}


@pytest.mark.asyncio
async def test_telegram_info_enabled_with_cached_username():
    """GET /api/telegram/info returns cached username and t.me link without calling getMe or exposing secrets."""
    settings = _make_settings(allowed_telegram_chat_ids={1001, 2002})
    mock_client = AsyncMock()
    prev_client = getattr(app.state, "telegram_client", None)
    prev_username = getattr(app.state, "telegram_bot_username", None)
    app.state.telegram_client = mock_client
    app.state.telegram_bot_username = "meteo_ws90_bot"

    transport = httpx.ASGITransport(app=app)
    try:
        with patch("app.routers.telegram.get_settings", return_value=settings):
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                resp = await client.get("/api/telegram/info")
    finally:
        app.state.telegram_client = prev_client
        app.state.telegram_bot_username = prev_username

    assert resp.status_code == 200
    assert resp.json() == {
        "enabled": True,
        "username": "meteo_ws90_bot",
        "url": "https://t.me/meteo_ws90_bot",
    }
    mock_client.get_me.assert_not_awaited()
    raw_body = resp.text
    assert settings.telegram_bot_token not in raw_body
    assert settings.telegram_webhook_secret not in raw_body
    assert "1001" not in raw_body
    assert "2002" not in raw_body


@pytest.mark.asyncio
async def test_telegram_info_lazy_lookup_when_cached_username_missing():
    """GET /api/telegram/info lazily calls getMe when cached username is None and caches valid result."""
    settings = _make_settings()
    mock_client = AsyncMock()
    mock_client.get_me.return_value = {"ok": True, "result": {"username": "meteo_lazy_bot"}}
    prev_client = getattr(app.state, "telegram_client", None)
    prev_username = getattr(app.state, "telegram_bot_username", None)
    app.state.telegram_client = mock_client
    app.state.telegram_bot_username = None

    transport = httpx.ASGITransport(app=app)
    try:
        with patch("app.routers.telegram.get_settings", return_value=settings):
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                resp = await client.get("/api/telegram/info")
        cached_after = app.state.telegram_bot_username
    finally:
        app.state.telegram_client = prev_client
        app.state.telegram_bot_username = prev_username

    assert resp.status_code == 200
    assert resp.json() == {
        "enabled": True,
        "username": "meteo_lazy_bot",
        "url": "https://t.me/meteo_lazy_bot",
    }
    assert cached_after == "meteo_lazy_bot"
    mock_client.get_me.assert_awaited_once()


@pytest.mark.asyncio
async def test_telegram_info_fallback_when_get_me_raises_api_error():
    """GET /api/telegram/info returns username=None and url=None safely when getMe raises TelegramAPIError."""
    settings = _make_settings()
    mock_client = AsyncMock()
    mock_client.get_me.side_effect = TelegramAPIError("Telegram API error on getMe (502): Bad Gateway")
    prev_client = getattr(app.state, "telegram_client", None)
    prev_username = getattr(app.state, "telegram_bot_username", None)
    app.state.telegram_client = mock_client
    app.state.telegram_bot_username = None

    transport = httpx.ASGITransport(app=app)
    try:
        with patch("app.routers.telegram.get_settings", return_value=settings):
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                resp = await client.get("/api/telegram/info")
        cached_after = app.state.telegram_bot_username
    finally:
        app.state.telegram_client = prev_client
        app.state.telegram_bot_username = prev_username

    assert resp.status_code == 200
    assert resp.json() == {"enabled": True, "username": None, "url": None}
    assert cached_after is None
    mock_client.get_me.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_username", ["ab", "bad/bot", "bot\n", "a" * 65])
async def test_telegram_info_rejects_invalid_cached_username(bad_username: str):
    """GET /api/telegram/info suppresses invalid bot usernames before constructing t.me URLs."""
    settings = _make_settings()
    prev_username = getattr(app.state, "telegram_bot_username", None)
    app.state.telegram_bot_username = bad_username

    transport = httpx.ASGITransport(app=app)
    try:
        with patch("app.routers.telegram.get_settings", return_value=settings):
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                resp = await client.get("/api/telegram/info")
    finally:
        app.state.telegram_bot_username = prev_username

    assert resp.status_code == 200
    assert resp.json() == {"enabled": True, "username": None, "url": None}


@pytest.mark.asyncio
async def test_fetch_telegram_bot_username_valid_and_exception_safe(caplog):
    """_fetch_telegram_bot_username validates username and logs only exception class on failure."""
    client = AsyncMock()
    client.get_me.return_value = {"ok": True, "result": {"username": "meteo_prod_bot"}}
    assert await _fetch_telegram_bot_username(client) == "meteo_prod_bot"

    client.get_me.return_value = {"ok": True, "result": {"username": "invalid-bot!"}}
    assert await _fetch_telegram_bot_username(client) is None

    client.get_me.side_effect = TelegramAPIError("secret-should-not-be-logged")
    with caplog.at_level("WARNING"):
        assert await _fetch_telegram_bot_username(client) is None

    assert "TelegramAPIError" in caplog.text
    assert "secret-should-not-be-logged" not in caplog.text
