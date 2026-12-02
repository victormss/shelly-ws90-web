"""Threshold alert validation, hysteresis evaluation, and Telegram dispatch."""

from datetime import datetime, timedelta
import logging
import math
from typing import Any

from sqlalchemy import ARRAY, BigInteger, String, bindparam, text

from app.config import get_settings
from app.database import AsyncSessionLocal
from app.schemas import WeatherIngest
from app.services.telegram.client import (
    TelegramAPIError,
    TelegramChatUnavailableError,
    TelegramClient,
)
from app.services.telegram.formatters import (
    METRIC_LABELS,
    METRIC_UNITS,
    format_alert_notification,
)

logger = logging.getLogger(__name__)

ALERT_LIMITS: dict[str, tuple[float, float]] = {
    "temperature": (-60.0, 60.0),
    "wind_speed": (0.0, 500.0),
    "humidity": (0.0, 100.0),
}

ALERT_HYSTERESIS: dict[str, float] = {
    "temperature": 0.5,
    "wind_speed": 2.0,
    "humidity": 2.0,
}

MAX_ALERTS_PER_USER = 10

_SELECT_ACTIVE_ALERTS_SQL = text("""
    SELECT a.id, a.chat_id, a.metric, a.operator, a.threshold,
           a.is_triggered, a.cooldown_minutes
    FROM telegram_alerts a
    JOIN telegram_users u ON u.chat_id = a.chat_id
    WHERE u.is_active = TRUE
      AND a.enabled = TRUE
      AND a.metric = ANY(:metrics)
""").bindparams(bindparam("metrics", type_=ARRAY(String)))

_SELECT_ACTIVE_ALERTS_ALLOWED_SQL = text("""
    SELECT a.id, a.chat_id, a.metric, a.operator, a.threshold,
           a.is_triggered, a.cooldown_minutes
    FROM telegram_alerts a
    JOIN telegram_users u ON u.chat_id = a.chat_id
    WHERE u.is_active = TRUE
      AND a.enabled = TRUE
      AND a.metric = ANY(:metrics)
      AND u.chat_id = ANY(:allowed_ids)
""").bindparams(
    bindparam("metrics", type_=ARRAY(String)),
    bindparam("allowed_ids", type_=ARRAY(BigInteger)),
)

_CLAIM_ALERT_SQL = text("""
    UPDATE telegram_alerts
    SET is_triggered = TRUE,
        last_triggered_at = :recorded_at,
        updated_at = NOW()
    WHERE id = :id
      AND is_triggered = FALSE
      AND (last_triggered_at IS NULL OR last_triggered_at <= :cutoff)
    RETURNING id
""")

_RESET_ALERTS_SQL = text("""
    UPDATE telegram_alerts
    SET is_triggered = FALSE,
        updated_at = NOW()
    WHERE id = ANY(:ids)
      AND is_triggered = TRUE
""").bindparams(bindparam("ids", type_=ARRAY(BigInteger)))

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


def evaluate_condition(metric_value: float, operator: str, threshold: float) -> bool:
    """Return True when metric_value breaches threshold for the given operator."""
    if operator == "gte":
        return metric_value >= threshold
    if operator == "lte":
        return metric_value <= threshold
    raise ValueError(f"Unsupported alert operator: {operator!r}")


def should_reset_trigger(
    metric_value: float,
    operator: str,
    threshold: float,
    hysteresis: float,
) -> bool:
    """Return True when a triggered alert has recovered past the hysteresis band."""
    if operator == "gte":
        return metric_value <= threshold - hysteresis
    if operator == "lte":
        return metric_value >= threshold + hysteresis
    return False


def validate_alert_threshold(metric: str, raw_value: str) -> float:
    """Parse and validate a user-supplied threshold string against ALERT_LIMITS."""
    if metric not in ALERT_LIMITS:
        raise ValueError("Variable meteorológica no válida.")

    normalized = raw_value.strip().replace(",", ".")
    if not normalized:
        raise ValueError("Introduce un valor numérico válido.")

    try:
        value = float(normalized)
    except ValueError as exc:
        raise ValueError("El valor debe ser un número (por ejemplo, 28.5 o 28,5).") from exc

    if not math.isfinite(value):
        raise ValueError("El valor numérico debe ser finito.")

    low, high = ALERT_LIMITS[metric]
    if value < low or value > high:
        label = METRIC_LABELS.get(metric, metric).lower()
        unit = METRIC_UNITS.get(metric, "")
        suffix = f" {unit}" if unit else ""
        raise ValueError(
            f"El valor de {label} debe estar entre {low:g}{suffix} y {high:g}{suffix}."
        )

    return value


async def _select_active_alerts(
    db: Any,
    present_metrics: dict[str, float],
    allowed_chat_ids: set[int] | None = None,
) -> list[Any]:
    """Fetch active alerts matching present metrics, optionally filtered by allowlist."""
    params: dict[str, Any] = {"metrics": list(present_metrics.keys())}
    stmt = _SELECT_ACTIVE_ALERTS_SQL
    if allowed_chat_ids:
        stmt = _SELECT_ACTIVE_ALERTS_ALLOWED_SQL
        params["allowed_ids"] = sorted(allowed_chat_ids)
    result = await db.execute(stmt, params)
    rows = result.fetchall()
    if allowed_chat_ids:
        return [row for row in rows if row.chat_id in allowed_chat_ids]
    return rows


async def _claim_and_reset_alerts(
    present_metrics: dict[str, float],
    recorded_at: datetime,
    allowed_chat_ids: set[int] | None = None,
) -> list[dict[str, Any]]:
    """Evaluate active alerts in DB, atomically claiming breaches and resetting recoveries."""
    notifications: list[dict[str, Any]] = []
    reset_ids: list[int] = []

    async with AsyncSessionLocal() as db:
        rows = await _select_active_alerts(db, present_metrics, allowed_chat_ids)

        for row in rows:
            metric_val = present_metrics[row.metric]
            if row.is_triggered:
                hysteresis = ALERT_HYSTERESIS[row.metric]
                if should_reset_trigger(metric_val, row.operator, row.threshold, hysteresis):
                    reset_ids.append(row.id)
                continue

            if not evaluate_condition(metric_val, row.operator, row.threshold):
                continue

            cutoff = recorded_at - timedelta(minutes=row.cooldown_minutes)
            claimed = await db.execute(
                _CLAIM_ALERT_SQL,
                {"id": row.id, "recorded_at": recorded_at, "cutoff": cutoff},
            )
            if claimed.scalar_one_or_none() is not None:
                notifications.append(
                    {
                        "chat_id": row.chat_id,
                        "metric": row.metric,
                        "operator": row.operator,
                        "threshold": row.threshold,
                        "current_value": metric_val,
                    }
                )

        if reset_ids:
            await db.execute(_RESET_ALERTS_SQL, {"ids": reset_ids})

        await db.commit()

    return notifications


async def _deactivate_unavailable_chats(chat_ids: set[int]) -> None:
    """Mark unreachable Telegram chats as inactive in a short DB session."""
    if not chat_ids:
        return
    async with AsyncSessionLocal() as db:
        await db.execute(_DEACTIVATE_CHATS_SQL, {"chat_ids": list(chat_ids)})
        await db.commit()


async def _dispatch_alert_notifications(
    notifications: list[dict[str, Any]],
    recorded_at: datetime,
    tz_name: str,
    client: TelegramClient,
    token: str | None,
) -> None:
    """Send alert messages via Telegram and deactivate chats that reject delivery."""
    unavailable_chats: set[int] = set()
    for item in notifications:
        text_msg = format_alert_notification(
            metric=item["metric"],
            operator=item["operator"],
            threshold=item["threshold"],
            current_value=item["current_value"],
            recorded_at=recorded_at,
            tz_name=tz_name,
        )
        try:
            await client.send_message(chat_id=item["chat_id"], text=text_msg)
        except TelegramChatUnavailableError:
            unavailable_chats.add(item["chat_id"])
        except TelegramAPIError as exc:
            logger.warning(
                "Alert send failed for chat %s: %s",
                item["chat_id"],
                _sanitize_error(exc, token),
            )

    await _deactivate_unavailable_chats(unavailable_chats)


def _extract_present_metrics(data: WeatherIngest) -> dict[str, float]:
    """Extract non-null, finite alertable metrics from an ingested weather reading."""
    present: dict[str, float] = {}
    for metric in ALERT_LIMITS:
        value = getattr(data, metric, None)
        if value is not None:
            numeric = float(value)
            if math.isfinite(numeric):
                present[metric] = numeric
    return present


async def evaluate_alerts_for_reading(
    data: WeatherIngest,
    recorded_at: datetime,
    client: TelegramClient | None = None,
) -> None:
    """Evaluate active threshold alerts for an ingested reading and send notifications."""
    settings = get_settings()
    if client is None and not settings.telegram_enabled:
        return

    present_metrics = _extract_present_metrics(data)
    if not present_metrics:
        return

    allowed_chat_ids = getattr(settings, "allowed_telegram_chat_ids", set())
    active_client: TelegramClient | None = client
    try:
        notifications = await _claim_and_reset_alerts(
            present_metrics,
            recorded_at,
            allowed_chat_ids=allowed_chat_ids,
        )
        if not notifications:
            return

        if active_client is None:
            active_client = TelegramClient((settings.telegram_bot_token or "").strip())

        await _dispatch_alert_notifications(
            notifications=notifications,
            recorded_at=recorded_at,
            tz_name=settings.tz,
            client=active_client,
            token=settings.telegram_bot_token,
        )
    except Exception as exc:
        logger.error(
            "Unexpected error evaluating Telegram alerts: %s",
            _sanitize_error(exc, settings.telegram_bot_token),
        )
    finally:
        if client is None and active_client is not None:
            await active_client.close()
