-- ============================================
-- Migración: tablas para el bot de Telegram
-- ============================================
-- Crea de forma idempotente las tablas telegram_users, telegram_alerts
-- y telegram_schedules junto con sus índices y restricciones.

BEGIN;

-- Usuarios registrados en el bot de Telegram y su estado de conversación
CREATE TABLE IF NOT EXISTS telegram_users (
    chat_id          BIGINT      PRIMARY KEY,
    username         TEXT,
    first_name       TEXT,
    is_active        BOOLEAN     NOT NULL DEFAULT TRUE,
    chat_state       TEXT,
    chat_state_data  JSONB,
    state_updated_at TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Alertas meteorológicas configuradas por cada usuario
CREATE TABLE IF NOT EXISTS telegram_alerts (
    id                BIGSERIAL        PRIMARY KEY,
    chat_id           BIGINT           NOT NULL REFERENCES telegram_users(chat_id) ON DELETE CASCADE,
    metric            TEXT             NOT NULL CHECK (metric IN ('temperature', 'wind_speed', 'humidity')),
    operator          TEXT             NOT NULL CHECK (operator IN ('gte', 'lte')),
    threshold         DOUBLE PRECISION NOT NULL,
    enabled           BOOLEAN          NOT NULL DEFAULT TRUE,
    is_triggered      BOOLEAN          NOT NULL DEFAULT FALSE,
    cooldown_minutes  INTEGER          NOT NULL DEFAULT 60 CHECK (cooldown_minutes >= 1 AND cooldown_minutes <= 1440),
    last_triggered_at TIMESTAMPTZ,
    created_at        TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ      NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_telegram_alerts_chat_id
    ON telegram_alerts (chat_id);

CREATE INDEX IF NOT EXISTS idx_telegram_alerts_active
    ON telegram_alerts (enabled, metric)
    WHERE enabled = TRUE;

-- Resúmenes programados por cada usuario
CREATE TABLE IF NOT EXISTS telegram_schedules (
    id             BIGSERIAL   PRIMARY KEY,
    chat_id        BIGINT      NOT NULL REFERENCES telegram_users(chat_id) ON DELETE CASCADE,
    notify_time    TIME        NOT NULL,
    days_mode      TEXT        NOT NULL DEFAULT 'daily' CHECK (days_mode IN ('daily', 'weekdays', 'weekends')),
    enabled        BOOLEAN     NOT NULL DEFAULT TRUE,
    last_sent_date DATE,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (chat_id, notify_time, days_mode)
);

CREATE INDEX IF NOT EXISTS idx_telegram_schedules_chat_id
    ON telegram_schedules (chat_id);

CREATE INDEX IF NOT EXISTS idx_telegram_schedules_due
    ON telegram_schedules (enabled, notify_time)
    WHERE enabled = TRUE;

COMMIT;
