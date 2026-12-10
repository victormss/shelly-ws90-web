"""Unit tests for the /api/weather/history endpoint."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.routers.weather import get_weather_history
from app.schemas import WeatherResponse


def _make_weather_row(ts: datetime) -> SimpleNamespace:
    """Build a mock database row matching WeatherResponse fields."""
    return SimpleNamespace(
        time=ts,
        temperature=18.5,
        humidity=64.0,
        pressure=1014.8,
        wind_speed=9.2,
        wind_direction=210.0,
        wind_gust=16.4,
        rain=0.0,
        uv_index=2.5,
        illuminance=19500.0,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("range_param", "expected_bucket"),
    [
        ("7d", timedelta(minutes=15)),
        ("30d", timedelta(hours=1)),
    ],
)
async def test_get_weather_history_downsampled_ranges_bind_timedelta(
    range_param: str,
    expected_bucket: timedelta,
):
    """get_weather_history passes a timedelta for :bucket on 7d and 30d ranges."""
    ts = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)
    result = MagicMock()
    result.fetchall.return_value = [_make_weather_row(ts)]
    db = AsyncMock()
    db.execute.return_value = result

    response = await get_weather_history(range=range_param, db=db)

    assert db.execute.await_count == 1
    stmt, params = db.execute.call_args.args
    assert "time_bucket(:bucket, time)" in str(stmt)
    assert isinstance(params["bucket"], timedelta)
    assert params["bucket"] == expected_bucket
    assert isinstance(params["since"], datetime)
    assert params["since"].tzinfo == timezone.utc

    assert len(response) == 1
    assert isinstance(response[0], WeatherResponse)
    assert response[0].time == ts
    assert response[0].temperature == 18.5
    assert response[0].wind_gust == 16.4


@pytest.mark.asyncio
@pytest.mark.parametrize("range_param", ["1h", "6h", "12h", "24h"])
async def test_get_weather_history_short_ranges_query_raw_rows(range_param: str):
    """get_weather_history queries raw weather_data rows for 1h-24h ranges."""
    ts = datetime(2026, 12, 10, 18, 30, tzinfo=timezone.utc)
    result = MagicMock()
    result.fetchall.return_value = [_make_weather_row(ts)]
    db = AsyncMock()
    db.execute.return_value = result

    response = await get_weather_history(range=range_param, db=db)

    assert db.execute.await_count == 1
    stmt, params = db.execute.call_args.args
    assert "time_bucket" not in str(stmt)
    assert "bucket" not in params
    assert isinstance(params["since"], datetime)
    assert params["since"].tzinfo == timezone.utc

    assert len(response) == 1
    assert isinstance(response[0], WeatherResponse)
    assert response[0].time == ts
    assert response[0].humidity == 64.0
    assert response[0].pressure == 1014.8
