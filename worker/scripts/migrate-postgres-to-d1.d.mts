export const DEFAULT_TIMEZONE: string;
export const DEFAULT_MAX_WRITES_PER_BATCH: number;
export const MAX_ROWS_PER_INSERT: number;
export const MAX_VALUES_PER_STATEMENT: number;

export const WRITE_MULTIPLIERS: Readonly<{
  telegram_users: number;
  telegram_alerts: number;
  telegram_schedules: number;
  weather_data: number;
  hourly_weather_stats: number;
  daily_weather_stats: number;
  weather_records: number;
}>;

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

export interface PeriodKeys {
  daily: string;
  weekly: string;
  monthly: string;
  yearly: string;
  all_time: string;
}

export interface D1SqlBatch {
  fileName: string;
  sql: string;
  statementCount: number;
  rowCount: number;
  estimatedWrites: number;
}

export interface ConversionResult {
  batches: D1SqlBatch[];
  counts: {
    telegram_users: number;
    telegram_alerts: number;
    telegram_schedules: number;
    weather_data: number;
    hourly_weather_stats: number;
    daily_weather_stats: number;
    weather_records: number;
  };
  totalEstimatedWrites: number;
}

export function getLocalParts(epochMs: number, tzName?: string): LocalParts;
export function computeIsoWeek(year: number, month: number, day: number): { isoYear: number; isoWeek: number };
export function computePeriodKeys(epochMs: number, tzName?: string): PeriodKeys;
export function getLocalDayStartUtcMs(epochMs: number, tzName?: string): number;
export function getUtcHourBucketMs(epochMs: number): number;
export function parseCsv(csvText: string): Array<Record<string, string | null>>;
export function parsePostgresTimestampMs(raw: unknown, fieldName?: string): number;
export function parsePostgresBoolean(raw: unknown, defaultValue?: boolean | number): 0 | 1;
export function normalizeNotifyTime(raw: string): string;

export function convertPostgresExportToD1Batches(
  input?: {
    weatherData?: Array<Record<string, unknown>>;
    weatherRecords?: Array<Record<string, unknown>>;
    telegramUsers?: Array<Record<string, unknown>>;
    telegramAlerts?: Array<Record<string, unknown>>;
    telegramSchedules?: Array<Record<string, unknown>>;
  },
  options?: {
    tzName?: string;
    maxWritesPerBatch?: number;
    backfillRecords?: boolean;
  },
): ConversionResult;

export function migrateDirectory(options: {
  inputDir: string;
  outputDir: string;
  tzName?: string;
  maxWritesPerBatch?: number;
}): Promise<ConversionResult>;
