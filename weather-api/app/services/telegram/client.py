"""Async Telegram Bot API client with token-safe error handling."""

import logging
import re
from typing import Any
import urllib.parse

import httpx

logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)

UNAVAILABLE_400_PHRASES = (
    "chat not found",
    "user is deactivated",
    "bot was blocked",
)
BOT_USERNAME_RE = re.compile(r"^[A-Za-z0-9_]{3,64}\Z")


def validate_bot_username(username: Any) -> str | None:
    """Validate that a Telegram bot username matches the expected identifier pattern."""
    if not isinstance(username, str) or not BOT_USERNAME_RE.match(username):
        return None
    return username


def extract_bot_username(response: Any) -> str | None:
    """Extract and validate a bot username from a Telegram getMe API response."""
    if not isinstance(response, dict):
        return None
    result = response.get("result")
    if not isinstance(result, dict):
        return None
    return validate_bot_username(result.get("username"))


class TelegramAPIError(Exception):
    """Sanitized Telegram Bot API error that never exposes the bot token."""


class TelegramChatUnavailableError(TelegramAPIError):
    """Raised when a Telegram chat is blocked, deactivated, or no longer reachable."""


def _sanitize_description(text: str, token: str) -> str:
    """Redact the bot token if it appears in an upstream API description."""
    if not token:
        return text
    sanitized = text.replace(token, "[REDACTED]")
    encoded = urllib.parse.quote(token, safe="")
    if encoded:
        sanitized = sanitized.replace(encoded, "[REDACTED]")
    return sanitized


def _raise_for_telegram_error(
    method: str,
    status_code: int,
    data: dict[str, Any],
    reason_phrase: str,
    token: str,
) -> None:
    """Classify and raise a sanitized Telegram error for failed API responses."""
    raw_description = data.get("description") or reason_phrase or "Unknown Telegram API error"
    description = _sanitize_description(str(raw_description), token)
    desc_lower = description.lower()

    is_unavailable = status_code == 403 or (
        status_code == 400 and any(phrase in desc_lower for phrase in UNAVAILABLE_400_PHRASES)
    )
    if is_unavailable:
        raise TelegramChatUnavailableError(
            f"Telegram chat unavailable on {method} ({status_code}): {description}"
        )

    raise TelegramAPIError(
        f"Telegram API error on {method} ({status_code}): {description}"
    )


class TelegramClient:
    """Minimal async client for the Telegram Bot HTTP API."""

    def __init__(
        self,
        token: str,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        """Initialize the client with a bot token and optional injected AsyncClient."""
        self._token = token.strip()
        self._base_url = f"https://api.telegram.org/bot{self._token}"
        self._owns_client = http_client is None
        self._client = http_client if http_client is not None else httpx.AsyncClient(timeout=10.0)

    def __repr__(self) -> str:
        """Return a safe representation without exposing credentials."""
        return "<TelegramClient>"

    async def _post(self, method: str, payload: dict[str, Any]) -> dict[str, Any]:
        """Execute a JSON POST call against a Telegram Bot API method."""
        url = f"{self._base_url}/{method}"
        try:
            response = await self._client.post(url, json=payload)
        except httpx.HTTPError as exc:
            raise TelegramAPIError(
                f"Telegram network error on {method}: {type(exc).__name__}"
            ) from None

        try:
            data = response.json()
        except ValueError:
            data = {}

        if not isinstance(data, dict):
            data = {}

        if response.status_code != 200 or not data.get("ok", False):
            _raise_for_telegram_error(
                method=method,
                status_code=response.status_code,
                data=data,
                reason_phrase=response.reason_phrase or "",
                token=self._token,
            )

        return data

    async def send_message(
        self,
        chat_id: int,
        text: str,
        reply_markup: dict[str, Any] | None = None,
        parse_mode: str = "HTML",
    ) -> dict[str, Any]:
        """Send a message to a Telegram chat."""
        payload: dict[str, Any] = {
            "chat_id": chat_id,
            "text": text,
            "parse_mode": parse_mode,
        }
        if reply_markup is not None:
            payload["reply_markup"] = reply_markup
        return await self._post("sendMessage", payload)

    async def edit_message_text(
        self,
        chat_id: int,
        message_id: int,
        text: str,
        reply_markup: dict[str, Any] | None = None,
        parse_mode: str = "HTML",
    ) -> dict[str, Any]:
        """Edit an existing Telegram message's text and inline keyboard."""
        payload: dict[str, Any] = {
            "chat_id": chat_id,
            "message_id": message_id,
            "text": text,
            "parse_mode": parse_mode,
        }
        if reply_markup is not None:
            payload["reply_markup"] = reply_markup
        return await self._post("editMessageText", payload)

    async def answer_callback_query(
        self,
        callback_query_id: str,
        text: str | None = None,
        show_alert: bool = False,
    ) -> dict[str, Any]:
        """Acknowledge an inline keyboard callback query."""
        payload: dict[str, Any] = {
            "callback_query_id": callback_query_id,
            "show_alert": show_alert,
        }
        if text is not None:
            payload["text"] = text
        return await self._post("answerCallbackQuery", payload)

    async def set_webhook(self, url: str, secret_token: str) -> dict[str, Any]:
        """Configure the Telegram Bot webhook URL and secret token."""
        payload = {
            "url": url,
            "secret_token": secret_token,
        }
        return await self._post("setWebhook", payload)

    async def set_my_commands(self, commands: list[dict[str, str]]) -> dict[str, Any]:
        """Register the bot's slash command list in Telegram."""
        return await self._post("setMyCommands", {"commands": commands})

    async def get_me(self) -> dict[str, Any]:
        """Return basic information about the bot from Telegram's getMe endpoint."""
        return await self._post("getMe", {})

    async def close(self) -> None:
        """Close the underlying HTTP client if it is owned by this instance."""
        if self._owns_client:
            await self._client.aclose()
