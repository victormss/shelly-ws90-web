"""Unit tests for the shared weather query domain service."""

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.schemas import WeatherPeriodRecordsResponse, WeatherResponse
from app.services.weather_queries import (
    degrees_to_cardinal,
    fetch_current_weather,
    fetch_period_records,
    fetch_today_summary,
)


@pytest.mark.parametrize(
    ("degrees", "expected"),
    [
        (0.0, "N"),
        (22.4, "N"),
        (337.5, "N"),
        (359.9, "N"),
        (45.0, "NE"),
        (90.0, "E"),
        (135.0, "SE"),
        (180.0, "S"),
        (225.0, "SO"),
        (270.0, "O"),
        (315.0, "NO"),
        # Wrap-around >= 360 and negative degrees
        (360.0, "N"),
        (405.0, "NE"),
        (720.0, "N"),
        (-45.0, "NO"),
        (-90.0, "O"),
        (-180.0, "S"),
    ],
)
def test_degrees_to_cardinal_abbreviations(degrees: float, expected: str):
    """degrees_to_cardinal maps azimuths, wrap-around, and negatives to Spanish abbreviations."""
    assert degrees_to_cardinal(degrees) == expected


@pytest.mark.parametrize(
    ("degrees", "expected"),
    [
        (0.0, "norte"),
        (45.0, "noreste"),
        (90.0, "este"),
        (135.0, "sureste"),
        (180.0, "sur"),
        (225.0, "suroeste"),
        (270.0, "oeste"),
        (315.0, "noroeste"),
    ],
)
def test_degrees_to_cardinal_full_names(degrees: float, expected: str):
    """degrees_to_cardinal returns full Spanish sector names when full_name=True."""
    assert degrees_to_cardinal(degrees, full_name=True) == expected


@pytest.mark.parametrize("degrees", [None, float("nan"), float("inf"), float("-inf")])
def test_degrees_to_cardinal_invalid_returns_nd(degrees):
    """degrees_to_cardinal returns 'N/D' for None or non-finite values."""
    assert degrees_to_cardinal(degrees) == "N/D"
    assert degrees_to_cardinal(degrees, full_name=True) == "N/D"


@pytest.mark.asyncio
async def test_fetch_current_weather_populated():
    """fetch_current_weather maps the latest DB row into a WeatherResponse."""
    ts = datetime(2026, 12, 2, 10, 15, tzinfo=timezone.utc)
    result = MagicMock()
    result.fetchone.return_value = SimpleNamespace(
        time=ts,
        temperature=19.4,
        humidity=62.0,
        pressure=1016.2,
        wind_speed=11.5,
        wind_direction=225.0,
        wind_gust=24.0,
        rain=0.2,
        uv_index=3.1,
        illuminance=28500.0,
    )
    db = AsyncMock()
    db.execute.return_value = result

    reading = await fetch_current_weather(db)
    assert isinstance(reading, WeatherResponse)
    assert reading.time == ts
    assert reading.temperature == 19.4
    assert reading.humidity == 62.0
    assert reading.pressure == 1016.2
    assert reading.wind_speed == 11.5
    assert reading.wind_direction == 225.0
    assert reading.wind_gust == 24.0
    assert reading.rain == 0.2
    assert reading.uv_index == 3.1
    assert reading.illuminance == 28500.0


@pytest.mark.asyncio
async def test_fetch_current_weather_empty_returns_none():
    """fetch_current_weather returns None when weather_data has no rows."""
    result = MagicMock()
    result.fetchone.return_value = None
    db = AsyncMock()
    db.execute.return_value = result

    assert await fetch_current_weather(db) is None


@pytest.mark.asyncio
async def test_fetch_period_records_rejects_invalid_period():
    """fetch_period_records raises ValueError for unsupported period types."""
    db = AsyncMock()
    with pytest.raises(ValueError, match="Unsupported period type"):
        await fetch_period_records(db, "hourly", "Europe/Madrid")


@pytest.mark.asyncio
async def test_fetch_today_summary_returns_current_and_daily():
    """fetch_today_summary returns both 'current' reading and 'daily' WeatherPeriodRecordsResponse."""
    now_ts = datetime(2026, 12, 2, 12, 0, tzinfo=timezone.utc)
    rec_ts = datetime(2026, 12, 2, 7, 30, tzinfo=timezone.utc)

    current_res = MagicMock()
    current_res.fetchone.return_value = SimpleNamespace(
        time=now_ts,
        temperature=16.0,
        humidity=70.0,
        pressure=1012.0,
        wind_speed=8.0,
        wind_direction=90.0,
        wind_gust=14.0,
        rain=0.0,
        uv_index=2.0,
        illuminance=15000.0,
    )
    records_res = MagicMock()
    records_res.fetchall.return_value = [
        SimpleNamespace(metric="temperature", stat_type="min", value=5.4, recorded_at=rec_ts),
        SimpleNamespace(metric="temperature", stat_type="max", value=16.8, recorded_at=now_ts),
    ]
    keys_res = MagicMock()
    keys_res.fetchall.return_value = [SimpleNamespace(period_key="2026-12-02")]

    db = AsyncMock()
    db.execute.side_effect = [current_res, records_res, keys_res]

    summary = await fetch_today_summary(db, "Europe/Madrid")
    assert set(summary.keys()) == {"current", "daily"}
    assert isinstance(summary["current"], WeatherResponse)
    assert summary["current"].temperature == 16.0
    assert isinstance(summary["daily"], WeatherPeriodRecordsResponse)
    assert summary["daily"].period_type == "daily"
    assert summary["daily"].records["temperature_min"].value == 5.4
    assert summary["daily"].records["temperature_max"].value == 16.8
    assert summary["daily"].available_keys == ["2026-12-02"]
