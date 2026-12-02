-- ============================================
-- Weather Station — Database Initialization
-- ============================================
-- Este script se ejecuta automáticamente al crear el contenedor TimescaleDB

-- Activar la extensión TimescaleDB
CREATE EXTENSION IF NOT EXISTS timescaledb;

-- Tabla principal de datos meteorológicos
CREATE TABLE IF NOT EXISTS weather_data (
    time            TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    temperature     DOUBLE PRECISION,
    humidity        DOUBLE PRECISION,
    pressure        DOUBLE PRECISION,
    wind_speed      DOUBLE PRECISION,
    wind_direction  DOUBLE PRECISION,
    wind_gust       DOUBLE PRECISION,
    rain            DOUBLE PRECISION,
    uv_index        DOUBLE PRECISION,
    illuminance     DOUBLE PRECISION
);

-- Convertir a hypertable de TimescaleDB (optimizado para series temporales)
SELECT create_hypertable('weather_data', 'time', if_not_exists => TRUE);

-- Índice para consultas por rango de tiempo (ya incluido en hypertable, pero explícito)
CREATE INDEX IF NOT EXISTS idx_weather_time ON weather_data (time DESC);

-- Política de retención automática: mantener 1 año de datos
SELECT add_retention_policy('weather_data', INTERVAL '1 year', if_not_exists => TRUE);

-- Vista materializada continua: estadísticas por hora
CREATE MATERIALIZED VIEW IF NOT EXISTS hourly_weather_stats
WITH (timescaledb.continuous) AS
SELECT
    time_bucket('1 hour', time) AS bucket,
    AVG(temperature)    AS avg_temp,
    MIN(temperature)    AS min_temp,
    MAX(temperature)    AS max_temp,
    AVG(humidity)       AS avg_humidity,
    MIN(humidity)       AS min_humidity,
    MAX(humidity)       AS max_humidity,
    AVG(pressure)       AS avg_pressure,
    AVG(wind_speed)     AS avg_wind_speed,
    MAX(wind_speed)     AS max_wind_speed,
    MAX(wind_gust)      AS max_wind_gust,
    SUM(rain)           AS total_rain,
    MAX(uv_index)       AS max_uv_index,
    AVG(illuminance)    AS avg_illuminance,
    COUNT(*)            AS sample_count
FROM weather_data
GROUP BY bucket
WITH NO DATA;

-- Vista materializada continua: estadísticas diarias
CREATE MATERIALIZED VIEW IF NOT EXISTS daily_weather_stats
WITH (timescaledb.continuous) AS
SELECT
    time_bucket('1 day', time) AS bucket,
    AVG(temperature)    AS avg_temp,
    MIN(temperature)    AS min_temp,
    MAX(temperature)    AS max_temp,
    AVG(humidity)       AS avg_humidity,
    MIN(humidity)       AS min_humidity,
    MAX(humidity)       AS max_humidity,
    AVG(pressure)       AS avg_pressure,
    AVG(wind_speed)     AS avg_wind_speed,
    MAX(wind_speed)     AS max_wind_speed,
    MAX(wind_gust)      AS max_wind_gust,
    SUM(rain)           AS total_rain,
    MAX(uv_index)       AS max_uv_index,
    AVG(illuminance)    AS avg_illuminance,
    COUNT(*)            AS sample_count
FROM weather_data
GROUP BY bucket
WITH NO DATA;

-- Políticas de refresco automático para las vistas materializadas
SELECT add_continuous_aggregate_policy('hourly_weather_stats',
    start_offset    => INTERVAL '3 hours',
    end_offset      => INTERVAL '1 hour',
    schedule_interval => INTERVAL '1 hour',
    if_not_exists   => TRUE
);

SELECT add_continuous_aggregate_policy('daily_weather_stats',
    start_offset    => INTERVAL '3 days',
    end_offset      => INTERVAL '1 day',
    schedule_interval => INTERVAL '1 day',
    if_not_exists   => TRUE
);

-- Tabla permanente de récords históricos (sin política de retención)
CREATE TABLE IF NOT EXISTS weather_records (
    period_type   TEXT             NOT NULL CHECK (period_type IN ('daily', 'weekly', 'monthly', 'yearly', 'all_time')),
    period_key    TEXT             NOT NULL,
    metric        TEXT             NOT NULL,
    stat_type     TEXT             NOT NULL CHECK (stat_type IN ('min', 'max', 'sum')),
    value         DOUBLE PRECISION NOT NULL,
    recorded_at   TIMESTAMPTZ      NOT NULL,
    updated_at    TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
    PRIMARY KEY (period_type, period_key, metric, stat_type)
);

-- Índice para consultar las claves disponibles de un periodo ordenadas de más reciente a más antigua
CREATE INDEX IF NOT EXISTS idx_weather_records_lookup
    ON weather_records (period_type, period_key DESC);

-- ============================================
-- Tablas para el bot de Telegram
-- ============================================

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
