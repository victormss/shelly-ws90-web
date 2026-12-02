"""Weather Station API — Telegram bot router."""

import logging
import secrets
from typing import Any

from fastapi import APIRouter, BackgroundTasks, HTTPException, Request, status

from app.config import get_settings
from app.schemas import TelegramInfoResponse
from app.services.telegram.client import (
    TelegramClient,
    extract_bot_username,
    validate_bot_username,
)
from app.services.telegram.handlers import handle_telegram_update

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/telegram", tags=["telegram"])


async def _process_with_ephemeral_client(payload: dict[str, Any], token: str) -> None:
    """Process a Telegram update using a short-lived client when app.state has none."""
    client = TelegramClient(token.strip())
    try:
        await handle_telegram_update(payload, client)
    finally:
        await client.close()


async def _resolve_bot_username(request: Request) -> str | None:
    """Resolve and validate the Telegram bot username from app.state or lazy getMe."""
    cached = getattr(request.app.state, "telegram_bot_username", None)
    if cached is not None:
        return validate_bot_username(cached)

    client: TelegramClient | None = getattr(request.app.state, "telegram_client", None)
    if client is None:
        return None

    try:
        resp = await client.get_me()
    except Exception as exc:
        logger.warning("Telegram lazy getMe lookup failed: %s", type(exc).__name__)
        return None

    username = extract_bot_username(resp)
    if username is not None:
        request.app.state.telegram_bot_username = username
    return username


@router.get(
    "/info",
    response_model=TelegramInfoResponse,
    summary="Get public Telegram bot info",
    description="Returns whether the Telegram bot is enabled and its public t.me link.",
)
async def telegram_info(request: Request) -> TelegramInfoResponse:
    """Return public Telegram bot availability and link without exposing secrets."""
    settings = get_settings()
    if not settings.telegram_enabled:
        return TelegramInfoResponse(enabled=False, username=None, url=None)

    username = await _resolve_bot_username(request)
    if username is None:
        return TelegramInfoResponse(enabled=True, username=None, url=None)

    return TelegramInfoResponse(
        enabled=True,
        username=username,
        url=f"https://t.me/{username}",
    )


@router.post(
    "/webhook",
    summary="Receive Telegram Bot webhook updates",
    description="Protected by X-Telegram-Bot-Api-Secret-Token header.",
)
async def telegram_webhook(
    request: Request,
    background_tasks: BackgroundTasks,
) -> dict[str, bool]:
    """Verify Telegram webhook secret, validate JSON object payload, and dispatch asynchronously."""
    settings = get_settings()
    if not settings.telegram_enabled:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Telegram bot integration is disabled",
        )

    configured_secret = (settings.telegram_webhook_secret or "").strip()
    if not configured_secret:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Telegram webhook secret is not configured",
        )

    provided_secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token")
    if not provided_secret or not secrets.compare_digest(
        provided_secret.encode("utf-8"),
        configured_secret.encode("utf-8"),
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Invalid Telegram webhook secret",
        )

    try:
        payload = await request.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid JSON payload",
        ) from exc

    if not isinstance(payload, dict):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Webhook payload must be a JSON object",
        )

    client: TelegramClient | None = getattr(request.app.state, "telegram_client", None)
    if client is not None:
        background_tasks.add_task(handle_telegram_update, payload, client)
    else:
        background_tasks.add_task(
            _process_with_ephemeral_client,
            payload,
            (settings.telegram_bot_token or "").strip(),
        )

    return {"ok": True}
