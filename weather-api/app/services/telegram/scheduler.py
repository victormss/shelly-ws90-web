"""Scheduled daily weather summary dispatcher and background loop."""

import asyncio
from datetime import datetime, time, timedelta, timezone
import logging
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import ARRAY, BigInteger, String, bindparam, text

from app.config import get_settings
from app.database import AsyncSessionLocal
from app.services.telegram.client import (
    TelegramAPIError,
    TelegramChatUnavailableError,
    TelegramClient,
)
from app.services.telegram.formatters import format_scheduled_report
from app.services.weather_queries import fetch_today_summary

logger = logging.getLogger(__name__)

MAX_SCHEDULES_PER_USER = 5
SCHEDULE_WINDOW_MINUTES = 15

_CLAIM_DUE_SCHEDULES_SQL = text("""
    UPDATE telegram_schedules s
    SET last_sent_date = :today,
        updated_at = NOW()
    FROM telegram_users u
    WHERE s.chat_id = u.chat_id
      AND u.is_active = TRUE
      AND s.enabled = TRUE
      AND (s.last_sent_date IS NULL OR s.last_sent_date < :today)
      AND s.notify_time <= :now_time
      AND s.notify_time >= :window_start
      AND s.days_mode = ANY(:matching_modes)
    RETURNING s.id, s.chat_id, s.notify_time
""").bindparams(bindparam("matching_modes", type_=ARRAY(String)))

_CLAIM_DUE_SCHEDULES_ALLOWED_SQL = text("""
    UPDATE telegram_schedules s
    SET last_sent_date = :today,
        updated_at = NOW()
    FROM telegram_users u
    WHERE s.chat_id = u.chat_id
      AND u.is_active = TRUE
      AND s.enabled = TRUE
      AND (s.last_sent_date IS NULL OR s.last_sent_date < :today)
      AND s.notify_time <= :now_time
      AND s.notify_time >= :window_start
      AND s.days_mode = ANY(:matching_modes)
      AND u.chat_id = ANY(:allowed_ids)
    RETURNING s.id, s.chat_id, s.notify_time
""").bindparams(
    bindparam("matching_modes", type_=ARRAY(String)),
    bindparam("allowed_ids", type_=ARRAY(BigInteger)),
)

_DEACTIVATE_CHATS_SQL = text("""
    UPDATE telegram_users
    SET is_active = FALSE,
        updated_at = NOW()
    WHERE chat_id = ANY(:chat_ids)
""").bindparams(bindparam("chat_ids", type_=ARRAY(BigInteger)))


def _sanitize_error(exc: Exception, token: str | None) -> str:
    """Return an error string with any bot token redacted."""
    msg = str(exc)
    if token:
        msg = msg.replace(token, "[REDACTED]")
    return f"{type(exc).__name__}: {msg}"


def day_matches_mode(local_dt: datetime, days_mode: str) -> bool:
    """Return True when local_dt falls on a day matching days_mode."""
    if days_mode == "daily":
        return True
    if days_mode == "weekdays":
        return local_dt.weekday() < 5
    if days_mode == "weekends":
        return local_dt.weekday() >= 5
    return False


def compute_due_window(local_now: datetime) -> tuple[time, time]:
    """Compute (window_start, now_time) in local wall time, clamped at midnight."""
    now_time = local_now.time().replace(tzinfo=None)
    window_dt = local_now - timedelta(minutes=SCHEDULE_WINDOW_MINUTES)
    if window_dt.date() < local_now.date():
        return time(0, 0, 0), now_time
    return window_dt.time().replace(tzinfo=None), now_time


async def _deactivate_unavailable_chats(chat_ids: set[int]) -> None:
    """Mark unreachable Telegram chats as inactive in a short DB session."""
    if not chat_ids:
        return
    async with AsyncSessionLocal() as db:
        await db.execute(_DEACTIVATE_CHATS_SQL, {"chat_ids": list(chat_ids)})
        await db.commit()


async def _claim_due_and_fetch_report(
    local_now: datetime,
    tz_name: str,
    allowed_chat_ids: set[int] | None = None,
) -> tuple[list[int], str | None]:
    """Atomically claim due schedules and render the shared summary message in one DB session."""
    local_today = local_now.date()
    window_start, now_time = compute_due_window(local_now)
    matching_modes = [
        mode for mode in ("daily", "weekdays", "weekends")
        if day_matches_mode(local_now, mode)
    ]
    if not matching_modes:
        return [], None

    params: dict[str, Any] = {
        "today": local_today,
        "now_time": now_time,
        "window_start": window_start,
        "matching_modes": matching_modes,
    }
    stmt = _CLAIM_DUE_SCHEDULES_SQL
    if allowed_chat_ids:
        stmt = _CLAIM_DUE_SCHEDULES_ALLOWED_SQL
        params["allowed_ids"] = sorted(allowed_chat_ids)

    async with AsyncSessionLocal() as db:
        result = await db.execute(stmt, params)
        claimed_rows = result.fetchall()
        if allowed_chat_ids:
            claimed_rows = [row for row in claimed_rows if int(row.chat_id) in allowed_chat_ids]
        if not claimed_rows:
            await db.commit()
            return [], None

        summary = await fetch_today_summary(db, tz_name)
        await db.commit()

    reading = summary["current"]
    report_text = format_scheduled_report(reading, summary, tz_name)
    chat_ids = [int(row.chat_id) for row in claimed_rows]
    return chat_ids, report_text


async def _dispatch_scheduled_report(
    chat_ids: list[int],
    report_text: str,
    client: TelegramClient,
    token: str | None,
) -> None:
    """Send a scheduled report to each claimed chat and deactivate unreachable ones."""
    unavailable_chats: set[int] = set()
    for chat_id in chat_ids:
        try:
            await client.send_message(chat_id=chat_id, text=report_text)
        except TelegramChatUnavailableError:
            unavailable_chats.add(chat_id)
        except TelegramAPIError as exc:
            logger.warning(
                "Scheduled send failed for chat %s: %s",
                chat_id,
                _sanitize_error(exc, token),
            )
    await _deactivate_unavailable_chats(unavailable_chats)


async def process_due_schedules(
    now_utc: datetime | None = None,
    client: TelegramClient | None = None,
) -> int:
    """Claim due scheduled reports, send them via Telegram, and return claimed count."""
    settings = get_settings()
    if client is None and not settings.telegram_enabled:
        return 0

    utc_now = now_utc or datetime.now(timezone.utc)
    if utc_now.tzinfo is None:
        utc_now = utc_now.replace(tzinfo=timezone.utc)
    local_now = utc_now.astimezone(ZoneInfo(settings.tz))

    allowed_chat_ids = getattr(settings, "allowed_telegram_chat_ids", set())
    chat_ids, report_text = await _claim_due_and_fetch_report(
        local_now,
        settings.tz,
        allowed_chat_ids=allowed_chat_ids,
    )
    if not chat_ids or report_text is None:
        return 0

    active_client = client or TelegramClient((settings.telegram_bot_token or "").strip())
    try:
        await _dispatch_scheduled_report(
            chat_ids=chat_ids,
            report_text=report_text,
            client=active_client,
            token=settings.telegram_bot_token,
        )
    finally:
        if client is None:
            await active_client.close()

    return len(chat_ids)


async def scheduler_loop(stop_event: asyncio.Event, client: TelegramClient) -> None:
    """Periodically check and dispatch due scheduled weather summaries until stopped."""
    while not stop_event.is_set():
        settings = get_settings()
        try:
            await process_due_schedules(client=client)
        except Exception as exc:
            logger.error(
                "Error in Telegram scheduler loop: %s",
                _sanitize_error(exc, settings.telegram_bot_token),
            )

        interval = max(1, settings.telegram_scheduler_interval_seconds)
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=interval)
        except asyncio.TimeoutError:
            continue
