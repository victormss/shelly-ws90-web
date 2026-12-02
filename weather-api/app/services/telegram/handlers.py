"""Telegram webhook update router, commands, inline callbacks, and state flows."""

from datetime import datetime, time, timedelta, timezone
import html
import logging
import re
from typing import Any

from sqlalchemy import select, text

from app.config import get_settings
from app.database import AsyncSessionLocal
from app.models import TelegramAlert, TelegramSchedule
from app.services.records import PERIOD_TYPES
from app.services.telegram.alerts import (
    ALERT_LIMITS,
    MAX_ALERTS_PER_USER,
    validate_alert_threshold,
)
from app.services.telegram.client import (
    TelegramAPIError,
    TelegramChatUnavailableError,
    TelegramClient,
)
from app.services.telegram.formatters import (
    DAYS_MODE_LABELS,
    METRIC_LABELS,
    METRIC_UNITS,
    OPERATOR_LABELS,
    alert_metric_keyboard,
    alert_operator_keyboard,
    alert_presets_keyboard,
    alerts_list_keyboard,
    back_to_menu_keyboard,
    cancel_keyboard,
    format_alerts_list,
    format_current_weather,
    format_records,
    format_schedules_list,
    format_today_summary,
    format_welcome,
    main_menu_keyboard,
    records_period_keyboard,
    schedule_days_keyboard,
    schedule_hour_keyboard,
    schedule_minute_keyboard,
    schedules_list_keyboard,
)
from app.services.telegram.scheduler import MAX_SCHEDULES_PER_USER
from app.services.weather_queries import (
    fetch_current_weather,
    fetch_period_records,
    fetch_today_summary,
)

logger = logging.getLogger(__name__)

STATE_TTL_MINUTES = 15
SCHEDULE_TIME_RE = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$")

BOT_COMMANDS: list[dict[str, str]] = [
    {"command": "menu", "description": "Abrir el menú principal"},
    {"command": "tiempo", "description": "Consultar el tiempo actual"},
    {"command": "hoy", "description": "Resumen meteorológico de hoy"},
    {"command": "records", "description": "Ver récords históricos"},
    {"command": "alertas", "description": "Gestionar alertas por umbral"},
    {"command": "avisos", "description": "Gestionar avisos diarios"},
    {"command": "cancelar", "description": "Cancelar la operación en curso"},
    {"command": "ayuda", "description": "Mostrar ayuda y comandos"},
]

_UPSERT_USER_SQL = text("""
    INSERT INTO telegram_users (chat_id, username, first_name, is_active, created_at, updated_at)
    VALUES (:chat_id, :username, :first_name, TRUE, NOW(), NOW())
    ON CONFLICT (chat_id) DO UPDATE
    SET username = EXCLUDED.username,
        first_name = EXCLUDED.first_name,
        is_active = TRUE,
        updated_at = NOW()
    RETURNING chat_state, chat_state_data, state_updated_at
""")

_CLEAR_STATE_SQL = text("""
    UPDATE telegram_users
    SET chat_state = NULL,
        chat_state_data = NULL,
        state_updated_at = NULL,
        updated_at = NOW()
    WHERE chat_id = :chat_id
""")

_SET_STATE_SQL = text("""
    UPDATE telegram_users
    SET chat_state = :state,
        chat_state_data = CAST(:state_data AS JSONB),
        state_updated_at = NOW(),
        updated_at = NOW()
    WHERE chat_id = :chat_id
""")

_DEACTIVATE_CHAT_SQL = text("""
    UPDATE telegram_users
    SET is_active = FALSE,
        updated_at = NOW()
    WHERE chat_id = :chat_id
""")

_LOCK_USER_SQL = text("""
    SELECT 1 FROM telegram_users WHERE chat_id = :chat_id FOR UPDATE
""")

_TOGGLE_ALERT_SQL = text("""
    UPDATE telegram_alerts
    SET enabled = NOT enabled,
        is_triggered = FALSE,
        updated_at = NOW()
    WHERE id = :id AND chat_id = :chat_id
    RETURNING id
""")

_DELETE_ALERT_SQL = text("""
    DELETE FROM telegram_alerts
    WHERE id = :id AND chat_id = :chat_id
    RETURNING id
""")

_INSERT_SCHEDULE_SQL = text("""
    INSERT INTO telegram_schedules (chat_id, notify_time, days_mode, enabled)
    VALUES (:chat_id, :notify_time, :days_mode, TRUE)
    ON CONFLICT (chat_id, notify_time, days_mode) DO NOTHING
    RETURNING id
""")

_TOGGLE_SCHEDULE_SQL = text("""
    UPDATE telegram_schedules
    SET enabled = NOT enabled,
        updated_at = NOW()
    WHERE id = :id AND chat_id = :chat_id
    RETURNING id
""")

_DELETE_SCHEDULE_SQL = text("""
    DELETE FROM telegram_schedules
    WHERE id = :id AND chat_id = :chat_id
    RETURNING id
""")


def _sanitize_error(exc: Exception, token: str | None) -> str:
    """Return an error string with any bot token redacted."""
    msg = str(exc)
    if token:
        msg = msg.replace(token, "[REDACTED]")
    return f"{type(exc).__name__}: {msg}"


def _parse_positive_int(raw: str) -> int | None:
    """Parse a positive 64-bit signed integer ID or return None."""
    if not raw or not raw.isascii() or not raw.isdigit():
        return None
    value = int(raw)
    return value if 0 < value <= 9_223_372_036_854_775_807 else None


async def _deactivate_chat(chat_id: int) -> None:
    """Mark a Telegram chat inactive after Telegram rejects delivery."""
    async with AsyncSessionLocal() as db:
        await db.execute(_DEACTIVATE_CHAT_SQL, {"chat_id": chat_id})
        await db.commit()


async def _safe_send(
    client: TelegramClient,
    chat_id: int,
    text_msg: str,
    reply_markup: dict[str, Any] | None = None,
) -> None:
    """Send a Telegram message safely without propagating network or block errors."""
    try:
        await client.send_message(chat_id=chat_id, text=text_msg, reply_markup=reply_markup)
    except TelegramChatUnavailableError:
        await _deactivate_chat(chat_id)
    except TelegramAPIError as exc:
        logger.warning(
            "Telegram send_message failed for chat %s: %s",
            chat_id,
            _sanitize_error(exc, get_settings().telegram_bot_token),
        )


async def _safe_edit(
    client: TelegramClient,
    chat_id: int,
    message_id: int,
    text_msg: str,
    reply_markup: dict[str, Any] | None = None,
) -> None:
    """Edit a Telegram message safely, ignoring unchanged message errors."""
    try:
        await client.edit_message_text(
            chat_id=chat_id,
            message_id=message_id,
            text=text_msg,
            reply_markup=reply_markup,
        )
    except TelegramChatUnavailableError:
        await _deactivate_chat(chat_id)
    except TelegramAPIError as exc:
        if "message is not modified" in str(exc).lower():
            return
        logger.warning(
            "Telegram edit_message_text failed for chat %s: %s",
            chat_id,
            _sanitize_error(exc, get_settings().telegram_bot_token),
        )


async def _safe_answer(
    client: TelegramClient,
    callback_query_id: str,
    text_msg: str | None = None,
    show_alert: bool = False,
) -> None:
    """Acknowledge a callback query without failing on stale query IDs."""
    try:
        await client.answer_callback_query(
            callback_query_id=callback_query_id,
            text=text_msg,
            show_alert=show_alert,
        )
    except TelegramAPIError as exc:
        logger.debug(
            "Telegram answer_callback_query failed: %s",
            _sanitize_error(exc, get_settings().telegram_bot_token),
        )


async def _upsert_user(
    chat_id: int,
    from_user: dict[str, Any],
) -> tuple[str | None, dict[str, Any], datetime | None]:
    """Upsert user metadata, reactivate chat, and return current conversation state."""
    username = from_user.get("username")
    first_name = from_user.get("first_name")
    async with AsyncSessionLocal() as db:
        row = (
            await db.execute(
                _UPSERT_USER_SQL,
                {"chat_id": chat_id, "username": username, "first_name": first_name},
            )
        ).one()
        await db.commit()
    state_data = row.chat_state_data if isinstance(row.chat_state_data, dict) else {}
    return row.chat_state, state_data, row.state_updated_at


async def _clear_state(chat_id: int) -> None:
    """Clear conversation state for chat_id in a short DB session."""
    async with AsyncSessionLocal() as db:
        await db.execute(_CLEAR_STATE_SQL, {"chat_id": chat_id})
        await db.commit()


async def _set_state(chat_id: int, state: str, state_data: dict[str, Any]) -> None:
    """Persist conversation state for chat_id in a short DB session."""
    import json

    async with AsyncSessionLocal() as db:
        await db.execute(
            _SET_STATE_SQL,
            {"chat_id": chat_id, "state": state, "state_data": json.dumps(state_data)},
        )
        await db.commit()


async def _list_alerts(chat_id: int) -> list[TelegramAlert]:
    """Fetch all alerts belonging to chat_id ordered by creation ID."""
    async with AsyncSessionLocal() as db:
        result = await db.execute(
            select(TelegramAlert)
            .where(TelegramAlert.chat_id == chat_id)
            .order_by(TelegramAlert.id)
        )
        return list(result.scalars().all())


async def _list_schedules(chat_id: int) -> list[TelegramSchedule]:
    """Fetch all schedules belonging to chat_id ordered by time and ID."""
    async with AsyncSessionLocal() as db:
        result = await db.execute(
            select(TelegramSchedule)
            .where(TelegramSchedule.chat_id == chat_id)
            .order_by(TelegramSchedule.notify_time, TelegramSchedule.id)
        )
        return list(result.scalars().all())


async def _create_alert_tx(
    chat_id: int,
    metric: str,
    operator: str,
    threshold: float,
) -> tuple[bool, list[TelegramAlert]]:
    """Create a threshold alert if under the per-user cap, clearing chat state."""
    async with AsyncSessionLocal() as db:
        await db.execute(_LOCK_USER_SQL, {"chat_id": chat_id})
        existing = list(
            (
                await db.execute(
                    select(TelegramAlert)
                    .where(TelegramAlert.chat_id == chat_id)
                    .order_by(TelegramAlert.id)
                )
            )
            .scalars()
            .all()
        )
        if len(existing) >= MAX_ALERTS_PER_USER:
            await db.execute(_CLEAR_STATE_SQL, {"chat_id": chat_id})
            await db.commit()
            return False, existing

        alert = TelegramAlert(
            chat_id=chat_id,
            metric=metric,
            operator=operator,
            threshold=threshold,
            enabled=True,
        )
        db.add(alert)
        await db.flush()
        await db.execute(_CLEAR_STATE_SQL, {"chat_id": chat_id})
        updated = list(
            (
                await db.execute(
                    select(TelegramAlert)
                    .where(TelegramAlert.chat_id == chat_id)
                    .order_by(TelegramAlert.id)
                )
            )
            .scalars()
            .all()
        )
        await db.commit()
        return True, updated


async def _mutate_alert_tx(
    chat_id: int,
    alert_id: int,
    delete: bool,
) -> tuple[bool, list[TelegramAlert]]:
    """Toggle or delete an alert owned by chat_id and return updated list."""
    stmt = _DELETE_ALERT_SQL if delete else _TOGGLE_ALERT_SQL
    async with AsyncSessionLocal() as db:
        res = await db.execute(stmt, {"id": alert_id, "chat_id": chat_id})
        found = res.scalar_one_or_none() is not None
        alerts = list(
            (
                await db.execute(
                    select(TelegramAlert)
                    .where(TelegramAlert.chat_id == chat_id)
                    .order_by(TelegramAlert.id)
                )
            )
            .scalars()
            .all()
        )
        await db.commit()
        return found, alerts


async def _create_schedule_tx(
    chat_id: int,
    notify_time: time,
    days_mode: str,
) -> tuple[str, list[TelegramSchedule]]:
    """Create a daily schedule safely, enforcing user cap and duplicate handling."""
    async with AsyncSessionLocal() as db:
        await db.execute(_LOCK_USER_SQL, {"chat_id": chat_id})
        existing = list(
            (
                await db.execute(
                    select(TelegramSchedule)
                    .where(TelegramSchedule.chat_id == chat_id)
                    .order_by(TelegramSchedule.notify_time, TelegramSchedule.id)
                )
            )
            .scalars()
            .all()
        )
        if len(existing) >= MAX_SCHEDULES_PER_USER:
            await db.execute(_CLEAR_STATE_SQL, {"chat_id": chat_id})
            await db.commit()
            return "limit", existing

        inserted = (
            await db.execute(
                _INSERT_SCHEDULE_SQL,
                {"chat_id": chat_id, "notify_time": notify_time, "days_mode": days_mode},
            )
        ).scalar_one_or_none()
        await db.execute(_CLEAR_STATE_SQL, {"chat_id": chat_id})
        updated = list(
            (
                await db.execute(
                    select(TelegramSchedule)
                    .where(TelegramSchedule.chat_id == chat_id)
                    .order_by(TelegramSchedule.notify_time, TelegramSchedule.id)
                )
            )
            .scalars()
            .all()
        )
        await db.commit()
        return ("created" if inserted is not None else "duplicate"), updated


async def _mutate_schedule_tx(
    chat_id: int,
    schedule_id: int,
    delete: bool,
) -> tuple[bool, list[TelegramSchedule]]:
    """Toggle or delete a schedule owned by chat_id and return updated list."""
    stmt = _DELETE_SCHEDULE_SQL if delete else _TOGGLE_SCHEDULE_SQL
    async with AsyncSessionLocal() as db:
        res = await db.execute(stmt, {"id": schedule_id, "chat_id": chat_id})
        found = res.scalar_one_or_none() is not None
        schedules = list(
            (
                await db.execute(
                    select(TelegramSchedule)
                    .where(TelegramSchedule.chat_id == chat_id)
                    .order_by(TelegramSchedule.notify_time, TelegramSchedule.id)
                )
            )
            .scalars()
            .all()
        )
        await db.commit()
        return found, schedules


async def _load_weather_now() -> Any:
    """Fetch current reading in a short DB session."""
    async with AsyncSessionLocal() as db:
        return await fetch_current_weather(db)


async def _load_weather_today(tz_name: str) -> dict[str, Any]:
    """Fetch today's summary in a short DB session."""
    async with AsyncSessionLocal() as db:
        return await fetch_today_summary(db, tz_name)


async def _load_records(period: str, tz_name: str) -> Any:
    """Fetch period records in a short DB session."""
    async with AsyncSessionLocal() as db:
        return await fetch_period_records(db, period, tz_name)


async def _handle_command(
    chat_id: int,
    first_name: str | None,
    raw_text: str,
    tz_name: str,
    client: TelegramClient,
) -> None:
    """Route slash commands after clearing any active conversation state."""
    await _clear_state(chat_id)
    cmd = raw_text.split()[0].split("@")[0].lower()

    if cmd in ("/start", "/ayuda"):
        await _safe_send(client, chat_id, format_welcome(first_name), main_menu_keyboard())
        return
    if cmd == "/menu":
        await _safe_send(
            client,
            chat_id,
            "📱 <b>Menú principal</b>\nSelecciona una opción:",
            main_menu_keyboard(),
        )
        return
    if cmd == "/cancelar":
        await _safe_send(client, chat_id, "❌ Operación cancelada.", main_menu_keyboard())
        return
    if cmd == "/tiempo":
        reading = await _load_weather_now()
        await _safe_send(client, chat_id, format_current_weather(reading, tz_name), back_to_menu_keyboard())
        return
    if cmd in ("/hoy", "/resumen"):
        summary = await _load_weather_today(tz_name)
        await _safe_send(client, chat_id, format_today_summary(summary, tz_name), back_to_menu_keyboard())
        return
    if cmd == "/records":
        records = await _load_records("daily", tz_name)
        await _safe_send(client, chat_id, format_records(records, tz_name), records_period_keyboard("daily"))
        return

    await _handle_management_command(chat_id, cmd, client)


async def _handle_management_command(
    chat_id: int,
    cmd: str,
    client: TelegramClient,
) -> None:
    """Handle /alertas, /avisos, /programar, and unknown commands."""
    if cmd == "/alertas":
        alerts = await _list_alerts(chat_id)
        await _safe_send(client, chat_id, format_alerts_list(alerts), alerts_list_keyboard(alerts))
        return
    if cmd == "/avisos":
        schedules = await _list_schedules(chat_id)
        await _safe_send(client, chat_id, format_schedules_list(schedules), schedules_list_keyboard(schedules))
        return
    if cmd == "/programar":
        schedules = await _list_schedules(chat_id)
        if len(schedules) >= MAX_SCHEDULES_PER_USER:
            await _safe_send(
                client,
                chat_id,
                f"⚠️ Has alcanzado el límite de <b>{MAX_SCHEDULES_PER_USER}</b> avisos diarios.\n\n"
                + format_schedules_list(schedules),
                schedules_list_keyboard(schedules),
            )
            return
        await _safe_send(
            client,
            chat_id,
            "⏰ <b>Nuevo aviso diario</b>\n\nElige la hora de envío:",
            schedule_hour_keyboard(),
        )
        return

    await _safe_send(
        client,
        chat_id,
        "❓ Comando no reconocido. Usa /ayuda o /menu para ver las opciones disponibles.",
        main_menu_keyboard(),
    )


async def _handle_awaiting_alert_value(
    chat_id: int,
    raw_text: str,
    state_data: dict[str, Any],
    client: TelegramClient,
) -> None:
    """Validate and save a custom numeric alert threshold from user input."""
    metric = state_data.get("metric")
    operator = state_data.get("operator")
    if metric not in ALERT_LIMITS or operator not in ("gte", "lte"):
        await _clear_state(chat_id)
        await _safe_send(client, chat_id, "⚠️ Estado de alerta inválido.", main_menu_keyboard())
        return

    try:
        threshold = validate_alert_threshold(metric, raw_text)
    except ValueError as exc:
        await _safe_send(
            client,
            chat_id,
            f"⚠️ {html.escape(str(exc))}\n\nInténtalo de nuevo o pulsa cancelar.",
            cancel_keyboard("al:list"),
        )
        return

    created, alerts = await _create_alert_tx(chat_id, metric, operator, threshold)
    prefix = (
        "✅ <b>Alerta creada correctamente.</b>\n\n"
        if created
        else f"⚠️ Has alcanzado el límite de <b>{MAX_ALERTS_PER_USER}</b> alertas.\n\n"
    )
    await _safe_send(
        client,
        chat_id,
        prefix + format_alerts_list(alerts),
        alerts_list_keyboard(alerts),
    )


async def _handle_awaiting_schedule_time(
    chat_id: int,
    raw_text: str,
    client: TelegramClient,
) -> None:
    """Validate custom HH:MM schedule input and show day-mode keyboard."""
    match = SCHEDULE_TIME_RE.match(raw_text.strip())
    if not match:
        await _safe_send(
            client,
            chat_id,
            "⚠️ Formato de hora no válido. Escribe una hora en formato <b>HH:MM</b> "
            "(por ejemplo, <code>08:30</code> o <code>21:15</code>).",
            cancel_keyboard("sc:list"),
        )
        return

    hour, minute = int(match.group(1)), int(match.group(2))
    await _clear_state(chat_id)
    await _safe_send(
        client,
        chat_id,
        f"⏰ Hora seleccionada: <b>{hour:02d}:{minute:02d}</b>\n\n¿Qué días quieres recibir el aviso?",
        schedule_days_keyboard(hour, minute),
    )


async def _handle_state_input(
    chat_id: int,
    raw_text: str,
    chat_state: str,
    state_data: dict[str, Any],
    state_updated_at: datetime | None,
    client: TelegramClient,
) -> None:
    """Handle non-command text when user has an active conversation state."""
    now_utc = datetime.now(timezone.utc)
    if state_updated_at is not None:
        aware_updated = (
            state_updated_at
            if state_updated_at.tzinfo is not None
            else state_updated_at.replace(tzinfo=timezone.utc)
        )
        is_expired = (now_utc - aware_updated) > timedelta(minutes=STATE_TTL_MINUTES)
    else:
        is_expired = True

    if is_expired:
        await _clear_state(chat_id)
        await _safe_send(
            client,
            chat_id,
            "⌛ La operación anterior ha caducado. Usa el menú para intentarlo de nuevo.",
            main_menu_keyboard(),
        )
        return

    if chat_state == "awaiting_alert_value":
        await _handle_awaiting_alert_value(chat_id, raw_text, state_data, client)
        return
    if chat_state == "awaiting_schedule_time":
        await _handle_awaiting_schedule_time(chat_id, raw_text, client)
        return

    await _clear_state(chat_id)
    await _safe_send(client, chat_id, "📱 Usa el menú para continuar:", main_menu_keyboard())


async def _handle_weather_and_records_cb(
    chat_id: int,
    message_id: int,
    cb_id: str,
    data: str,
    tz_name: str,
    client: TelegramClient,
) -> None:
    """Handle menu, weather, and records inline callback buttons."""
    if data == "menu:main":
        await _clear_state(chat_id)
        await _safe_edit(
            client,
            chat_id,
            message_id,
            "📱 <b>Menú principal</b>\nSelecciona una opción:",
            main_menu_keyboard(),
        )
    elif data == "wx:now":
        reading = await _load_weather_now()
        await _safe_edit(client, chat_id, message_id, format_current_weather(reading, tz_name), back_to_menu_keyboard())
    elif data == "wx:today":
        summary = await _load_weather_today(tz_name)
        await _safe_edit(client, chat_id, message_id, format_today_summary(summary, tz_name), back_to_menu_keyboard())
    elif data.startswith("rec:"):
        period = data.split(":", 1)[1]
        if period not in PERIOD_TYPES:
            await _safe_answer(client, cb_id, "Periodo no válido.")
            return
        records = await _load_records(period, tz_name)
        await _safe_edit(client, chat_id, message_id, format_records(records, tz_name), records_period_keyboard(period))

    await _safe_answer(client, cb_id)


async def _handle_alert_manage_cb(
    chat_id: int,
    message_id: int,
    cb_id: str,
    parts: list[str],
    client: TelegramClient,
) -> None:
    """Handle alert list, new, toggle, and delete callbacks."""
    action = parts[1]
    if action == "list":
        await _clear_state(chat_id)
        alerts = await _list_alerts(chat_id)
        await _safe_edit(client, chat_id, message_id, format_alerts_list(alerts), alerts_list_keyboard(alerts))
        await _safe_answer(client, cb_id)
        return

    if action == "new":
        alerts = await _list_alerts(chat_id)
        if len(alerts) >= MAX_ALERTS_PER_USER:
            await _safe_answer(
                client,
                cb_id,
                f"Has alcanzado el máximo de {MAX_ALERTS_PER_USER} alertas.",
                show_alert=True,
            )
            return
        await _safe_edit(
            client,
            chat_id,
            message_id,
            "🔔 <b>Nueva alerta</b>\n\nElige la variable meteorológica:",
            alert_metric_keyboard(),
        )
        await _safe_answer(client, cb_id)
        return

    if action in ("tog", "del") and len(parts) == 3:
        alert_id = _parse_positive_int(parts[2])
        if alert_id is None:
            await _safe_answer(client, cb_id, "Alerta no válida.")
            return
        found, alerts = await _mutate_alert_tx(chat_id, alert_id, delete=(action == "del"))
        if not found:
            await _safe_answer(client, cb_id, "Alerta no encontrada.", show_alert=True)
            return
        await _safe_edit(client, chat_id, message_id, format_alerts_list(alerts), alerts_list_keyboard(alerts))
        await _safe_answer(client, cb_id, "🗑️ Alerta eliminada" if action == "del" else "✅ Alerta actualizada")
        return

    await _safe_answer(client, cb_id, "Acción no reconocida.")


async def _handle_alert_set_cb(
    chat_id: int,
    message_id: int,
    cb_id: str,
    metric: str,
    operator: str,
    raw_threshold: str,
    client: TelegramClient,
) -> None:
    """Persist a preset threshold alert from an inline button callback."""
    try:
        threshold = validate_alert_threshold(metric, raw_threshold)
    except ValueError:
        await _safe_answer(client, cb_id, "Umbral no válido.", show_alert=True)
        return

    created, alerts = await _create_alert_tx(chat_id, metric, operator, threshold)
    await _safe_edit(client, chat_id, message_id, format_alerts_list(alerts), alerts_list_keyboard(alerts))
    msg = "✅ Alerta creada" if created else f"Máximo de {MAX_ALERTS_PER_USER} alertas alcanzado"
    await _safe_answer(client, cb_id, msg, show_alert=not created)


async def _handle_alert_cust_cb(
    chat_id: int,
    message_id: int,
    cb_id: str,
    metric: str,
    operator: str,
    client: TelegramClient,
) -> None:
    """Enter custom threshold input state for an alert metric and operator."""
    alerts = await _list_alerts(chat_id)
    if len(alerts) >= MAX_ALERTS_PER_USER:
        await _safe_answer(
            client,
            cb_id,
            f"Has alcanzado el máximo de {MAX_ALERTS_PER_USER} alertas.",
            show_alert=True,
        )
        return

    await _set_state(chat_id, "awaiting_alert_value", {"metric": metric, "operator": operator})
    low, high = ALERT_LIMITS[metric]
    unit = METRIC_UNITS.get(metric, "")
    await _safe_edit(
        client,
        chat_id,
        message_id,
        f"✏️ Escribe el umbral numérico para <b>{METRIC_LABELS[metric]} "
        f"{OPERATOR_LABELS[operator]}</b> ({low:g} a {high:g} {unit}):",
        cancel_keyboard("al:list"),
    )
    await _safe_answer(client, cb_id)


async def _handle_alert_op_cb(
    chat_id: int,
    message_id: int,
    cb_id: str,
    metric: str,
    operator: str,
    client: TelegramClient,
) -> None:
    """Show preset threshold buttons for the selected alert metric and operator."""
    await _safe_edit(
        client,
        chat_id,
        message_id,
        f"🔔 <b>Nueva alerta — {METRIC_LABELS[metric]} ({OPERATOR_LABELS[operator]})</b>\n\n"
        "Elige un umbral o introduce un valor personalizado:",
        alert_presets_keyboard(metric, operator),
    )
    await _safe_answer(client, cb_id)


async def _handle_alert_wizard_cb(
    chat_id: int,
    message_id: int,
    cb_id: str,
    parts: list[str],
    client: TelegramClient,
) -> None:
    """Handle alert creation wizard steps (metric, operator, preset, custom)."""
    action = parts[1]
    if action == "m" and len(parts) == 3 and parts[2] in ALERT_LIMITS:
        metric = parts[2]
        await _safe_edit(
            client,
            chat_id,
            message_id,
            f"🔔 <b>Nueva alerta — {METRIC_LABELS[metric]}</b>\n\nElige la condición:",
            alert_operator_keyboard(metric),
        )
        await _safe_answer(client, cb_id)
        return

    if len(parts) < 4 or parts[2] not in ALERT_LIMITS or parts[3] not in ("gte", "lte"):
        await _safe_answer(client, cb_id, "Opción no válida.")
        return

    metric, operator = parts[2], parts[3]
    dispatch = {
        ("op", 4): lambda: _handle_alert_op_cb(chat_id, message_id, cb_id, metric, operator, client),
        ("set", 5): lambda: _handle_alert_set_cb(
            chat_id, message_id, cb_id, metric, operator, parts[4], client
        ),
        ("cust", 4): lambda: _handle_alert_cust_cb(chat_id, message_id, cb_id, metric, operator, client),
    }
    handler = dispatch.get((action, len(parts)))
    if handler is not None:
        await handler()
        return

    await _safe_answer(client, cb_id, "Opción no válida.")


async def _handle_schedule_manage_cb(
    chat_id: int,
    message_id: int,
    cb_id: str,
    parts: list[str],
    client: TelegramClient,
) -> None:
    """Handle schedule list, new, custom prompt, toggle, and delete callbacks."""
    action = parts[1]
    if action == "list":
        await _clear_state(chat_id)
        schedules = await _list_schedules(chat_id)
        await _safe_edit(client, chat_id, message_id, format_schedules_list(schedules), schedules_list_keyboard(schedules))
        await _safe_answer(client, cb_id)
        return

    if action in ("new", "cust"):
        schedules = await _list_schedules(chat_id)
        if len(schedules) >= MAX_SCHEDULES_PER_USER:
            await _safe_answer(
                client,
                cb_id,
                f"Has alcanzado el máximo de {MAX_SCHEDULES_PER_USER} avisos diarios.",
                show_alert=True,
            )
            return
        if action == "new":
            await _safe_edit(
                client,
                chat_id,
                message_id,
                "⏰ <b>Nuevo aviso diario</b>\n\nElige la hora de envío:",
                schedule_hour_keyboard(),
            )
        else:
            await _set_state(chat_id, "awaiting_schedule_time", {})
            await _safe_edit(
                client,
                chat_id,
                message_id,
                "⏰ Escribe la hora a la que quieres recibir el aviso diario en formato "
                "<b>HH:MM</b> (por ejemplo, <code>08:30</code>):",
                cancel_keyboard("sc:list"),
            )
        await _safe_answer(client, cb_id)
        return

    if action in ("tog", "del") and len(parts) == 3:
        sched_id = _parse_positive_int(parts[2])
        if sched_id is None:
            await _safe_answer(client, cb_id, "Aviso no válido.")
            return
        found, schedules = await _mutate_schedule_tx(chat_id, sched_id, delete=(action == "del"))
        if not found:
            await _safe_answer(client, cb_id, "Aviso no encontrado.", show_alert=True)
            return
        await _safe_edit(client, chat_id, message_id, format_schedules_list(schedules), schedules_list_keyboard(schedules))
        await _safe_answer(client, cb_id, "🗑️ Aviso eliminado" if action == "del" else "✅ Aviso actualizado")
        return

    await _safe_answer(client, cb_id, "Acción no reconocida.")


def _parse_hour_minute(parts: list[str]) -> tuple[int, int] | None:
    """Parse and validate hour/minute integers from schedule callback parts."""
    try:
        hour = int(parts[2])
        minute = int(parts[3]) if len(parts) >= 4 else 0
    except (IndexError, ValueError):
        return None
    if 0 <= hour <= 23 and 0 <= minute <= 59:
        return hour, minute
    return None


async def _handle_schedule_wizard_cb(
    chat_id: int,
    message_id: int,
    cb_id: str,
    parts: list[str],
    client: TelegramClient,
) -> None:
    """Handle schedule hour, minute, and days-mode selection callbacks."""
    parsed = _parse_hour_minute(parts)
    if parsed is None:
        await _safe_answer(client, cb_id, "Hora no válida.")
        return

    hour, minute = parsed
    action = parts[1]
    if action == "h" and len(parts) == 3:
        await _safe_edit(
            client,
            chat_id,
            message_id,
            f"⏰ <b>Nuevo aviso diario ({hour:02d}:XX)</b>\n\nElige los minutos:",
            schedule_minute_keyboard(hour),
        )
        await _safe_answer(client, cb_id)
        return

    if action == "m" and len(parts) == 4:
        await _safe_edit(
            client,
            chat_id,
            message_id,
            f"⏰ <b>Nuevo aviso diario ({hour:02d}:{minute:02d})</b>\n\n¿Qué días quieres recibirlo?",
            schedule_days_keyboard(hour, minute),
        )
        await _safe_answer(client, cb_id)
        return

    if action == "d" and len(parts) == 5 and parts[4] in DAYS_MODE_LABELS:
        status_flag, schedules = await _create_schedule_tx(chat_id, time(hour, minute), parts[4])
        await _safe_edit(client, chat_id, message_id, format_schedules_list(schedules), schedules_list_keyboard(schedules))
        feedback = {
            "created": "✅ Aviso programado",
            "duplicate": "ℹ️ Ese aviso ya existe.",
            "limit": f"Máximo de {MAX_SCHEDULES_PER_USER} avisos alcanzado",
        }[status_flag]
        await _safe_answer(client, cb_id, feedback, show_alert=(status_flag == "limit"))
        return

    await _safe_answer(client, cb_id, "Opción no válida.")


def _extract_private_chat_id(chat: dict[str, Any]) -> int | None:
    """Return integer chat_id if chat is a private chat, otherwise None."""
    if chat.get("type") != "private":
        return None
    chat_id = chat.get("id")
    if isinstance(chat_id, bool) or not isinstance(chat_id, int):
        return None
    return chat_id


async def _route_callback_data(
    chat_id: int,
    message_id: int,
    cb_id: str,
    data: str,
    tz_name: str,
    client: TelegramClient,
) -> None:
    """Route callback_data by domain prefix to the appropriate handler."""
    parts = data.split(":")
    if data == "menu:main" or data.startswith(("wx:", "rec:")):
        await _handle_weather_and_records_cb(chat_id, message_id, cb_id, data, tz_name, client)
    elif data.startswith("al:") and len(parts) >= 2:
        is_manage = parts[1] in ("list", "new", "tog", "del")
        handler = _handle_alert_manage_cb if is_manage else _handle_alert_wizard_cb
        await handler(chat_id, message_id, cb_id, parts, client)
    elif data.startswith("sc:") and len(parts) >= 2:
        is_manage = parts[1] in ("list", "new", "cust", "tog", "del")
        handler = _handle_schedule_manage_cb if is_manage else _handle_schedule_wizard_cb
        await handler(chat_id, message_id, cb_id, parts, client)
    else:
        await _safe_answer(client, cb_id)


def _is_valid_callback_sender(from_user: Any, chat_id: int) -> bool:
    """Verify callback sender ID matches private chat_id when provided."""
    if not isinstance(from_user, dict) or "id" not in from_user:
        return True
    sender_id = from_user.get("id")
    return not isinstance(sender_id, bool) and sender_id == chat_id


async def _handle_callback_query(cb: dict[str, Any], client: TelegramClient) -> None:
    """Validate and route an inline keyboard callback query."""
    cb_id = cb.get("id")
    msg = cb.get("message") or {}
    chat_id = _extract_private_chat_id(msg.get("chat") or {})
    message_id = msg.get("message_id")
    if (
        not cb_id
        or chat_id is None
        or isinstance(message_id, bool)
        or not isinstance(message_id, int)
    ):
        return

    from_user = cb.get("from") or {}
    if not _is_valid_callback_sender(from_user, chat_id):
        return

    settings = get_settings()
    if settings.allowed_telegram_chat_ids and chat_id not in settings.allowed_telegram_chat_ids:
        await _safe_answer(client, cb_id, "⛔ Este bot está restringido a usuarios autorizados.", show_alert=True)
        return

    await _upsert_user(chat_id, from_user if isinstance(from_user, dict) else {})
    await _route_callback_data(chat_id, message_id, cb_id, cb.get("data") or "", settings.tz, client)


async def _handle_message(message: dict[str, Any], client: TelegramClient) -> None:
    """Validate and route a private text message."""
    chat_id = _extract_private_chat_id(message.get("chat") or {})
    text_body = message.get("text")
    if chat_id is None or not isinstance(text_body, str):
        return

    settings = get_settings()
    if settings.allowed_telegram_chat_ids and chat_id not in settings.allowed_telegram_chat_ids:
        await _safe_send(client, chat_id, "⛔ Este bot está restringido a usuarios autorizados.")
        return

    from_user = message.get("from") or {}
    chat_state, state_data, state_updated_at = await _upsert_user(chat_id, from_user)
    stripped = text_body.strip()
    if stripped.startswith("/"):
        await _handle_command(chat_id, from_user.get("first_name"), stripped, settings.tz, client)
        return

    if chat_state:
        await _handle_state_input(chat_id, stripped, chat_state, state_data, state_updated_at, client)
        return

    await _safe_send(
        client,
        chat_id,
        "🤖 Usa el menú o los comandos (/tiempo, /hoy, /records, /alertas, /avisos) para interactuar.",
        main_menu_keyboard(),
    )


async def handle_telegram_update(update: dict[str, Any], client: TelegramClient) -> None:
    """Dispatch a Telegram webhook update safely without crashing background tasks."""
    try:
        if "callback_query" in update and isinstance(update["callback_query"], dict):
            await _handle_callback_query(update["callback_query"], client)
        elif "message" in update and isinstance(update["message"], dict):
            await _handle_message(update["message"], client)
    except Exception as exc:
        logger.error(
            "Unhandled error processing Telegram update: %s",
            _sanitize_error(exc, get_settings().telegram_bot_token),
        )
