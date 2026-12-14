/**
 * OpenAPI-annotated Zod validation and response schemas (1:1 parity with `weather-api/app/schemas.py`).
 */

import { z } from "@hono/zod-openapi";
import { COMPARE_HISTORY_RANGES, PERIOD_TYPES } from "./types";

/**
 * Helper building an optional/nullable finite float field with physical bounds.
 * Rejects `NaN`, `Infinity`, `-Infinity`, booleans, strings, and out-of-range values.
 */
function optionalBoundedNumber(options: {
  description: string;
  min?: number;
  max?: number;
  example?: number;
}) {
  let base = z
    .number()
    .refine((val) => Number.isFinite(val), {
      message: "Value must be a finite number",
    });

  if (options.min !== undefined) {
    base = base.min(options.min);
  }
  if (options.max !== undefined) {
    base = base.max(options.max);
  }

  return base
    .nullable()
    .optional()
    .default(null)
    .openapi({
      description: options.description,
      ...(options.example !== undefined ? { example: options.example } : {}),
    });
}

// ─── Ingest (request from Home Assistant) ───

export const WeatherIngestSchema = z
  .object({
    temperature: optionalBoundedNumber({
      description: "Temperature in °C",
      min: -60,
      max: 60,
      example: 22.5,
    }),
    humidity: optionalBoundedNumber({
      description: "Relative humidity in %",
      min: 0,
      max: 100,
      example: 65.0,
    }),
    pressure: optionalBoundedNumber({
      description: "Atmospheric pressure in hPa",
      min: 800,
      max: 1100,
      example: 1013.25,
    }),
    wind_speed: optionalBoundedNumber({
      description: "Wind speed in km/h",
      min: 0,
      max: 500,
      example: 12.3,
    }),
    wind_direction: optionalBoundedNumber({
      description: "Wind direction in degrees",
      min: 0,
      max: 360,
      example: 180.0,
    }),
    wind_gust: optionalBoundedNumber({
      description: "Wind gust in km/h",
      min: 0,
      max: 500,
      example: 25.1,
    }),
    rain: optionalBoundedNumber({
      description: "Rain accumulation in mm",
      min: 0,
      example: 0.0,
    }),
    uv_index: optionalBoundedNumber({
      description: "UV index",
      min: 0,
      max: 20,
      example: 3.0,
    }),
    illuminance: optionalBoundedNumber({
      description: "Light level in lux",
      min: 0,
      example: 45000.0,
    }),
  })
  .openapi("WeatherIngest", {
    description: "Schema for weather data ingestion from Home Assistant.",
    example: {
      temperature: 22.5,
      humidity: 65.0,
      pressure: 1013.25,
      wind_speed: 12.3,
      wind_direction: 180.0,
      wind_gust: 25.1,
      rain: 0.0,
      uv_index: 3.0,
      illuminance: 45000.0,
    },
  });

// ─── Response schemas ───

const nullableMetricField = z.number().nullable().default(null);

export const WeatherResponseSchema = z
  .object({
    time: z.string().openapi({
      format: "date-time",
      example: "2026-12-10T12:00:00.000Z",
    }),
    temperature: nullableMetricField,
    humidity: nullableMetricField,
    pressure: nullableMetricField,
    wind_speed: nullableMetricField,
    wind_direction: nullableMetricField,
    wind_gust: nullableMetricField,
    rain: nullableMetricField,
    uv_index: nullableMetricField,
    illuminance: nullableMetricField,
  })
  .openapi("WeatherResponse", {
    description: "Single weather data point response.",
  });

export const WeatherStatsResponseSchema = z
  .object({
    bucket: z.string().openapi({
      format: "date-time",
      example: "2026-12-10T00:00:00.000Z",
    }),
    avg_temp: nullableMetricField,
    min_temp: nullableMetricField,
    max_temp: nullableMetricField,
    avg_humidity: nullableMetricField,
    min_humidity: nullableMetricField,
    max_humidity: nullableMetricField,
    avg_pressure: nullableMetricField,
    avg_wind_speed: nullableMetricField,
    max_wind_speed: nullableMetricField,
    max_wind_gust: nullableMetricField,
    total_rain: nullableMetricField,
    max_uv_index: nullableMetricField,
    avg_illuminance: nullableMetricField,
    sample_count: z.number().int().default(0),
  })
  .openapi("WeatherStatsResponse", {
    description: "Aggregated weather statistics response.",
  });

export const IngestResponseSchema = z
  .object({
    status: z.string().default("ok"),
    message: z.string().default("Data ingested successfully"),
    timestamp: z.string().openapi({
      format: "date-time",
      example: "2026-12-10T12:00:00.000Z",
    }),
  })
  .openapi("IngestResponse", {
    description: "Response after successful data ingestion.",
  });

export const HealthResponseSchema = z
  .object({
    status: z.string().default("healthy"),
    version: z.string(),
    database: z.string().default("connected"),
  })
  .openapi("HealthResponse", {
    description: "Health check response.",
  });

export const RecordEntrySchema = z
  .object({
    value: z.number(),
    recorded_at: z.string().openapi({
      format: "date-time",
      example: "2026-12-10T12:00:00.000Z",
    }),
  })
  .openapi("RecordEntry", {
    description: "Single historical record value with its exact recording timestamp.",
  });

export const WeatherPeriodRecordsResponseSchema = z
  .object({
    period_type: z.enum(PERIOD_TYPES),
    period_key: z.string(),
    records: z.record(z.string(), RecordEntrySchema).default({}),
    available_keys: z.array(z.string()).default([]),
  })
  .openapi("WeatherPeriodRecordsResponse", {
    description: "Historical records for a specific period scope and key.",
  });

export const WeatherRecordsSummaryResponseSchema = z
  .object({
    timezone: z.string(),
    daily: WeatherPeriodRecordsResponseSchema,
    weekly: WeatherPeriodRecordsResponseSchema,
    monthly: WeatherPeriodRecordsResponseSchema,
    yearly: WeatherPeriodRecordsResponseSchema,
    all_time: WeatherPeriodRecordsResponseSchema,
  })
  .openapi("WeatherRecordsSummaryResponse", {
    description: "Current historical records across all five time horizons.",
  });

export const TelegramInfoResponseSchema = z
  .object({
    enabled: z.boolean(),
    username: z.string().nullable().default(null),
    url: z.string().nullable().default(null),
  })
  .openapi("TelegramInfoResponse", {
    description: "Public Telegram bot availability and link metadata.",
  });

export const WeatherHistoryCompareResponseSchema = z
  .object({
    range: z.enum(COMPARE_HISTORY_RANGES),
    offset_hours: z.number().int(),
    current: z.array(WeatherResponseSchema),
    previous: z.array(WeatherResponseSchema),
  })
  .openapi("WeatherHistoryCompareResponse", {
    description:
      "Weather series paired with the matching previous period (24h earlier for intraday ranges, 7d for 7d, 30d for 30d).",
  });

// ─── Query & error schemas ───

export const HISTORY_RANGES = ["1h", "6h", "12h", "24h", "7d", "30d"] as const;
export type HistoryRange = (typeof HISTORY_RANGES)[number];

export const STATS_PERIODS = ["hourly", "daily"] as const;
export type StatsPeriod = (typeof STATS_PERIODS)[number];

export const HistoryQuerySchema = z.object({
  range: z
    .enum(HISTORY_RANGES)
    .optional()
    .default("24h")
    .openapi({
      param: {
        name: "range",
        in: "query",
      },
      description: "Time range to query",
      example: "24h",
    }),
});

export const HistoryCompareQuerySchema = z.object({
  range: z
    .enum(COMPARE_HISTORY_RANGES)
    .optional()
    .default("24h")
    .openapi({
      param: {
        name: "range",
        in: "query",
      },
      description: "Time range to compare against the previous period",
      example: "24h",
    }),
});

export const StatsQuerySchema = z.object({
  period: z
    .enum(STATS_PERIODS)
    .optional()
    .default("daily")
    .openapi({
      param: {
        name: "period",
        in: "query",
      },
      description: "Aggregation period",
      example: "daily",
    }),
  days: z
    .preprocess(
      (val) => {
        if (val === undefined || val === "") {
          return 7;
        }
        if (typeof val === "number") {
          return val;
        }
        if (typeof val === "string" && /^[+-]?[0-9]+$/.test(val.trim())) {
          return Number(val.trim());
        }
        return val;
      },
      z.number().int().min(1).max(365),
    )
    .default(7)
    .openapi({
      param: {
        name: "days",
        in: "query",
      },
      type: "integer",
      minimum: 1,
      maximum: 365,
      description: "Number of days to look back",
      example: 7,
    }),
});

export const RecordsQuerySchema = z.object({
  period: z
    .enum(PERIOD_TYPES)
    .optional()
    .default("daily")
    .openapi({
      param: {
        name: "period",
        in: "query",
      },
      description: "Aggregation period",
      example: "daily",
    }),
  key: z
    .string()
    .max(20)
    .optional()
    .openapi({
      param: {
        name: "key",
        in: "query",
      },
      description: "Specific period key (e.g. 2026-11-26, 2026-W48, 2026-11, 2026, all)",
    }),
});

export const ErrorDetailResponseSchema = z
  .object({
    detail: z.unknown(),
  })
  .openapi("ErrorDetailResponse");

export type WeatherIngest = z.infer<typeof WeatherIngestSchema>;
export type WeatherResponse = z.infer<typeof WeatherResponseSchema>;
export type WeatherStatsResponse = z.infer<typeof WeatherStatsResponseSchema>;
export type IngestResponse = z.infer<typeof IngestResponseSchema>;
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
export type RecordEntry = z.infer<typeof RecordEntrySchema>;
export type WeatherPeriodRecordsResponse = z.infer<
  typeof WeatherPeriodRecordsResponseSchema
>;
export type WeatherRecordsSummaryResponse = z.infer<
  typeof WeatherRecordsSummaryResponseSchema
>;
export type TelegramInfoResponse = z.infer<typeof TelegramInfoResponseSchema>;
export type WeatherHistoryCompareResponse = z.infer<
  typeof WeatherHistoryCompareResponseSchema
>;
