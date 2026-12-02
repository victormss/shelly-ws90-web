"""Weather Station API — Configuration."""

from functools import lru_cache
import re
from typing import Optional

from pydantic import field_validator
from pydantic_settings import BaseSettings

_CHAT_ID_RE = re.compile(r"^[+-]?[0-9]+$")


def _parse_chat_ids(raw: str) -> set[int]:
    """Parse and validate comma-separated Telegram chat IDs."""
    if not raw:
        return set()
    chat_ids: set[int] = set()
    for raw_token in raw.split(","):
        token = raw_token.strip()
        if not token:
            continue
        if not _CHAT_ID_RE.match(token):
            raise ValueError(
                f"Invalid chat ID in TELEGRAM_ALLOWED_CHAT_IDS: {token!r}"
            )
        chat_ids.add(int(token))
    return chat_ids


class Settings(BaseSettings):
    """Application settings loaded from environment variables."""

    # Database
    database_url: str = "postgresql+asyncpg://weather:password@localhost:5432/weatherdb"

    # Security
    api_secret_key: str = "change-me-in-production"

    # CORS
    allowed_origins: str = "*"

    # App
    app_name: str = "Weather Station API"
    app_version: str = "1.0.0"
    debug: bool = False
    tz: str = "Europe/Madrid"

    # Telegram Bot
    telegram_bot_token: Optional[str] = None
    telegram_webhook_secret: Optional[str] = None
    telegram_webhook_url: Optional[str] = None
    telegram_allowed_chat_ids: str = ""
    telegram_scheduler_interval_seconds: int = 30

    @field_validator("telegram_allowed_chat_ids")
    @classmethod
    def validate_telegram_allowed_chat_ids(cls, value: str) -> str:
        """Validate comma-separated Telegram chat IDs at startup."""
        _parse_chat_ids(value)
        return value

    @property
    def telegram_enabled(self) -> bool:
        """Whether the Telegram bot integration is enabled."""
        return bool(self.telegram_bot_token and self.telegram_bot_token.strip())

    @property
    def allowed_telegram_chat_ids(self) -> set[int]:
        """Parse comma-separated allowed Telegram chat IDs into a set of integers."""
        return _parse_chat_ids(self.telegram_allowed_chat_ids)

    class Config:
        env_file = ".env"
        case_sensitive = False


@lru_cache()
def get_settings() -> Settings:
    """Cached settings instance."""
    return Settings()
