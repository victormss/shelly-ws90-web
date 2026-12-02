"""Weather Station API — Main application."""

import asyncio
from contextlib import asynccontextmanager
import logging

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import text

from app.config import get_settings
from app.database import engine
from app.routers import ingest, telegram, weather
from app.schemas import HealthResponse
from app.services.telegram.client import TelegramClient, extract_bot_username
from app.services.telegram.handlers import BOT_COMMANDS
from app.services.telegram.scheduler import scheduler_loop

logger = logging.getLogger(__name__)
settings = get_settings()

TELEGRAM_STARTUP_LOCK_KEY = 74829104


async def _register_telegram_bot(client: TelegramClient) -> None:
    """Register bot commands and webhook once across workers using a PG advisory lock."""
    try:
        async with engine.connect() as conn:
            await conn.execution_options(isolation_level="AUTOCOMMIT")
            acquired = await conn.scalar(
                text("SELECT pg_try_advisory_lock(:lock_key)"),
                {"lock_key": TELEGRAM_STARTUP_LOCK_KEY},
            )
            if not acquired:
                return
            try:
                await client.set_my_commands(BOT_COMMANDS)
                webhook_url = (settings.telegram_webhook_url or "").strip()
                webhook_secret = (settings.telegram_webhook_secret or "").strip()
                if webhook_url and webhook_secret:
                    await client.set_webhook(webhook_url, webhook_secret)
            finally:
                try:
                    await conn.execute(
                        text("SELECT pg_advisory_unlock(:lock_key)"),
                        {"lock_key": TELEGRAM_STARTUP_LOCK_KEY},
                    )
                except Exception:
                    await conn.invalidate()
    except Exception as exc:
        logger.warning("Telegram startup registration skipped: %s", type(exc).__name__)


async def _fetch_telegram_bot_username(client: TelegramClient) -> str | None:
    """Fetch and validate the Telegram bot username without failing startup."""
    try:
        resp = await client.get_me()
        return extract_bot_username(resp)
    except Exception as exc:
        logger.warning("Telegram getMe lookup failed: %s", type(exc).__name__)
        return None


async def _stop_scheduler(
    stop_event: asyncio.Event | None,
    scheduler_task: asyncio.Task | None,
) -> None:
    """Signal the Telegram scheduler loop to stop and wait cleanly for completion."""
    if stop_event is None or scheduler_task is None:
        return
    stop_event.set()
    try:
        await asyncio.wait_for(scheduler_task, timeout=5.0)
    except asyncio.TimeoutError:
        scheduler_task.cancel()
        await asyncio.gather(scheduler_task, return_exceptions=True)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifespan: startup and shutdown events."""
    # Startup: verify DB connection
    async with engine.begin() as conn:
        await conn.execute(text("SELECT 1"))
    print("✅ Database connection verified")

    telegram_client: TelegramClient | None = None
    stop_event: asyncio.Event | None = None
    scheduler_task: asyncio.Task | None = None

    if settings.telegram_enabled:
        telegram_client = TelegramClient((settings.telegram_bot_token or "").strip())
        app.state.telegram_client = telegram_client
        await _register_telegram_bot(telegram_client)
        app.state.telegram_bot_username = await _fetch_telegram_bot_username(telegram_client)
        stop_event = asyncio.Event()
        scheduler_task = asyncio.create_task(scheduler_loop(stop_event, telegram_client))

    try:
        yield
    finally:
        await _stop_scheduler(stop_event, scheduler_task)
        if telegram_client is not None:
            await telegram_client.close()
        await engine.dispose()
        print("🔌 Database connection closed")


app = FastAPI(
    title=settings.app_name,
    version=settings.app_version,
    description=(
        "API pública para datos meteorológicos de la estación Ecowitt WS90. "
        "Datos recogidos via Zigbee2MQTT → Home Assistant."
    ),
    docs_url="/api/docs",
    redoc_url="/api/redoc",
    openapi_url="/api/openapi.json",
    lifespan=lifespan,
)

# CORS middleware
origins = [o.strip() for o in settings.allowed_origins.split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials="*" not in origins,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)

# Routers
app.include_router(ingest.router)
app.include_router(weather.router)
app.include_router(telegram.router)


@app.get(
    "/api/health",
    response_model=HealthResponse,
    tags=["system"],
    summary="Health check",
)
async def health_check() -> HealthResponse:
    """Check API and database health."""
    db_status = "connected"
    try:
        async with engine.begin() as conn:
            await conn.execute(text("SELECT 1"))
    except Exception:
        db_status = "disconnected"

    return HealthResponse(
        status="healthy" if db_status == "connected" else "degraded",
        version=settings.app_version,
        database=db_status,
    )
