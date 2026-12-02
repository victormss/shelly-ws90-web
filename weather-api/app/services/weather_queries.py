"""Weather Station API — Shared weather query domain service (Telegram & Alexa ready)."""

from datetime import datetime, timezone
import math

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas import WeatherPeriodRecordsResponse, WeatherResponse
from app.services.records import (
    PERIOD_TYPES,
    compute_period_keys,
    rows_to_record_dict,
)

CARDINAL_DIRECTIONS: tuple[tuple[str, str], ...] = (
    ("N", "norte"),
    ("NE", "noreste"),
    ("E", "este"),
    ("SE", "sureste"),
    ("S", "sur"),
    ("SO", "suroeste"),
    ("O", "oeste"),
    ("NO", "noroeste"),
)


def degrees_to_cardinal(degrees: float | None, full_name: bool = False) -> str:
    """Convert wind azimuth in degrees to one of 8 Spanish compass sectors."""
    if degrees is None or math.isnan(degrees) or math.isinf(degrees):
        return "N/D"
    normalized = degrees % 360.0
    sector_index = int((normalized + 22.5) // 45.0) % len(CARDINAL_DIRECTIONS)
    return CARDINAL_DIRECTIONS[sector_index][1 if full_name else 0]


async def fetch_current_weather(db: AsyncSession) -> WeatherResponse | None:
    """Fetch the most recent reading from weather_data."""
    result = await db.execute(
        text("""
            SELECT time, temperature, humidity, pressure,
                   wind_speed, wind_direction, wind_gust,
                   rain, uv_index, illuminance
            FROM weather_data
            ORDER BY time DESC
            LIMIT 1
        """)
    )
    row = result.fetchone()
    if row is None:
        return None

    return WeatherResponse(
        time=row.time,
        temperature=row.temperature,
        humidity=row.humidity,
        pressure=row.pressure,
        wind_speed=row.wind_speed,
        wind_direction=row.wind_direction,
        wind_gust=row.wind_gust,
        rain=row.rain,
        uv_index=row.uv_index,
        illuminance=row.illuminance,
    )


async def fetch_period_records(
    db: AsyncSession,
    period: str,
    tz_name: str,
    key: str | None = None,
) -> WeatherPeriodRecordsResponse:
    """Fetch historical records and available keys for the given period."""
    if period not in PERIOD_TYPES:
        raise ValueError(f"Unsupported period type: {period!r}")

    target_key = key or compute_period_keys(datetime.now(timezone.utc), tz_name)[period]

    records_result = await db.execute(
        text("""
            SELECT metric, stat_type, value, recorded_at
            FROM weather_records
            WHERE period_type = :period_type AND period_key = :period_key
        """),
        {"period_type": period, "period_key": target_key},
    )
    keys_result = await db.execute(
        text("""
            SELECT period_key
            FROM weather_records
            WHERE period_type = :period_type
            GROUP BY period_key
            ORDER BY period_key DESC
            LIMIT 60
        """),
        {"period_type": period},
    )

    available_keys = [row.period_key for row in keys_result.fetchall()]
    return WeatherPeriodRecordsResponse(
        period_type=period,
        period_key=target_key,
        records=rows_to_record_dict(records_result.fetchall()),
        available_keys=available_keys,
    )


async def fetch_today_summary(db: AsyncSession, tz_name: str) -> dict:
    """Fetch current weather reading together with today's daily records."""
    current = await fetch_current_weather(db)
    daily = await fetch_period_records(db, "daily", tz_name)
    return {"current": current, "daily": daily}
