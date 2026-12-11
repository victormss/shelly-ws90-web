/**
 * Cloudflare Worker entrypoint wiring Hono OpenAPI routes, middlewares, static assets,
 * Telegram scheduled reports, and daily raw-reading retention maintenance.
 */

import { swaggerUI } from "@hono/swagger-ui";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { registerHealthRoutes } from "./routes/health";
import { registerIngestRoutes } from "./routes/ingest";
import { registerTelegramRoutes } from "./routes/telegram";
import { registerWeatherRoutes } from "./routes/weather";
import { evaluateAlertsForReading } from "./telegram/alerts";
import { sanitizeTelegramError, TelegramClient } from "./telegram/client";
import { processDueSchedules } from "./telegram/scheduler";
import type { Env, IngestAlertHook, RateLimiter } from "./types";
import {
  SECURITY_HEADERS,
  securityHeadersMiddleware,
} from "./utils/securityHeaders";

const MS_PER_DAY = 86_400_000;
const RETENTION_UTC_HOUR = 3;
const RETENTION_UTC_MINUTE = 5;

export interface WorkerAppOptions {
  onAlertHook?: IngestAlertHook;
  nowFn?: () => number;
  telegramClientFactory?: (token: string) => TelegramClient;
}

export interface ScheduledMaintenanceOptions {
  telegramClient?: TelegramClient;
}

export interface ScheduledMaintenanceResult {
  claimedSchedules: number;
  deletedRows: number;
}

function parseAllowedOrigins(raw?: string): string[] {
  const source = raw?.trim() ? raw : "*";
  const parsed = source
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return parsed.length > 0 ? parsed : ["*"];
}

function redactSecrets(message: string, env: Partial<Env>): string {
  let sanitized = sanitizeTelegramError(message, env.TELEGRAM_BOT_TOKEN);
  const secrets = [env.API_SECRET_KEY, env.TELEGRAM_WEBHOOK_SECRET];
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed) {
      sanitized = sanitized.split(trimmed).join("[REDACTED]");
    }
  }
  return sanitized;
}

const dynamicCorsMiddleware: MiddlewareHandler<{ Bindings: Env }> = (
  c,
  next,
) => {
  const origins = parseAllowedOrigins(c.env.ALLOWED_ORIGINS);
  const hasWildcard = origins.includes("*");
  const corsMiddleware = cors({
    origin: hasWildcard ? "*" : origins,
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["*"],
    credentials: !hasWildcard,
  });
  return corsMiddleware(c, next);
};

function selectRateLimiter(
  pathname: string,
  env: Env,
): RateLimiter | undefined {
  if (pathname === "/api/weather/ingest") {
    return env.INGEST_LIMITER;
  }
  if (pathname === "/api/telegram/webhook") {
    return env.TELEGRAM_LIMITER;
  }
  return env.API_LIMITER;
}

const rateLimitMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (
  c,
  next,
) => {
  if (c.req.method === "OPTIONS") {
    await next();
    return;
  }

  const pathname = new URL(c.req.url).pathname;
  const limiter = selectRateLimiter(pathname, c.env);
  if (limiter) {
    const key =
      c.req.header("CF-Connecting-IP") ||
      c.req.header("X-Forwarded-For")?.split(",")[0]?.trim() ||
      "anonymous";
    const outcome = await limiter.limit({ key });
    if (outcome.success === false) {
      return c.json({ detail: "Rate limit exceeded" }, 429);
    }
  }

  await next();
};

/**
 * Construct the fully wired `OpenAPIHono` application for HTTP requests and integration tests.
 */
export function createWorkerApp(
  options?: WorkerAppOptions,
): OpenAPIHono<{ Bindings: Env }> {
  const app = new OpenAPIHono<{ Bindings: Env }>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json({ detail: result.error.issues }, 422);
      }
    },
  });

  app.use("/api/*", securityHeadersMiddleware);
  app.use("/api/*", dynamicCorsMiddleware);
  app.use("/api/*", rateLimitMiddleware);

  registerHealthRoutes(app);
  registerIngestRoutes(app, {
    onAlertHook: options?.onAlertHook ?? evaluateAlertsForReading,
    nowFn: options?.nowFn,
  });
  registerWeatherRoutes(app, {
    nowFn: options?.nowFn,
  });
  registerTelegramRoutes(app, {
    clientFactory: options?.telegramClientFactory,
    nowFn: options?.nowFn,
  });

  app.doc31("/api/openapi.json", (c) => ({
    openapi: "3.1.0",
    info: {
      title: c.env.APP_NAME?.trim() || "Weather Station API",
      version: c.env.APP_VERSION?.trim() || "1.0.0",
      description:
        "API pública para datos meteorológicos de la estación Ecowitt WS90. Datos recogidos via Zigbee2MQTT → Home Assistant.",
    },
  }));

  app.get("/api/docs", swaggerUI({ url: "/api/openapi.json" }));

  app.onError((err, c) => {
    const pathname = new URL(c.req.url).pathname;
    const rawError =
      err instanceof Error ? `${err.name}: ${err.message}` : String(err);

    console.error(
      JSON.stringify({
        event: "unhandled_worker_error",
        method: c.req.method,
        path: pathname,
        error: redactSecrets(rawError, c.env),
      }),
    );

    if (pathname.startsWith("/api/")) {
      for (const [headerName, headerValue] of Object.entries(SECURITY_HEADERS)) {
        c.header(headerName, headerValue);
      }
    }

    return c.json({ detail: "Internal server error" }, 500);
  });

  app.notFound(async (c) => {
    const pathname = new URL(c.req.url).pathname;
    if (!pathname.startsWith("/api/") && c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.json({ detail: "Not Found" }, 404);
  });

  return app;
}

/**
 * Execute minute-level scheduled maintenance: dispatch due Telegram reports and run
 * daily `weather_data` retention pruning at `03:05 UTC` while preserving `weather_records`.
 */
export async function runScheduledMaintenance(
  env: Env,
  scheduledTimeMs: number,
  options?: ScheduledMaintenanceOptions,
): Promise<ScheduledMaintenanceResult> {
  const claimedSchedules = await processDueSchedules(
    env,
    scheduledTimeMs,
    options?.telegramClient,
  );

  let deletedRows = 0;
  const retentionDays = Number(env.RETENTION_DAYS ?? "365");
  if (Number.isFinite(retentionDays) && retentionDays > 0) {
    const utcDate = new Date(scheduledTimeMs);
    if (
      utcDate.getUTCHours() === RETENTION_UTC_HOUR &&
      utcDate.getUTCMinutes() === RETENTION_UTC_MINUTE
    ) {
      const cutoffMs = scheduledTimeMs - retentionDays * MS_PER_DAY;
      const deleteResult = await env.DB.prepare(
        "DELETE FROM weather_data WHERE ts < ?1",
      )
        .bind(cutoffMs)
        .run();
      deletedRows = Number(deleteResult.meta?.changes ?? 0);

      console.log(
        JSON.stringify({
          event: "daily_retention_cleanup",
          retention_days: retentionDays,
          cutoff_ms: cutoffMs,
          deleted_rows: deletedRows,
        }),
      );
    }
  }

  return { claimedSchedules, deletedRows };
}

const defaultApp = createWorkerApp();

export default {
  fetch(request, env, ctx) {
    return defaultApp.fetch(request, env, ctx);
  },
  scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduledMaintenance(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<Env>;
