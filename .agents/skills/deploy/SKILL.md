---
name: deploy
description: >-
  Usar cuando el usuario pida desplegar, actualizar o hacer rollback en
  staging (MeteoTest, meteotest.victorsantos.com.es) o producción
  (MeteoProd, meteo.victorsantos.com.es); copiar frontend/nginx/init.sql a
  los servidores; preparar un servidor nuevo; renovar SSL; o diagnosticar
  errores (502, contenedores caídos, falta de memoria) en esos servidores.
---

# Deploy

Los servidores **no tienen el repo**. Todo vive en `/opt/weather-station` (staging) o `/home/ubuntu` (producción).
GitHub Actions publica la imagen de la API en GHCR. El servidor hace `pull` + `up` (en producción además corre `watchtower`).

| | Staging | Producción |
|---|---|---|
| SSH | `MeteoTest` | `MeteoProd` |
| Directorio | `/opt/weather-station` | `/home/ubuntu` |
| Compose | `docker-compose.staging.yml` | `docker-compose.yml` |
| Contenedores | `weather-api-staging`, `timescaledb-staging`, `weather-nginx-staging`, `weather-certbot-staging` | `weather-api`, `timescaledb`, `weather-nginx`, `weather-certbot`, `watchtower`, `cloudflare-meteo` |
| Servicio nginx (compose) | `nginx-staging` | `nginx` |
| Tag imagen | `:staging` / `:staging-<sha7>` | `:latest` / `:sha-<sha7>` |
| Health | `https://meteotest.victorsantos.com.es/api/health` | `https://meteo.victorsantos.com.es/api/health` |

## Reglas

1. **Producción requiere confirmación explícita del usuario** antes de cualquier comando que modifique el servidor. Pide confirmación mostrando el tag/commit que se va a desplegar.
2. Desplegar en producción solo lo que ya se ha probado en staging.
3. Ejecuta siempre comandos SSH **no interactivos**: `ssh MeteoTest "cd /opt/weather-station && ..."`. No abras sesiones interactivas ni uses `nano`/`vim`.
4. El shell local es PowerShell: no uses `<` para redirigir. Usa `Get-Content archivo -Raw | ssh ...`.

## Procedimiento

### 1. Comprobaciones previas

- Confirma que el commit está en la rama correcta (`develop` → staging, `main` → prod):
  `git fetch origin; git log origin/develop --oneline -n 5`
- Confirma que el workflow ha terminado bien. `gh` no está instalado: pide al usuario que lo verifique en
  `https://github.com/victormss/shelly-ws90-web/actions`, o comprueba que existe el tag `staging-<sha7>`/`sha-<sha7>` en GHCR.
- Revisa qué ha cambiado desde el último deploy. Si hay cambios en `frontend/`, `nginx/` o `db/`, **no basta con el pull** (paso 3).

### 2. Desplegar la API

Usa el script:

```powershell
# Staging
.\.agents\skills\deploy\scripts\deploy.ps1 -Env staging

# Producción (solo tras confirmación del usuario)
.\.agents\skills\deploy\scripts\deploy.ps1 -Env prod -ConfirmProd
```

El script hace `pull` + `up -d --remove-orphans` + `ps` por SSH y luego verifica `/api/health` desde local.

### 3. Copiar archivos que no van en la imagen (si han cambiado)

```powershell
# Frontend (no requiere reinicio: nginx lo sirve desde el volumen)
.\.agents\skills\deploy\scripts\deploy.ps1 -Env staging -SyncFrontend -SkipApi

# Nginx: copiar conf + snippets y recargar
scp nginx/conf.d/staging.conf MeteoTest:/opt/weather-station/nginx/conf.d/staging.conf
scp -r nginx/snippets MeteoTest:/opt/weather-station/nginx/
ssh MeteoTest "cd /opt/weather-station && docker compose -f docker-compose.staging.yml exec nginx-staging nginx -t && docker compose -f docker-compose.staging.yml exec nginx-staging nginx -s reload"
```

En producción, nginx monta `MeteoProd:/home/ubuntu/nginx/conf.d/` (generado desde `default.ssl.conf.template`) y `MeteoProd:/home/ubuntu/nginx/snippets/`. Revisa el contenido en el servidor antes de sobrescribirlo. Tampoco sobrescribas `/home/ubuntu/docker-compose.yml` en `MeteoProd` directamente con el del repo sin conservar sus servicios adicionales (`watchtower`, `cloudflare-meteo`).

Cambios en `db/init.sql`: **no** basta con copiarlo, porque solo se ejecuta con el volumen vacío. Aplica la migración correspondiente en `db/migrations/` (por ejemplo `20261202_add_telegram_bot.sql` o las descritas en la skill `add-sensor-field`). En `MeteoProd`, como `watchtower` puede actualizar `:latest` automáticamente tras un merge a `main`, aplica las migraciones compatibles hacia atrás **antes** del merge a `main` (o pausa `watchtower` temporalmente).

### Bot de Telegram (variables `.env` opcionales)

El bot corre dentro de `weather-api` sin contenedores extra y se activa si `TELEGRAM_BOT_TOKEN` está definido en el `.env` del servidor (si queda vacío, el bot permanece desactivado):

- `TELEGRAM_BOT_TOKEN`: token del bot (BotFather).
- `TELEGRAM_WEBHOOK_SECRET`: secreto aleatorio para validar la cabecera `X-Telegram-Bot-Api-Secret-Token` en `POST /api/telegram/webhook`.
- `TELEGRAM_WEBHOOK_URL`: URL pública del webhook (ej. `https://meteotest.victorsantos.com.es/api/telegram/webhook` en staging o `https://meteo.victorsantos.com.es/api/telegram/webhook` en prod).
- `TELEGRAM_ALLOWED_CHAT_IDS`: lista opcional de `chat_id` separados por coma (vacío = cualquier chat puede interactuar).

Al arrancar, `weather-api` registra automáticamente los comandos (`setMyCommands`) y, si `TELEGRAM_WEBHOOK_URL` y `TELEGRAM_WEBHOOK_SECRET` están informados, registra el webhook (`setWebhook`).

### 4. Verificación (obligatoria)

- El script ya comprueba `/api/health`. Además:
  `Invoke-RestMethod https://<dominio>/api/weather/current` debe devolver datos recientes (menos de 10 min si Home Assistant está enviando).
- Si el bot de Telegram está habilitado, verifica el registro del webhook sin exponer el token:
  1. Revisa los logs de arranque buscando que no aparezca `Telegram startup registration skipped`:
     `ssh MeteoTest "cd /opt/weather-station && docker compose -f docker-compose.staging.yml logs --tail 50 weather-api"` (en prod: `ssh MeteoProd "cd /home/ubuntu && docker compose logs --tail 50 weather-api"`).
  2. Consulta `getWebhookInfo` leyendo el token desde la variable de entorno dentro del contenedor (nunca lo pases por CLI ni lo imprimas):
     `ssh MeteoTest 'docker exec weather-api-staging python -c "import os, httpx; t=os.environ.get(\"TELEGRAM_BOT_TOKEN\",\"\").strip(); print(httpx.get(f\"https://api.telegram.org/bot{t}/getWebhookInfo\").json()) if t else print(\"Telegram desactivado\")"'`
     (en prod usa el contenedor `weather-api` sobre `MeteoProd`; comprueba que `url` coincide con `TELEGRAM_WEBHOOK_URL` y `last_error_message` no aparece).
- Si algo falla: [references/troubleshooting.md](references/troubleshooting.md).

## Rollback

Cada build publica un tag inmutable con el SHA corto del commit. Para volver a uno anterior sin editar el compose:

```powershell
git log origin/develop --oneline -n 10   # elegir <sha7> bueno (origin/main para prod)
.\.agents\skills\deploy\scripts\deploy.ps1 -Env staging -Tag staging-<sha7>
.\.agents\skills\deploy\scripts\deploy.ps1 -Env prod -Tag sha-<sha7> -ConfirmProd
```

El script hace `pull` del tag, lo re-etiqueta como `:staging`/`:latest` localmente y hace `up -d` sin volver a hacer pull.
El siguiente deploy normal volverá a la última imagen. En producción, ten en cuenta que `watchtower` volverá a descargar `:latest` en su siguiente comprobación si no lo paras temporalmente (`docker compose stop watchtower`); para un rollback permanente usa `git revert` + PR a `main` y espera al CI.

## Referencias (leer solo si hace falta)

- [references/server-setup.md](references/server-setup.md): preparar un servidor nuevo y el primer certificado SSL.
- [references/troubleshooting.md](references/troubleshooting.md): diagnóstico por síntoma, SSL, memoria y GHCR login.
- [worker/README.md](../../../worker/README.md): runbook completo de despliegue, migración histórica PG→D1, cutover por Custom Domains y rollback DNS en Cloudflare Workers + D1.

## Despliegue en Cloudflare Workers + D1 (stack coexistente)

Mientras el stack Edge (`worker/` + `db/d1/migrations/`) conviva con los VPS:

- **CI/CD automático**: los workflows `.github/workflows/staging.yml` (`develop`) y `.github/workflows/ci.yml` (`main`) ejecutan siempre `worker-test` (sin secretos). Los jobs `deploy-cloudflare-staging` y `deploy-cloudflare-prod` solo se ejecutan cuando la variable de repositorio `CLOUDFLARE_ENABLED` vale `'true'`.
- **Producción requiere confirmación explícita del usuario** también antes de ejecutar `wrangler d1 migrations apply DB --remote`, `wrangler deploy` (sin `--env staging` ni `--dry-run`) o cambios DNS/Custom Domains en producción.
- **Comandos manuales desde `worker/`**:
  - Staging: `npx wrangler d1 migrations apply DB --env staging --remote` y `npx wrangler deploy --env staging`.
  - Producción (tras confirmación): `npx wrangler d1 migrations apply DB --remote` y `npx wrangler deploy`.
  - Registrar webhook de Telegram: `node scripts/register-telegram-webhook.mjs` (con `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_URL` y `TELEGRAM_WEBHOOK_SECRET` en variables de entorno).
- Consulta [worker/README.md](../../../worker/README.md) para el procedimiento completo de cutover (`TELEGRAM_DRY_RUN`, migración por lotes con `migrate-postgres-to-d1.mjs` y rollback DNS instantáneo).
