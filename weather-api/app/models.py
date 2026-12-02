"""Weather Station API — SQLAlchemy models."""

from datetime import datetime, timezone

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Time,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase


class Base(DeclarativeBase):
    """Base class for SQLAlchemy models."""
    pass


class WeatherData(Base):
    """Weather data point from the WS90 station.

    Maps to the 'weather_data' hypertable created in init.sql.
    TimescaleDB manages partitioning automatically via the 'time' column.
    """

    __tablename__ = "weather_data"

    time = Column(
        DateTime(timezone=True),
        primary_key=True,
        default=lambda: datetime.now(timezone.utc),
        server_default=func.now(),
    )
    temperature = Column(Float, nullable=True, comment="Temperature in °C")
    humidity = Column(Float, nullable=True, comment="Relative humidity in %")
    pressure = Column(Float, nullable=True, comment="Atmospheric pressure in hPa")
    wind_speed = Column(Float, nullable=True, comment="Wind speed in km/h")
    wind_direction = Column(Float, nullable=True, comment="Wind direction in degrees")
    wind_gust = Column(Float, nullable=True, comment="Wind gust in km/h")
    rain = Column(Float, nullable=True, comment="Rain accumulation in mm")
    uv_index = Column(Float, nullable=True, comment="UV index")
    illuminance = Column(Float, nullable=True, comment="Light level in lux")

    def to_dict(self) -> dict:
        """Convert to dictionary for JSON serialization."""
        return {
            "time": self.time.isoformat() if self.time else None,
            "temperature": self.temperature,
            "humidity": self.humidity,
            "pressure": self.pressure,
            "wind_speed": self.wind_speed,
            "wind_direction": self.wind_direction,
            "wind_gust": self.wind_gust,
            "rain": self.rain,
            "uv_index": self.uv_index,
            "illuminance": self.illuminance,
        }


class WeatherRecord(Base):
    """Persistent historical weather record per period and metric.

    Maps to the 'weather_records' table (retained permanently without TimescaleDB retention).
    """

    __tablename__ = "weather_records"

    period_type = Column(String, primary_key=True)
    period_key = Column(String, primary_key=True)
    metric = Column(String, primary_key=True)
    stat_type = Column(String, primary_key=True)
    value = Column(Float, nullable=False)
    recorded_at = Column(DateTime(timezone=True), nullable=False)
    updated_at = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        server_default=func.now(),
    )


class TelegramUser(Base):
    """Registered Telegram bot user and conversation state.

    Maps to the 'telegram_users' table.
    """

    __tablename__ = "telegram_users"

    chat_id = Column(BigInteger, primary_key=True, autoincrement=False)
    username = Column(String, nullable=True)
    first_name = Column(String, nullable=True)
    is_active = Column(Boolean, nullable=False, default=True, server_default=text("TRUE"))
    chat_state = Column(String, nullable=True)
    chat_state_data = Column(JSONB, nullable=True)
    state_updated_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        server_default=func.now(),
    )
    updated_at = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        server_default=func.now(),
        onupdate=lambda: datetime.now(timezone.utc),
    )


class TelegramAlert(Base):
    """Threshold-based weather alert configured by a Telegram user.

    Maps to the 'telegram_alerts' table.
    """

    __tablename__ = "telegram_alerts"
    __table_args__ = (
        CheckConstraint(
            "metric IN ('temperature', 'wind_speed', 'humidity')",
            name="ck_telegram_alerts_metric",
        ),
        CheckConstraint(
            "operator IN ('gte', 'lte')",
            name="ck_telegram_alerts_operator",
        ),
        CheckConstraint(
            "cooldown_minutes >= 1 AND cooldown_minutes <= 1440",
            name="ck_telegram_alerts_cooldown_minutes",
        ),
        Index("idx_telegram_alerts_chat_id", "chat_id"),
        Index(
            "idx_telegram_alerts_active",
            "enabled",
            "metric",
            postgresql_where=text("enabled = TRUE"),
        ),
    )

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    chat_id = Column(
        BigInteger,
        ForeignKey("telegram_users.chat_id", ondelete="CASCADE"),
        nullable=False,
    )
    metric = Column(String, nullable=False)
    operator = Column(String, nullable=False)
    threshold = Column(Float, nullable=False)
    enabled = Column(Boolean, nullable=False, default=True, server_default=text("TRUE"))
    is_triggered = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
    cooldown_minutes = Column(Integer, nullable=False, default=60, server_default=text("60"))
    last_triggered_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        server_default=func.now(),
    )
    updated_at = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        server_default=func.now(),
        onupdate=lambda: datetime.now(timezone.utc),
    )


class TelegramSchedule(Base):
    """Scheduled daily weather summary configured by a Telegram user.

    Maps to the 'telegram_schedules' table.
    """

    __tablename__ = "telegram_schedules"
    __table_args__ = (
        CheckConstraint(
            "days_mode IN ('daily', 'weekdays', 'weekends')",
            name="ck_telegram_schedules_days_mode",
        ),
        UniqueConstraint(
            "chat_id",
            "notify_time",
            "days_mode",
            name="uq_telegram_schedules_chat_time_days",
        ),
        Index("idx_telegram_schedules_chat_id", "chat_id"),
        Index(
            "idx_telegram_schedules_due",
            "enabled",
            "notify_time",
            postgresql_where=text("enabled = TRUE"),
        ),
    )

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    chat_id = Column(
        BigInteger,
        ForeignKey("telegram_users.chat_id", ondelete="CASCADE"),
        nullable=False,
    )
    notify_time = Column(Time, nullable=False)
    days_mode = Column(String, nullable=False, default="daily", server_default=text("'daily'"))
    enabled = Column(Boolean, nullable=False, default=True, server_default=text("TRUE"))
    last_sent_date = Column(Date, nullable=True)
    created_at = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        server_default=func.now(),
    )
    updated_at = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        server_default=func.now(),
        onupdate=lambda: datetime.now(timezone.utc),
    )
