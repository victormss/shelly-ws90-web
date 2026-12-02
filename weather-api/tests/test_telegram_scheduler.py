"""Unit tests for the Telegram scheduled daily weather report dispatcher."""

from contextlib import asynccontextmanager
from datetime import date, datetime, time, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.services.telegram.client import TelegramChatUnavailableError
from app.services.telegram.scheduler import (
    compute_due_window,
    day_matches_mode,
    process_due_schedules,
)


def _session_factory(sessions: list[AsyncMock]):
    """Build an AsyncSessionLocal replacement yielding each mock session in sequence."""
    iterator = iter(sessions)

    @asynccontextmanager
    async def _ctx():
        yield next(iterator)

    return _ctx


@pytest.mark.parametrize(
    ("dt", "expected_daily", "expected_weekdays", "expected_weekends"),
    [
        # 2026-11-30 is Monday .. 2026-12-04 is Friday
        (datetime(2026, 11, 30, 8, 0), True, True, False),
        (datetime(2026, 12, 2, 8, 0), True, True, False),
        (datetime(2026, 12, 4, 8, 0), True, True, False),
        # 2026-12-05 is Saturday, 2026-12-06 is Sunday
        (datetime(2026, 12, 5, 8, 0), True, False, True),
        (datetime(2026, 12, 6, 8, 0), True, False, True),
    ],
)
def test_day_matches_mode(
    dt: datetime,
    expected_daily: bool,
    expected_weekdays: bool,
    expected_weekends: bool,
):
    """day_matches_mode correctly distinguishes daily, weekdays, weekends, and unknown modes."""
    assert day_matches_mode(dt, "daily") is expected_daily
    assert day_matches_mode(dt, "weekdays") is expected_weekdays
    assert day_matches_mode(dt, "weekends") is expected_weekends
    assert day_matches_mode(dt, "invalid") is False


def test_compute_due_window_normal_and_midnight_clamping():
    """compute_due_window subtracts 15 minutes and clamps at 00:00:00 across midnight."""
    normal_start, normal_end = compute_due_window(datetime(2026, 12, 2, 8, 30, 0))
    assert (normal_start, normal_end) == (time(8, 15, 0), time(8, 30, 0))

    midnight_start, midnight_end = compute_due_window(datetime(2026, 12, 2, 0, 5, 0))
    assert (midnight_start, midnight_end) == (time(0, 0, 0), time(0, 5, 0))

    exact_start, exact_end = compute_due_window(datetime(2026, 12, 2, 0, 0, 0))
    assert (exact_start, exact_end) == (time(0, 0, 0), time(0, 0, 0))


@pytest.mark.asyncio
async def test_process_due_schedules_noop_when_disabled():
    """process_due_schedules returns 0 without DB calls when Telegram is disabled."""
    settings = SimpleNamespace(telegram_enabled=False, telegram_bot_token=None, tz="Europe/Madrid")

    with (
        patch("app.services.telegram.scheduler.get_settings", return_value=settings),
        patch("app.services.telegram.scheduler.AsyncSessionLocal") as session_cls,
    ):
        count = await process_due_schedules()

    assert count == 0
    session_cls.assert_not_called()


@pytest.mark.asyncio
async def test_process_due_schedules_returns_zero_when_no_rows_claimed():
    """process_due_schedules returns 0 and sends nothing when atomic claim yields no rows."""
    claim_res = MagicMock()
    claim_res.fetchall.return_value = []
    db = AsyncMock()
    db.execute.return_value = claim_res

    client = AsyncMock()
    settings = SimpleNamespace(telegram_enabled=True, telegram_bot_token="123:ABC", tz="Europe/Madrid")

    with (
        patch("app.services.telegram.scheduler.get_settings", return_value=settings),
        patch("app.services.telegram.scheduler.AsyncSessionLocal", _session_factory([db])),
    ):
        count = await process_due_schedules(
            now_utc=datetime(2026, 12, 2, 7, 30, tzinfo=timezone.utc),
            client=client,
        )

    assert count == 0
    db.commit.assert_awaited_once()
    client.send_message.assert_not_awaited()


@pytest.mark.asyncio
async def test_process_due_schedules_sends_madrid_report_to_claimed_chats():
    """process_due_schedules converts UTC to Europe/Madrid, claims schedules, and dispatches reports."""
    # 2026-12-01 23:30 UTC == 2026-12-02 00:30 Europe/Madrid (Wednesday, UTC+1)
    now_utc = datetime(2026, 12, 1, 23, 30, tzinfo=timezone.utc)
    reading_ts = datetime(2026, 12, 1, 23, 25, tzinfo=timezone.utc)

    claim_res = MagicMock()
    claim_res.fetchall.return_value = [
        SimpleNamespace(id=1, chat_id=101, notify_time=time(0, 30)),
        SimpleNamespace(id=2, chat_id=202, notify_time=time(0, 20)),
    ]

    weather_row = SimpleNamespace(
        time=reading_ts,
        temperature=11.2,
        humidity=78.0,
        pressure=1018.0,
        wind_speed=6.5,
        wind_direction=180.0,
        wind_gust=12.0,
        rain=0.0,
        uv_index=0.0,
        illuminance=0.0,
    )
    current_res = MagicMock()
    current_res.fetchone.return_value = weather_row

    records_res = MagicMock()
    records_res.fetchall.return_value = [
        SimpleNamespace(metric="temperature", stat_type="min", value=10.8, recorded_at=reading_ts),
    ]
    keys_res = MagicMock()
    keys_res.fetchall.return_value = [SimpleNamespace(period_key="2026-12-02")]

    db = AsyncMock()
    db.execute.side_effect = [claim_res, current_res, records_res, keys_res]

    client = AsyncMock()
    settings = SimpleNamespace(telegram_enabled=True, telegram_bot_token="123:ABC", tz="Europe/Madrid")

    with (
        patch("app.services.telegram.scheduler.get_settings", return_value=settings),
        patch("app.services.telegram.scheduler.AsyncSessionLocal", _session_factory([db])),
    ):
        count = await process_due_schedules(now_utc=now_utc, client=client)

    assert count == 2
    claim_params = db.execute.call_args_list[0].args[1]
    assert claim_params == {
        "today": date(2026, 12, 2),
        "now_time": time(0, 30),
        "window_start": time(0, 15),
        "matching_modes": ["daily", "weekdays"],
    }
    db.commit.assert_awaited_once()
    assert client.send_message.await_count == 2
    assert [c.kwargs["chat_id"] for c in client.send_message.call_args_list] == [101, 202]
    sent_text = client.send_message.call_args_list[0].kwargs["text"]
    assert "Aviso meteorológico programado" in sent_text
    assert "11.2 °C" in sent_text


@pytest.mark.asyncio
async def test_process_due_schedules_deactivates_unavailable_user():
    """process_due_schedules marks a user inactive when Telegram rejects delivery."""
    now_utc = datetime(2026, 12, 2, 7, 30, tzinfo=timezone.utc)
    claim_res = MagicMock()
    claim_res.fetchall.return_value = [
        SimpleNamespace(id=1, chat_id=101, notify_time=time(8, 30)),
        SimpleNamespace(id=2, chat_id=202, notify_time=time(8, 30)),
    ]
    empty_current = MagicMock()
    empty_current.fetchone.return_value = None
    records_res = MagicMock()
    records_res.fetchall.return_value = []
    keys_res = MagicMock()
    keys_res.fetchall.return_value = []

    claim_db = AsyncMock()
    claim_db.execute.side_effect = [
        claim_res,
        empty_current,
        records_res,
        keys_res,
    ]
    deactivate_db = AsyncMock()

    client = AsyncMock()
    client.send_message.side_effect = [
        TelegramChatUnavailableError("chat not found"),
        {"ok": True},
    ]
    settings = SimpleNamespace(telegram_enabled=True, telegram_bot_token="123:ABC", tz="Europe/Madrid")

    with (
        patch("app.services.telegram.scheduler.get_settings", return_value=settings),
        patch(
            "app.services.telegram.scheduler.AsyncSessionLocal",
            _session_factory([claim_db, deactivate_db]),
        ),
    ):
        count = await process_due_schedules(now_utc=now_utc, client=client)

    assert count == 2
    deactivate_db.execute.assert_awaited_once()
    assert deactivate_db.execute.call_args.args[1] == {"chat_ids": [101]}
    deactivate_db.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_process_due_schedules_enforces_allowlist_filtering():
    """Non-empty allowed_telegram_chat_ids filters due schedule claim and excludes non-allowed chats."""
    now_utc = datetime(2026, 12, 2, 7, 30, tzinfo=timezone.utc)
    claim_res = MagicMock()
    claim_res.fetchall.return_value = [
        SimpleNamespace(id=1, chat_id=101, notify_time=time(8, 30)),
        SimpleNamespace(id=2, chat_id=999, notify_time=time(8, 30)),
    ]
    empty_current = MagicMock()
    empty_current.fetchone.return_value = None
    records_res = MagicMock()
    records_res.fetchall.return_value = []
    keys_res = MagicMock()
    keys_res.fetchall.return_value = []

    claim_db = AsyncMock()
    claim_db.execute.side_effect = [claim_res, empty_current, records_res, keys_res]

    client = AsyncMock()
    settings = SimpleNamespace(
        telegram_enabled=True,
        telegram_bot_token="123:ABC",
        tz="Europe/Madrid",
        allowed_telegram_chat_ids={202, 101},
    )

    with (
        patch("app.services.telegram.scheduler.get_settings", return_value=settings),
        patch("app.services.telegram.scheduler.AsyncSessionLocal", _session_factory([claim_db])),
    ):
        count = await process_due_schedules(now_utc=now_utc, client=client)

    assert count == 1
    assert "u.chat_id = ANY(:allowed_ids)" in str(claim_db.execute.call_args_list[0].args[0])
    assert claim_db.execute.call_args_list[0].args[1]["allowed_ids"] == [101, 202]
    client.send_message.assert_awaited_once()
    assert client.send_message.call_args.kwargs["chat_id"] == 101
