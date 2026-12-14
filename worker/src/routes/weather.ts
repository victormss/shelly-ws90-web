/**
 * Public weather query endpoints (`/api/weather/*`).
 * Mirrors `weather-api/app/routers/weather.py` with Cloudflare Edge Caching.
 */

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
  ErrorDetailResponseSchema,
  HistoryCompareQuerySchema,
  HistoryQuerySchema,
  RecordsQuerySchema,
  StatsQuerySchema,
  WeatherHistoryCompareResponseSchema,
  WeatherPeriodRecordsResponseSchema,
  WeatherRecordsSummaryResponseSchema,
  WeatherResponseSchema,
  WeatherStatsResponseSchema,
} from "../schemas";
import {
  fetchCurrentWeather,
  fetchPeriodRecords,
  fetchRecordsSummary,
  fetchWeatherHistory,
  fetchWeatherHistoryCompare,
  fetchWeatherStats,
} from "../services/weatherQueries";
import type { Env } from "../types";
import { withEdgeCache } from "../utils/cache";
import { DEFAULT_TIMEZONE } from "../utils/time";

export interface WeatherRouterOptions {
  nowFn?: () => number;
}

const CURRENT_CACHE_TTL_SECONDS = 60;
const HISTORICAL_CACHE_TTL_SECONDS = 300;

function getSafeExecutionCtx(
  c: Context<{ Bindings: Env }>,
): ExecutionContext | undefined {
  try {
    return c.executionCtx as unknown as ExecutionContext;
  } catch {
    return undefined;
  }
}

const currentWeatherRoute = createRoute({
  method: "get",
  path: "/api/weather/current",
  tags: ["weather"],
  summary: "Get current weather data",
  description: "Returns the most recent weather data point.",
  responses: {
    200: {
      description: "Latest weather reading or null when empty.",
      content: {
        "application/json": {
          schema: WeatherResponseSchema.nullable(),
        },
      },
    },
  },
});

const historyWeatherRoute = createRoute({
  method: "get",
  path: "/api/weather/history",
  tags: ["weather"],
  summary: "Get historical weather data",
  description: "Returns weather data points for the specified time range.",
  request: {
    query: HistoryQuerySchema,
  },
  responses: {
    200: {
      description: "Historical weather data series.",
      content: {
        "application/json": {
          schema: z.array(WeatherResponseSchema),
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

const historyCompareWeatherRoute = createRoute({
  method: "get",
  path: "/api/weather/history/compare",
  tags: ["weather"],
  summary: "Get historical weather data compared with the previous period",
  description:
    "Returns the weather series paired with the matching previous period (24h earlier for intraday ranges, 7d for 7d, 30d for 30d).",
  request: {
    query: HistoryCompareQuerySchema,
  },
  responses: {
    200: {
      description: "Current and previous-day historical weather data series.",
      content: {
        "application/json": {
          schema: WeatherHistoryCompareResponseSchema,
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

const statsWeatherRoute = createRoute({
  method: "get",
  path: "/api/weather/stats",
  tags: ["weather"],
  summary: "Get aggregated weather statistics",
  description: "Returns min/max/avg statistics grouped by time period.",
  request: {
    query: StatsQuerySchema,
  },
  responses: {
    200: {
      description: "Aggregated hourly or daily weather statistics.",
      content: {
        "application/json": {
          schema: z.array(WeatherStatsResponseSchema),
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

const recordsSummaryRoute = createRoute({
  method: "get",
  path: "/api/weather/records/summary",
  tags: ["weather"],
  summary: "Get current historical weather records summary",
  description:
    "Returns current daily, weekly, monthly, yearly, and all-time weather records.",
  responses: {
    200: {
      description: "Current historical weather records across all five time horizons.",
      content: {
        "application/json": {
          schema: WeatherRecordsSummaryResponseSchema,
        },
      },
    },
  },
});

const recordsPeriodRoute = createRoute({
  method: "get",
  path: "/api/weather/records",
  tags: ["weather"],
  summary: "Get historical weather records for a period",
  description:
    "Returns min/max/sum weather records with exact timestamps for a given period.",
  request: {
    query: RecordsQuerySchema,
  },
  responses: {
    200: {
      description: "Historical records and available period keys.",
      content: {
        "application/json": {
          schema: WeatherPeriodRecordsResponseSchema,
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
 * Register all public `/api/weather/*` endpoints on an `OpenAPIHono` app instance.
 */
export function registerWeatherRoutes(
  app: OpenAPIHono<{ Bindings: Env }>,
  options?: WeatherRouterOptions,
): void {
  const nowFn = options?.nowFn ?? (() => Date.now());

  app.openapi(currentWeatherRoute, async (c) => {
    const response = await withEdgeCache(
      c.req.raw,
      getSafeExecutionCtx(c),
      CURRENT_CACHE_TTL_SECONDS,
      async () => {
        const current = await fetchCurrentWeather(c.env.DB);
        return c.json(current, 200);
      },
    );
    return response as unknown as ReturnType<typeof c.json<never, 200>>;
  });

  app.openapi(
    historyWeatherRoute,
    async (c) => {
      const { range } = c.req.valid("query");
      const response = await withEdgeCache(
        c.req.raw,
        getSafeExecutionCtx(c),
        HISTORICAL_CACHE_TTL_SECONDS,
        async () => {
          const rows = await fetchWeatherHistory(c.env.DB, range, nowFn());
          return c.json(rows, 200);
        },
      );
      return response as unknown as ReturnType<typeof c.json<never, 200>>;
    },
    (result, c) => {
      if (!result.success) {
        return c.json({ detail: result.error.issues }, 422);
      }
    },
  );

  app.openapi(
    historyCompareWeatherRoute,
    async (c) => {
      const { range } = c.req.valid("query");
      const response = await withEdgeCache(
        c.req.raw,
        getSafeExecutionCtx(c),
        HISTORICAL_CACHE_TTL_SECONDS,
        async () => {
          const payload = await fetchWeatherHistoryCompare(
            c.env.DB,
            range,
            nowFn(),
          );
          return c.json(payload, 200);
        },
      );
      return response as unknown as ReturnType<typeof c.json<never, 200>>;
    },
    (result, c) => {
      if (!result.success) {
        return c.json({ detail: result.error.issues }, 422);
      }
    },
  );

  app.openapi(
    statsWeatherRoute,
    async (c) => {
      const { period, days } = c.req.valid("query");
      const response = await withEdgeCache(
        c.req.raw,
        getSafeExecutionCtx(c),
        HISTORICAL_CACHE_TTL_SECONDS,
        async () => {
          const stats = await fetchWeatherStats(c.env.DB, period, days, nowFn());
          return c.json(stats, 200);
        },
      );
      return response as unknown as ReturnType<typeof c.json<never, 200>>;
    },
    (result, c) => {
      if (!result.success) {
        return c.json({ detail: result.error.issues }, 422);
      }
    },
  );

  app.openapi(recordsSummaryRoute, async (c) => {
    const response = await withEdgeCache(
      c.req.raw,
      getSafeExecutionCtx(c),
      HISTORICAL_CACHE_TTL_SECONDS,
      async () => {
        const tzName = c.env.TZ?.trim() || DEFAULT_TIMEZONE;
        const summary = await fetchRecordsSummary(c.env.DB, tzName, nowFn());
        return c.json(summary, 200);
      },
    );
    return response as unknown as ReturnType<typeof c.json<never, 200>>;
  });

  app.openapi(
    recordsPeriodRoute,
    async (c) => {
      const { period, key } = c.req.valid("query");
      const response = await withEdgeCache(
        c.req.raw,
        getSafeExecutionCtx(c),
        HISTORICAL_CACHE_TTL_SECONDS,
        async () => {
          const tzName = c.env.TZ?.trim() || DEFAULT_TIMEZONE;
          const result = await fetchPeriodRecords(
            c.env.DB,
            period,
            tzName,
            key,
            nowFn(),
          );
          return c.json(result, 200);
        },
      );
      return response as unknown as ReturnType<typeof c.json<never, 200>>;
    },
    (result, c) => {
      if (!result.success) {
        return c.json({ detail: result.error.issues }, 422);
      }
    },
  );
}

/**
 * Create a standalone `OpenAPIHono` router containing all `/api/weather/*` endpoints.
 */
export function createWeatherRouter(
  options?: WeatherRouterOptions,
): OpenAPIHono<{ Bindings: Env }> {
  const app = new OpenAPIHono<{ Bindings: Env }>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json({ detail: result.error.issues }, 422);
      }
    },
  });
  registerWeatherRoutes(app, options);
  return app;
}
