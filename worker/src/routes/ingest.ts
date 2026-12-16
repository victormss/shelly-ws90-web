/**
 * Protected weather data ingestion route (`POST /api/weather/ingest`).
 * Mirrors `weather-api/app/routers/ingest.py` using a single atomic D1 batch.
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import {
  ErrorDetailResponseSchema,
  IngestResponseSchema,
  WeatherIngestSchema,
} from "../schemas";
import {
  buildDailyStatsUpsert,
  buildHourlyStatsUpsert,
} from "../services/aggregates";
import { buildRecordUpsertStatements } from "../services/records";
import {
  isTelegramEnabled,
  type Env,
  type IngestAlertHook,
} from "../types";
import { verifyBearerToken } from "../utils/auth";
import { purgeEdgeCachePaths } from "../utils/cache";
import { DEFAULT_TIMEZONE, toIsoTimestamp } from "../utils/time";

export interface IngestRouterOptions {
  onAlertHook?: IngestAlertHook;
  nowFn?: () => number;
}

const INSERT_WEATHER_DATA_SQL = `
  INSERT INTO weather_data (
    ts, temperature, humidity, pressure,
    wind_speed, wind_direction, wind_gust,
    rain, uv_index, illuminance
  ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
`;

function getSafeExecutionCtx(
  c: Context<{ Bindings: Env }>,
): ExecutionContext | undefined {
  try {
    return c.executionCtx as unknown as ExecutionContext;
  } catch {
    return undefined;
  }
}

const requireIngestBearerAuth: MiddlewareHandler<{ Bindings: Env }> = async (
  c,
  next,
) => {
  const authResult = await verifyBearerToken(
    c.req.header("Authorization"),
    c.env.API_SECRET_KEY,
  );
  if (!authResult.ok) {
    return c.json({ detail: authResult.detail }, 403);
  }
  await next();
};

const ingestRoute = createRoute({
  method: "post",
  path: "/api/weather/ingest",
  tags: ["ingest"],
  summary: "Ingest weather data from Home Assistant",
  description: "Protected endpoint. Requires Bearer token authentication.",
  middleware: [requireIngestBearerAuth],
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: WeatherIngestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Data ingested successfully.",
      content: {
        "application/json": {
          schema: IngestResponseSchema,
        },
      },
    },
    403: {
      description: "Authentication failed.",
      content: {
        "application/json": {
          schema: ErrorDetailResponseSchema,
        },
      },
    },
    422: {
      description: "Validation error.",
      content: {
        "application/json": {
          schema: ErrorDetailResponseSchema,
        },
      },
    },
  },
});

/**
 * Register the protected `POST /api/weather/ingest` route on an `OpenAPIHono` instance.
 */
export function registerIngestRoutes(
  app: OpenAPIHono<{ Bindings: Env }>,
  options?: IngestRouterOptions,
): void {
  const nowFn = options?.nowFn ?? (() => Date.now());

  app.openapi(
    ingestRoute,
    async (c) => {
      const data = c.req.valid("json");
      const nowMs = nowFn();
      const tzName = c.env.TZ?.trim() || DEFAULT_TIMEZONE;

      const insertWeatherDataStmt = c.env.DB.prepare(INSERT_WEATHER_DATA_SQL).bind(
        nowMs,
        data.temperature ?? null,
        data.humidity ?? null,
        data.pressure ?? null,
        data.wind_speed ?? null,
        data.wind_direction ?? null,
        data.wind_gust ?? null,
        data.rain ?? null,
        data.uv_index ?? null,
        data.illuminance ?? null,
      );

      const hourlyAggStmt = buildHourlyStatsUpsert(c.env.DB, nowMs, data);
      const dailyAggStmt = buildDailyStatsUpsert(c.env.DB, nowMs, data, tzName);
      const recordUpsertStmts = buildRecordUpsertStatements(
        c.env.DB,
        nowMs,
        data,
        tzName,
      );

      await c.env.DB.batch([
        insertWeatherDataStmt,
        hourlyAggStmt,
        dailyAggStmt,
        ...recordUpsertStmts,
      ]);

      await purgeEdgeCachePaths(new URL(c.req.url).origin, [
        "/api/weather/current",
        "/api/weather/records?period=daily",
        "/api/weather/history?range=24h",
        "/api/weather/history/compare?range=24h",
      ]);

      if (isTelegramEnabled(c.env) && options?.onAlertHook) {
        const alertPromise = options
          .onAlertHook(c.env, data, nowMs)
          .catch((err) => {
            console.error(
              JSON.stringify({
                event: "ingest_alert_hook_error",
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          });

        const execCtx = getSafeExecutionCtx(c);
        if (execCtx && typeof execCtx.waitUntil === "function") {
          execCtx.waitUntil(alertPromise);
        } else {
          await alertPromise;
        }
      }

      return c.json(
        {
          status: "ok",
          message: "Data ingested successfully",
          timestamp: toIsoTimestamp(nowMs),
        },
        200,
      );
    },
    (result, c) => {
      if (!result.success) {
        return c.json({ detail: result.error.issues }, 422);
      }
    },
  );
}

/**
 * Create a standalone `OpenAPIHono` router containing the weather ingest endpoint.
 */
export function createIngestRouter(
  options?: IngestRouterOptions,
): OpenAPIHono<{ Bindings: Env }> {
  const app = new OpenAPIHono<{ Bindings: Env }>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json({ detail: result.error.issues }, 422);
      }
    },
  });
  registerIngestRoutes(app, options);
  return app;
}
