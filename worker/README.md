# Estación Meteorológica WS90 — Cloudflare Worker + D1

Implementación Edge de la API y bot de Telegram de la estación meteorológica Ecowitt WS90 sobre **Cloudflare Workers** (`Hono` + `@hono/zod-openapi`), **Cloudflare D1** (SQLite) y **Workers Static Assets** (`../frontend/dist`), manteniendo paridad 1:1 con `weather-api/` y `db/init.sql`.

---

## Arquitectura Edge

- **Runtime**: Cloudflare Worker (`src/index.ts`, `compatibility_date: "2026-12-08"`, `nodejs_compat`).
- **Routing y validación**: `OpenAPIHono` con esquemas Zod compartidos (`src/schemas.ts`), especificación OpenAPI 3.1 en `/api/openapi.json` y Swagger UI en `/api/docs`.
- **Frontend estático**: servido directamente por Cloudflare Assets (`../frontend/dist`) con `run_worker_first: ["/api/*"]`.
- **Base de datos**: Cloudflare D1 (`db/d1/migrations/0001_init.sql`) con:
  - `weather_data` (`ts INTEGER PRIMARY KEY`, epoch ms UTC).
  - `hourly_weather_stats` y `daily_weather_stats` actualizados incrementalmente de forma atómica en `POST /api/weather/ingest` mediante `DB.batch(...)`.
  - `weather_records` (`WITHOUT ROWID`) para récords diarios, semanales, mensuales, anuales y totales.
  - `telegram_users`, `telegram_alerts` y `telegram_schedules` para el bot de Telegram integrado.
- **Caché y Rate Limiting**: `caches.default` para lecturas públicas (`GET /api/weather/*`, `GET /api/telegram/info`) con purga de `/api/weather/current` en cada ingestión, y bindings nativos `API_LIMITER` (30 r/m), `INGEST_LIMITER` (15 r/m) y `TELEGRAM_LIMITER` (60 r/m).
- **Planificador y retención**: Cron Trigger `* * * * *` (`scheduled()`) que ejecuta los resúmenes diarios de Telegram y, a las `03:05 UTC`, elimina filas de `weather_data` anteriores a `RETENTION_DAYS` (365 por defecto) preservando `weather_records` y las tablas agregadas.
- **Observabilidad**: Workers Logs (`head_sampling_rate: 1`) y Traces (`head_sampling_rate: 0.1`) habilitados en producción y staging, con logs JSON estructurados y redacción automática de secretos.

---

## Desarrollo local

Todos los comandos se ejecutan desde el directorio `worker/`:

```powershell
cd worker
npm ci
```

### 1. Variables locales

Copia `.dev.vars.example` como `.dev.vars` (ignorado por Git) y define al menos `API_SECRET_KEY`:

```powershell
Copy-Item .dev.vars.example .dev.vars
```

### 2. Migraciones D1 locales, comprobaciones y tests

```powershell
npm run db:migrate:local
npm run typecheck
npm test
npm run build:dry-run
npx wrangler deploy --env staging --dry-run --outdir .wrangler/dry-run-staging
```

La suite de tests (`vitest run`) utiliza `@cloudflare/vitest-plugin` + Miniflare (`workerd`) con D1 real y las migraciones de `../db/d1/migrations`, sin requerir cuenta ni credenciales de Cloudflare.

### 3. Servidor local (`wrangler dev`)

```powershell
npm run dev
```

Expone el frontend y la API en `http://localhost:8787`:

```powershell
$headers = @{ Authorization = "Bearer change-me-local-ingest-secret" }
$body = @{
  temperature = 21.4; humidity = 58; pressure = 1015.2; wind_speed = 8.5;
  wind_direction = 225; wind_gust = 14.1; rain = 0.2; uv_index = 4; illuminance = 32000
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://localhost:8787/api/weather/ingest -Headers $headers -ContentType 'application/json' -Body $body
Invoke-RestMethod http://localhost:8787/api/weather/current
Invoke-RestMethod http://localhost:8787/api/health
```

---

## Runbook de migración y cutover a Cloudflare

> **Estado previo de la zona**: el dominio `victorsantos.com.es` ya está activo en **Cloudflare Free**, con `meteo` y `meteotest` configurados actualmente como registros `A` sin proxy (DNS-only) apuntando a los servidores VPS (`MeteoProd` y `MeteoTest`).

### Fase F1–F2: Crear bases de datos D1, aplicar esquema y cargar secretos

1. Autentica Wrangler (o exporta `CLOUDFLARE_API_TOKEN` y `CLOUDFLARE_ACCOUNT_ID`):

   ```powershell
   npx wrangler login
   ```

2. Crea las dos bases de datos D1 (producción y staging):

   ```powershell
   npx wrangler d1 create weather-db
   npx wrangler d1 create weather-db-staging
   ```

3. Sustituye los UUID marcadores (`00000000-0000-0000-0000-000000000000` y `...-0001`) en `worker/wrangler.jsonc` por los `database_id` reales devueltos en el paso anterior.

4. Aplica la migración inicial remota:

   ```powershell
   npx wrangler d1 migrations apply DB --env staging --remote
   npx wrangler d1 migrations apply DB --remote
   ```

5. Carga los secretos en ambos entornos (nunca los guardes en `wrangler.jsonc`):

   ```powershell
   # Staging
   npx wrangler secret put API_SECRET_KEY --env staging
   npx wrangler secret put TELEGRAM_BOT_TOKEN --env staging
   npx wrangler secret put TELEGRAM_BOT_USERNAME --env staging
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET --env staging
   npx wrangler secret put TELEGRAM_WEBHOOK_URL --env staging
   npx wrangler secret put TELEGRAM_ALLOWED_CHAT_IDS --env staging

   # Producción
   npx wrangler secret put API_SECRET_KEY
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_BOT_USERNAME
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   npx wrangler secret put TELEGRAM_WEBHOOK_URL
   npx wrangler secret put TELEGRAM_ALLOWED_CHAT_IDS
   ```

### Fase F3: Exportación histórica desde `MeteoProd` y carga por lotes en D1

1. Exporta desde `MeteoProd` (TimescaleDB) las tablas `weather_data`, `weather_records`, `telegram_users`, `telegram_alerts` y `telegram_schedules` en formato CSV (`\copy ... TO ... CSV HEADER`) o JSON a un directorio local (p. ej. `.\export-prod\`).

2. Genera lotes SQL idempotentes respetando el límite de 100 parámetros por sentencia y la cuota gratuita diaria de D1 (`100.000 rows_written/día`, usando `85.000` por defecto para absorber índices secundarios de Telegram):

   ```powershell
   node scripts/migrate-postgres-to-d1.mjs `
     --input-dir .\export-prod `
     --output-dir .\d1-batches `
     --tz Europe/Madrid `
     --max-writes-per-batch 85000
   ```

3. Ejecuta los archivos generados (`batch_01.sql`, `batch_02.sql`, ...) en orden contra D1 remoto (un lote por día si el volumen histórico supera la cuota diaria del plan Free):

   ```powershell
   npx wrangler d1 execute DB --remote --file=.\d1-batches\batch_01.sql
   ```

4. Verifica en D1 que los conteos de filas y récords (`SELECT COUNT(*) FROM weather_data`, `weather_records`, `hourly_weather_stats`, `daily_weather_stats`) coinciden con los esperados.

### Fase F4: Validación en paralelo (dual-write) y CI/CD

1. Durante la convivencia con los VPS, mantén `TELEGRAM_DRY_RUN` a `"true"` en el entorno que no debe enviar mensajes reales a los usuarios para evitar notificaciones duplicadas (el Worker seguirá evaluando alertas y marcando horarios en D1 dejando traza JSON en Logs).
2. Despliega manualmente en staging (`npx wrangler deploy --env staging`) o habilita el despliegue automático en GitHub Actions:
   - **Secrets de GitHub**: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_URL`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_BOT_TOKEN_STAGING`, `TELEGRAM_WEBHOOK_URL_STAGING`, `TELEGRAM_WEBHOOK_SECRET_STAGING`.
   - **Variable de GitHub**: `CLOUDFLARE_ENABLED` = `true`.
3. Configura temporalmente un segundo `rest_command` en Home Assistant apuntando a la URL `workers.dev` del Worker para contrastar lecturas, agregados, récords y logs de `telegram_alerts_dry_run` / `telegram_schedules_dry_run` frente a `MeteoProd`.

### Fase F5: Cutover por Custom Domains y registro del webhook de Telegram

1. Asegura `TELEGRAM_DRY_RUN="false"` en `worker/wrangler.jsonc` (producción y staging) y despliega la versión final.
2. En el panel de Cloudflare (**Workers & Pages → Custom Domains**), vincula:
   - Staging (`weather-station-staging`): `meteotest.victorsantos.com.es`.
   - Producción (`weather-station`): `meteo.victorsantos.com.es`.
   *(Cloudflare gestionará automáticamente los registros DNS gestionados por el Worker y los certificados TLS; retira el registro `A` DNS-only previo si el asistente lo requiere.)*
3. Registra los comandos del bot y el webhook HTTPS hacia Cloudflare:

   ```powershell
   $env:TELEGRAM_BOT_TOKEN = "<token-produccion>"
   $env:TELEGRAM_WEBHOOK_URL = "https://meteo.victorsantos.com.es/api/telegram/webhook"
   $env:TELEGRAM_WEBHOOK_SECRET = "<secreto-webhook-produccion>"
   node scripts/register-telegram-webhook.mjs
   ```

4. Verificación final:
   - `Invoke-RestMethod https://meteo.victorsantos.com.es/api/health` → `status: "healthy"`, `database: "connected"`.
   - `Invoke-RestMethod https://meteo.victorsantos.com.es/api/weather/current` → última lectura reciente.
   - `Invoke-RestMethod https://meteo.victorsantos.com.es/api/telegram/info` → `enabled: true`, `url` válida.
   - Comprobar en Cloudflare Workers Observability que el Cron `* * * * *` y las ingestas de Home Assistant responden `200`.

---

## Rollback instantáneo por DNS

Si se detecta cualquier anomalía crítica tras el cutover:

1. En Cloudflare (**Workers & Pages → Settings → Domains & Routes**), elimina el Custom Domain `meteo.victorsantos.com.es` (o `meteotest.victorsantos.com.es`).
2. En **DNS → Records** de `victorsantos.com.es`, vuelve a crear el registro `A` en modo **DNS only** (nube gris) apuntando a la IP pública del VPS (`MeteoProd` o `MeteoTest`).
3. Si el bot de Telegram cambió su webhook hacia Cloudflare, ejecuta la actualización de `setWebhook` o reinicia `weather-api` en el VPS para que recupere el webhook automáticamente.

Los servidores VPS permanecen intactos hasta validar la estabilidad completa en Cloudflare y decidir su apagado definitivo.
