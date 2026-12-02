"""Telegram Bot service package for Weather Station API."""

from app.services.telegram.client import (
    TelegramAPIError,
    TelegramChatUnavailableError,
    TelegramClient,
)

__all__ = [
    "TelegramAPIError",
    "TelegramChatUnavailableError",
    "TelegramClient",
]
