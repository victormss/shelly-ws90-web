---
trigger: always_on
---

# Arquitectura del proyecto

## Visión general

Estación meteorológica Ecowitt WS90. Flujo de datos:

```
WS90 → Zigbee2MQTT → Home Assistant (rest_command cada 5 min)
     → POST /api/weather/ingest → FastAPI → TimescaleDB
     → GET /api/weather/* → frontend estático (Nginx)
     ⇄ POST /api/telegram/webhook → Bot de Telegram integrado (+ scheduler)
```

## Stack tecnológico

- **API**: Python 3.12 + FastAPI + uvicorn (2 workers)
- **Base de datos**: TimescaleDB (PostgreSQL 16), hypertable `weather_data` (retención de 1 año), continuous aggregates `hourly_weather_stats` / `daily_weather_stats`, tabla permanente `weather_records` (récords diarios, semanales, mensuales, anuales y totales con fecha/hora exacta) y tablas del bot de Telegram (`telegram_users`, `telegram_alerts`, `telegram_schedules`)
- **Bot de Telegram**: integrado dentro de `weather-api` (0 contenedores extra, feature flag `TELEGRAM_BOT_TOKEN`) mediante webhook HTTPS (`POST /api/telegram/webhook`) y planificador en segundo plano (alertas y resúmenes programados)
- **ORM**: SQLAlchemy async + `asyncpg` (los endpoints de lectura usan SQL crudo con `text()`)
- **Config**: pydantic-settings, variables de entorno vía `.env`
- **Frontend**: HTML/CSS/JS vanilla en `frontend/dist/`, sin build (servido por Nginx en VPS y por Workers Static Assets en Cloudflare)
- **Proxy/SSL**: Nginx + Let's Encrypt (certbot) en VPS; Custom Domains + Edge TLS en Cloudflare
- **Stack Edge coexistente (Cloudflare)**: Worker TypeScript (`worker/`, Hono + `@hono/zod-openapi`) sobre Cloudflare D1 (`db/d1/migrations/`), Rate Limiting nativo (`API_LIMITER`, `INGEST_LIMITER`, `TELEGRAM_LIMITER`), caché Edge (`caches.default`) y Cron Trigger `* * * * *` (resúmenes Telegram + purga diaria a las `03:05 UTC`), con paridad 1:1 respecto a `weather-api/`
- **CI/CD**: GitHub Actions → build + push a GHCR (VPS: staging hace pull manual con `deploy.ps1`; `MeteoProd` ejecuta `watchtower`) + job `worker-test` (`typecheck`, `vitest`, `wrangler deploy --dry-run`) y despliegue condicional a Cloudflare Workers/D1 cuando `vars.CLOUDFLARE_ENABLED == 'true'`
- **Registro de imágenes**: `ghcr.io/victormss/shelly-ws90-web/weather-api`

## Entornos e infraestructura

| Entorno | Servidor SSH | Directorio | Dominio | Rama | Docker Compose | Tags de imagen |
|---|---|---|---|---|---|---|
| Producción | `MeteoProd` | `/home/ubuntu` | `meteo.victorsantos.com.es` | `main` | `docker-compose.yml` | `:latest`, `:sha-<sha7>` |
| Staging | `MeteoTest` | `/opt/weather-station` | `meteotest.victorsantos.com.es` | `develop` | `docker-compose.staging.yml` | `:staging`, `:staging-<sha7>` |
| Cloudflare Prod | Cloudflare Workers (`weather-station`) | `worker/` (`--env=""`) | `meteo.victorsantos.es` (+ `meteocf.victorsantos.com.es` temporal) | `main` | N/A (`wrangler.jsonc`, D1 `weather-db`) | N/A |
| Cloudflare Staging | Cloudflare Workers (`weather-station-staging`) | `worker/` (`--env staging`) | `meteo-stg.victorsantos.es` | `develop` | N/A (`wrangler.jsonc`, D1 `weather-db-staging`) | N/A |
| Local | localhost | raíz del repo | `localhost:8080` (API directa en `:8000`) | cualquiera | `docker-compose.local.yml` | build local |

- MeteoProd y MeteoTest son **máquinas separadas** (Oracle Cloud, 1 GB RAM cada una). No comparten puertos ni volúmenes.
- Los servidores **no tienen el repo clonado**: solo `/home/ubuntu` (en `MeteoProd`) o `/opt/weather-station` (en `MeteoTest`) con compose, `.env`, `nginx/`, `db/init.sql` y `frontend/dist/`.
- `MeteoProd` ejecuta dos servicios extra definidos solo en su `/home/ubuntu/docker-compose.yml`: `watchtower` y `cloudflare-meteo` (6 contenedores en total). `MeteoTest` (staging) solo ejecuta los 4 servicios base (sin `cloudflare-ddns` ni `watchtower`).
- Por tanto, **la imagen Docker solo contiene la API**. Cambios en `frontend/`, `nginx/` o `db/` hay que copiarlos al servidor a mano (ver skill `deploy`).
- Para operar en los servidores, usar siempre la skill `deploy`.

## Estrategia de ramas y CI/CD

```
feature/* → PR a develop → CI (flake8 + pytest + docker build; worker-test) → merge → push :staging a GHCR (+ deploy Cloudflare staging si CLOUDFLARE_ENABLED=true)
develop   → PR a main    → CI → aprobación PR → merge → push :latest a GHCR (+ deploy Cloudflare prod si CLOUDFLARE_ENABLED=true)
```

- **`main`**: protegida. Solo recibe PRs aprobados desde `develop`.
- **`develop`**: integración y staging.
- **`feature/*`**: desarrollo. PRs hacia `develop`.

## Mapa de piezas clave

| Qué | Dónde |
|---|---|
| App FastAPI, health check, lifespan | `weather-api/app/main.py` |
| Modelo ORM | `weather-api/app/models.py` |
| Validación ingest (rangos físicos) y respuestas | `weather-api/app/schemas.py` |
| Servicio de récords históricos | `weather-api/app/services/records.py` |
| Capa compartida de consultas meteorológicas (Telegram/Alexa) | `weather-api/app/services/weather_queries.py` |
| Bot de Telegram (cliente, formateadores, alertas, planificador, handlers) | `weather-api/app/services/telegram/` |
| Endpoints | `weather-api/app/routers/{ingest,weather}.py` |
| Webhook e info de Telegram | `weather-api/app/routers/telegram.py` |
| Schema de BD + continuous aggregates + `weather_records` + Telegram | `db/init.sql`, `db/migrations/20261202_add_telegram_bot.sql` |
| Frontend (tiempo real, históricos y guía del bot) | `frontend/dist/{index.html,historicos.html,bot.html}` |
| Payload que envía Home Assistant | `homeassistant/weather_automation.yaml` |
| Nginx: local / prod / staging y snippets | `nginx/conf.d/{default.conf, default.ssl.conf.template, staging.conf}`, `nginx/snippets/` |
| Worker Edge (Hono, rutas, servicios, Telegram, cron, config) | `worker/src/{index.ts, schemas.ts, types.ts}`, `worker/src/{routes,services,telegram,utils}/`, `worker/wrangler.jsonc` |
| Esquema y migraciones D1 (SQLite) | `db/d1/migrations/0001_init.sql` |
| Scripts de migración PG→D1 y registro de webhook | `worker/scripts/{migrate-postgres-to-d1.mjs, register-telegram-webhook.mjs}` |
| Tests del Worker (Vitest + Miniflare + D1 real) | `worker/test/` |
| Workflows | `.github/workflows/{ci.yml (main), staging.yml (develop)}` |

## Convenciones de la API

- Todos los endpoints bajo `/api/` (ej: `/api/health`, `/api/weather/ingest`). Swagger en `/api/docs`, ReDoc en `/api/redoc`.
- `POST /api/weather/ingest` requiere `Authorization: Bearer <API_SECRET_KEY>`.
- `POST /api/telegram/webhook` valida `X-Telegram-Bot-Api-Secret-Token` (`TELEGRAM_WEBHOOK_SECRET`) y restringe opcionalmente los chats autorizados vía `TELEGRAM_ALLOWED_CHAT_IDS`.
- `GET /api/weather/*` y `GET /api/telegram/info` son públicos (este último solo expone disponibilidad y enlace `t.me`, nunca secretos).
- Nginx aplica rate limiting: 30 r/m API pública, 15 r/m ingest, 60 r/m webhook de Telegram (`client_max_body_size 64k`).
- Todos los campos meteorológicos son opcionales (`Optional[float]`); los rangos físicos se validan en `WeatherIngest` (y `WeatherIngestSchema` en el Worker).
- Los tests Python corren **sin base de datos** (unit tests sobre schemas y modelos, mocks). No añadir tests que requieran Postgres al CI.
- Los tests del Worker (`worker/test/`) usan `@cloudflare/vitest-plugin` + Miniflare con D1 local efímero y las migraciones de `db/d1/migrations/`, sin requerir cuenta ni secretos de Cloudflare.
- Mientras coexistan ambos stacks (VPS y Cloudflare), cualquier cambio en endpoints, esquema, frontend o bot de Telegram debe mantener paridad entre `weather-api/` + `db/` y `worker/` + `db/d1/migrations/`.
