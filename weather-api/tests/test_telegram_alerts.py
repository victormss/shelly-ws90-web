"""Unit tests for Telegram threshold alert evaluation and hysteresis."""

from contextlib import asynccontextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.schemas import WeatherIngest
from app.services.telegram.alerts import (
    ALERT_HYSTERESIS,
    _extract_present_metrics,
    evaluate_alerts_for_reading,
    evaluate_condition,
    should_reset_trigger,
    validate_alert_threshold,
)
from app.services.telegram.client import TelegramChatUnavailableError


def _session_factory(sessions: list[AsyncMock]):
    """Build an AsyncSessionLocal replacement yielding each mock session in sequence."""
    iterator = iter(sessions)

    @asynccontextmanager
    async def _ctx():
        yield next(iterator)

    return _ctx


def test_evaluate_condition_gte_and_lte():
    """evaluate_condition evaluates gte/lte boundaries and rejects unknown operators."""
    assert evaluate_condition(30.0, "gte", 30.0) is True
    assert evaluate_condition(30.1, "gte", 30.0) is True
    assert evaluate_condition(29.9, "gte", 30.0) is False

    assert evaluate_condition(5.0, "lte", 5.0) is True
    assert evaluate_condition(4.9, "lte", 5.0) is True
    assert evaluate_condition(5.1, "lte", 5.0) is False

    with pytest.raises(ValueError, match="Unsupported alert operator"):
        evaluate_condition(10.0, "eq", 10.0)


def test_should_reset_trigger_respects_hysteresis():
    """should_reset_trigger requires recovery past the metric hysteresis band."""
    temp_hyst = ALERT_HYSTERESIS["temperature"]
    assert temp_hyst == 0.5
    assert should_reset_trigger(29.6, "gte", 30.0, temp_hyst) is False
    assert should_reset_trigger(29.5, "gte", 30.0, temp_hyst) is True
    assert should_reset_trigger(5.4, "lte", 5.0, temp_hyst) is False
    assert should_reset_trigger(5.5, "lte", 5.0, temp_hyst) is True

    wind_hyst = ALERT_HYSTERESIS["wind_speed"]
    assert should_reset_trigger(38.1, "gte", 40.0, wind_hyst) is False
    assert should_reset_trigger(38.0, "gte", 40.0, wind_hyst) is True

    hum_hyst = ALERT_HYSTERESIS["humidity"]
    assert should_reset_trigger(31.9, "lte", 30.0, hum_hyst) is False
    assert should_reset_trigger(32.0, "lte", 30.0, hum_hyst) is True


@pytest.mark.parametrize(
    ("metric", "raw_value", "expected"),
    [
        ("temperature", "28.5", 28.5),
        ("temperature", "28,5", 28.5),
        ("temperature", " -10,2 ", -10.2),
        ("temperature", "-60", -60.0),
        ("temperature", "60", 60.0),
        ("wind_speed", "0", 0.0),
        ("wind_speed", "500", 500.0),
        ("humidity", "0", 0.0),
        ("humidity", "100", 100.0),
    ],
)
def test_validate_alert_threshold_valid_inputs(metric: str, raw_value: str, expected: float):
    """validate_alert_threshold parses dot and comma decimals within metric bounds."""
    assert validate_alert_threshold(metric, raw_value) == expected


@pytest.mark.parametrize(
    ("metric", "raw_value"),
    [
        ("temperature", ""),
        ("temperature", "   "),
        ("temperature", "abc"),
        ("temperature", "NaN"),
        ("temperature", "nan"),
        ("temperature", "Inf"),
        ("temperature", "-Inf"),
        ("temperature", "-Infinity"),
        ("temperature", "-60.1"),
        ("temperature", "60.1"),
        ("wind_speed", "-0.1"),
        ("wind_speed", "500.1"),
        ("humidity", "-0.1"),
        ("humidity", "100.1"),
        ("pressure", "1013"),
    ],
)
def test_validate_alert_threshold_rejects_invalid_and_out_of_range(metric: str, raw_value: str):
    """validate_alert_threshold rejects non-numeric, non-finite, and out-of-range inputs."""
    with pytest.raises(ValueError):
        validate_alert_threshold(metric, raw_value)


@pytest.mark.asyncio
async def test_evaluate_alerts_skips_none_metrics():
    """evaluate_alerts_for_reading exits early when no alertable metrics are present."""
    client = AsyncMock()
    settings = SimpleNamespace(telegram_enabled=True, telegram_bot_token="123:ABC", tz="Europe/Madrid")
    data = WeatherIngest(pressure=1013.0, rain=0.0)

    with (
        patch("app.services.telegram.alerts.get_settings", return_value=settings),
        patch("app.services.telegram.alerts.AsyncSessionLocal") as session_cls,
    ):
        await evaluate_alerts_for_reading(data, datetime.now(timezone.utc), client=client)

    session_cls.assert_not_called()
    client.send_message.assert_not_awaited()


@pytest.mark.asyncio
async def test_evaluate_alerts_claims_and_sends_notification_on_breach():
    """Breaching an un-triggered alert atomically claims it and sends a Telegram notification."""
    ts = datetime(2026, 12, 2, 14, 0, tzinfo=timezone.utc)
    select_res = MagicMock()
    select_res.fetchall.return_value = [
        SimpleNamespace(
            id=7,
            chat_id=1001,
            metric="temperature",
            operator="gte",
            threshold=30.0,
            is_triggered=False,
            cooldown_minutes=60,
        )
    ]
    claim_res = MagicMock()
    claim_res.scalar_one_or_none.return_value = 7

    db = AsyncMock()
    db.execute.side_effect = [select_res, claim_res]

    client = AsyncMock()
    settings = SimpleNamespace(telegram_enabled=True, telegram_bot_token="123:ABC", tz="Europe/Madrid")
    data = WeatherIngest(temperature=32.4, humidity=None, wind_speed=None)

    with (
        patch("app.services.telegram.alerts.get_settings", return_value=settings),
        patch("app.services.telegram.alerts.AsyncSessionLocal", _session_factory([db])),
    ):
        await evaluate_alerts_for_reading(data, ts, client=client)

    # Verify only non-None metric was queried
    assert db.execute.call_args_list[0].args[1] == {"metrics": ["temperature"]}
    db.commit.assert_awaited_once()
    client.send_message.assert_awaited_once()
    sent_kwargs = client.send_message.call_args.kwargs
    assert sent_kwargs["chat_id"] == 1001
    assert "32.4 °C" in sent_kwargs["text"]
    assert "30.0 °C" in sent_kwargs["text"]


@pytest.mark.asyncio
async def test_evaluate_alerts_respects_triggered_and_cooldown_antispam():
    """Already triggered alerts (above hysteresis) and unclaimed cooldown rows do not notify."""
    ts = datetime(2026, 12, 2, 14, 0, tzinfo=timezone.utc)
    select_res = MagicMock()
    select_res.fetchall.return_value = [
        SimpleNamespace(
            id=1,
            chat_id=1001,
            metric="temperature",
            operator="gte",
            threshold=30.0,
            is_triggered=True,
            cooldown_minutes=60,
        ),
        SimpleNamespace(
            id=2,
            chat_id=1002,
            metric="temperature",
            operator="gte",
            threshold=30.0,
            is_triggered=False,
            cooldown_minutes=60,
        ),
    ]
    claim_res = MagicMock()
    claim_res.scalar_one_or_none.return_value = None  # Cooldown or claimed elsewhere

    db = AsyncMock()
    db.execute.side_effect = [select_res, claim_res]

    client = AsyncMock()
    settings = SimpleNamespace(telegram_enabled=True, telegram_bot_token="123:ABC", tz="Europe/Madrid")
    data = WeatherIngest(temperature=31.0)

    with (
        patch("app.services.telegram.alerts.get_settings", return_value=settings),
        patch("app.services.telegram.alerts.AsyncSessionLocal", _session_factory([db])),
    ):
        await evaluate_alerts_for_reading(data, ts, client=client)

    assert db.execute.call_count == 2
    db.commit.assert_awaited_once()
    client.send_message.assert_not_awaited()


@pytest.mark.asyncio
async def test_evaluate_alerts_resets_trigger_below_hysteresis():
    """Triggered alerts reset is_triggered=FALSE once reading recovers past hysteresis."""
    ts = datetime(2026, 12, 2, 18, 0, tzinfo=timezone.utc)
    select_res = MagicMock()
    select_res.fetchall.return_value = [
        SimpleNamespace(
            id=9,
            chat_id=1001,
            metric="temperature",
            operator="gte",
            threshold=30.0,
            is_triggered=True,
            cooldown_minutes=60,
        )
    ]
    reset_res = MagicMock()

    db = AsyncMock()
    db.execute.side_effect = [select_res, reset_res]

    client = AsyncMock()
    settings = SimpleNamespace(telegram_enabled=True, telegram_bot_token="123:ABC", tz="Europe/Madrid")
    data = WeatherIngest(temperature=29.5)

    with (
        patch("app.services.telegram.alerts.get_settings", return_value=settings),
        patch("app.services.telegram.alerts.AsyncSessionLocal", _session_factory([db])),
    ):
        await evaluate_alerts_for_reading(data, ts, client=client)

    assert db.execute.call_count == 2
    assert db.execute.call_args_list[1].args[1] == {"ids": [9]}
    db.commit.assert_awaited_once()
    client.send_message.assert_not_awaited()


@pytest.mark.asyncio
async def test_evaluate_alerts_deactivates_user_on_chat_unavailable():
    """TelegramChatUnavailableError marks the unreachable chat_id inactive in DB."""
    ts = datetime(2026, 12, 2, 14, 0, tzinfo=timezone.utc)
    select_res = MagicMock()
    select_res.fetchall.return_value = [
        SimpleNamespace(
            id=5,
            chat_id=9999,
            metric="wind_speed",
            operator="gte",
            threshold=30.0,
            is_triggered=False,
            cooldown_minutes=60,
        )
    ]
    claim_res = MagicMock()
    claim_res.scalar_one_or_none.return_value = 5

    eval_db = AsyncMock()
    eval_db.execute.side_effect = [select_res, claim_res]

    deactivate_db = AsyncMock()

    client = AsyncMock()
    client.send_message.side_effect = TelegramChatUnavailableError("bot was blocked")
    settings = SimpleNamespace(telegram_enabled=True, telegram_bot_token="123:ABC", tz="Europe/Madrid")
    data = WeatherIngest(wind_speed=42.0)

    with (
        patch("app.services.telegram.alerts.get_settings", return_value=settings),
        patch("app.services.telegram.alerts.AsyncSessionLocal", _session_factory([eval_db, deactivate_db])),
    ):
        await evaluate_alerts_for_reading(data, ts, client=client)

    deactivate_db.execute.assert_awaited_once()
    assert deactivate_db.execute.call_args.args[1] == {"chat_ids": [9999]}
    deactivate_db.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_evaluate_alerts_enforces_allowlist_filtering():
    """Non-empty allowed_telegram_chat_ids filters SQL query and excludes non-allowed chats."""
    ts = datetime(2026, 12, 2, 14, 0, tzinfo=timezone.utc)
    select_res = MagicMock()
    select_res.fetchall.return_value = [
        SimpleNamespace(
            id=7,
            chat_id=1001,
            metric="temperature",
            operator="gte",
            threshold=30.0,
            is_triggered=False,
            cooldown_minutes=60,
        ),
        SimpleNamespace(
            id=8,
            chat_id=9999,
            metric="temperature",
            operator="gte",
            threshold=30.0,
            is_triggered=False,
            cooldown_minutes=60,
        ),
    ]
    claim_res = MagicMock()
    claim_res.scalar_one_or_none.return_value = 7

    db = AsyncMock()
    db.execute.side_effect = [select_res, claim_res]

    client = AsyncMock()
    settings = SimpleNamespace(
        telegram_enabled=True,
        telegram_bot_token="123:ABC",
        tz="Europe/Madrid",
        allowed_telegram_chat_ids={2002, 1001},
    )
    data = WeatherIngest(temperature=33.0)

    with (
        patch("app.services.telegram.alerts.get_settings", return_value=settings),
        patch("app.services.telegram.alerts.AsyncSessionLocal", _session_factory([db])),
    ):
        await evaluate_alerts_for_reading(data, ts, client=client)

    assert "u.chat_id = ANY(:allowed_ids)" in str(db.execute.call_args_list[0].args[0])
    assert db.execute.call_args_list[0].args[1] == {
        "metrics": ["temperature"],
        "allowed_ids": [1001, 2002],
    }
    client.send_message.assert_awaited_once()
    assert client.send_message.call_args.kwargs["chat_id"] == 1001


def test_extract_present_metrics_skips_non_finite_values():
    """_extract_present_metrics ignores NaN and Inf values even on unvalidated instances."""
    data = WeatherIngest.model_construct(
        temperature=float("nan"),
        humidity=float("inf"),
        wind_speed=14.2,
    )
    assert _extract_present_metrics(data) == {"wind_speed": 14.2}
