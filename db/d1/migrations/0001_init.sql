-- ============================================
-- Estación Meteorológica — Esquema inicial para Cloudflare D1 (SQLite)
-- ============================================
-- Notas de diseño:
--   1. Todas las marcas temporales (ts, bucket, recorded_at, *_at) se almacenan
--      como enteros UTC en milisegundos (epoch ms) para evitar colisiones dentro
--      del mismo segundo y serializar directamente a ISO-8601.
--   2. weather_data usa `ts INTEGER PRIMARY KEY` (alias directo de `rowid` en SQLite),
--      eliminando el coste de escritura en índices secundarios.
--   3. weather_records usa `WITHOUT ROWID` sobre su clave primaria compuesta sin
--      índices secundarios redundantes para minimizar `rows_written` en D1.

-- Tabla principal de lecturas meteorológicas crudas
CREATE TABLE IF NOT EXISTS weather_data (
    ts              INTEGER PRIMARY KEY,
    temperature     REAL,
    humidity        REAL,
    pressure        REAL,
    wind_speed      REAL,
    wind_direction  REAL,
    wind_gust       REAL,
    rain            REAL,
    uv_index        REAL,
    illuminance     REAL
);

-- Agregados incrementales por hora UTC: bucket = (ts / 3600000) * 3600000
-- Incluye wind_dir_sum y wind_dir_n para servir /api/weather/history?range=30d
CREATE TABLE IF NOT EXISTS hourly_weather_stats (
    bucket           INTEGER PRIMARY KEY,
    temp_sum         REAL    NOT NULL DEFAULT 0,
    temp_n           INTEGER NOT NULL DEFAULT 0,
    min_temp         REAL,
    max_temp         REAL,
    humidity_sum     REAL    NOT NULL DEFAULT 0,
    humidity_n       INTEGER NOT NULL DEFAULT 0,
    min_humidity     REAL,
    max_humidity     REAL,
    pressure_sum     REAL    NOT NULL DEFAULT 0,
    pressure_n       INTEGER NOT NULL DEFAULT 0,
    wind_speed_sum   REAL    NOT NULL DEFAULT 0,
    wind_speed_n     INTEGER NOT NULL DEFAULT 0,
    max_wind_speed   REAL,
    wind_dir_sum     REAL    NOT NULL DEFAULT 0,
    wind_dir_n       INTEGER NOT NULL DEFAULT 0,
    max_wind_gust    REAL,
    rain_sum         REAL    NOT NULL DEFAULT 0,
    rain_n           INTEGER NOT NULL DEFAULT 0,
    max_uv_index     REAL,
    illuminance_sum  REAL    NOT NULL DEFAULT 0,
    illuminance_n    INTEGER NOT NULL DEFAULT 0,
    sample_count     INTEGER NOT NULL DEFAULT 0
);

-- Agregados incrementales diarios: bucket = 00:00:00 hora local (Europe/Madrid) en epoch ms UTC
-- Mantiene exactamente la misma estructura de columnas que hourly_weather_stats
CREATE TABLE IF NOT EXISTS daily_weather_stats (
    bucket           INTEGER PRIMARY KEY,
    temp_sum         REAL    NOT NULL DEFAULT 0,
    temp_n           INTEGER NOT NULL DEFAULT 0,
    min_temp         REAL,
    max_temp         REAL,
    humidity_sum     REAL    NOT NULL DEFAULT 0,
    humidity_n       INTEGER NOT NULL DEFAULT 0,
    min_humidity     REAL,
    max_humidity     REAL,
    pressure_sum     REAL    NOT NULL DEFAULT 0,
    pressure_n       INTEGER NOT NULL DEFAULT 0,
    wind_speed_sum   REAL    NOT NULL DEFAULT 0,
    wind_speed_n     INTEGER NOT NULL DEFAULT 0,
    max_wind_speed   REAL,
    wind_dir_sum     REAL    NOT NULL DEFAULT 0,
    wind_dir_n       INTEGER NOT NULL DEFAULT 0,
    max_wind_gust    REAL,
    rain_sum         REAL    NOT NULL DEFAULT 0,
    rain_n           INTEGER NOT NULL DEFAULT 0,
    max_uv_index     REAL,
    illuminance_sum  REAL    NOT NULL DEFAULT 0,
    illuminance_n    INTEGER NOT NULL DEFAULT 0,
    sample_count     INTEGER NOT NULL DEFAULT 0
);

-- Tabla permanente de récords históricos por horizonte temporal (sin política de retención)
CREATE TABLE IF NOT EXISTS weather_records (
    period_type   TEXT    NOT NULL CHECK (period_type IN ('daily', 'weekly', 'monthly', 'yearly', 'all_time')),
    period_key    TEXT    NOT NULL,
    metric        TEXT    NOT NULL,
    stat_type     TEXT    NOT NULL CHECK (stat_type IN ('min', 'max', 'sum')),
    value         REAL    NOT NULL,
    recorded_at   INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    PRIMARY KEY (period_type, period_key, metric, stat_type)
) WITHOUT ROWID;

-- ============================================
-- Tablas para el bot de Telegram
-- ============================================

-- Usuarios registrados en el bot de Telegram y su estado conversacional
CREATE TABLE IF NOT EXISTS telegram_users (
    chat_id          INTEGER PRIMARY KEY,
    username         TEXT,
    first_name       TEXT,
    is_active        INTEGER NOT NULL DEFAULT 1,
    chat_state       TEXT,
    chat_state_data  TEXT,
    state_updated_at INTEGER,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL
);

-- Alertas meteorológicas por umbral configuradas por cada usuario
CREATE TABLE IF NOT EXISTS telegram_alerts (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id           INTEGER NOT NULL REFERENCES telegram_users(chat_id) ON DELETE CASCADE,
    metric            TEXT    NOT NULL CHECK (metric IN ('temperature', 'wind_speed', 'humidity')),
    operator          TEXT    NOT NULL CHECK (operator IN ('gte', 'lte')),
    threshold         REAL    NOT NULL,
    enabled           INTEGER NOT NULL DEFAULT 1,
    is_triggered      INTEGER NOT NULL DEFAULT 0,
    cooldown_minutes  INTEGER NOT NULL DEFAULT 60 CHECK (cooldown_minutes >= 1 AND cooldown_minutes <= 1440),
    last_triggered_at INTEGER,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telegram_alerts_chat_id
    ON telegram_alerts(chat_id);

CREATE INDEX IF NOT EXISTS idx_telegram_alerts_active
    ON telegram_alerts(enabled, metric)
    WHERE enabled = 1;

-- Resúmenes diarios programados por cada usuario (notify_time en formato fijo 'HH:MM:SS')
CREATE TABLE IF NOT EXISTS telegram_schedules (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id        INTEGER NOT NULL REFERENCES telegram_users(chat_id) ON DELETE CASCADE,
    notify_time    TEXT    NOT NULL,
    days_mode      TEXT    NOT NULL DEFAULT 'daily' CHECK (days_mode IN ('daily', 'weekdays', 'weekends')),
    enabled        INTEGER NOT NULL DEFAULT 1,
    last_sent_date TEXT,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    UNIQUE (chat_id, notify_time, days_mode)
);

CREATE INDEX IF NOT EXISTS idx_telegram_schedules_chat_id
    ON telegram_schedules(chat_id);

CREATE INDEX IF NOT EXISTS idx_telegram_schedules_due
    ON telegram_schedules(enabled, notify_time)
    WHERE enabled = 1;
