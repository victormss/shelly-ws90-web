/**
 * Async Telegram Bot API HTTP client with strict token redaction and error classification.
 * 1:1 parity with `weather-api/app/services/telegram/client.py`.
 */

const UNAVAILABLE_400_PHRASES = [
  "chat not found",
  "user is deactivated",
  "bot was blocked",
] as const;

const BOT_USERNAME_RE = /^[A-Za-z0-9_]{3,64}$/;

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface TelegramBotCommand {
  command: string;
  description: string;
}

/**
 * Validate that a Telegram bot username matches `^[A-Za-z0-9_]{3,64}$` without newlines.
 */
export function validateBotUsername(username: unknown): string | null {
  if (
    typeof username !== "string" ||
    username.includes("\n") ||
    username.includes("\r") ||
    !BOT_USERNAME_RE.test(username)
  ) {
    return null;
  }
  return username;
}

/**
 * Extract and validate a bot username from a Telegram `getMe` API response object.
 */
export function extractBotUsername(response: unknown): string | null {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return null;
  }
  const result = (response as Record<string, unknown>).result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return null;
  }
  return validateBotUsername((result as Record<string, unknown>).username);
}

/**
 * Redact both raw and URL-encoded occurrences of a Telegram bot token from error text.
 */
export function sanitizeTelegramError(
  text: string,
  token?: string | null,
): string {
  if (!token) {
    return text;
  }
  const trimmed = token.trim();
  if (!trimmed) {
    return text;
  }

  let sanitized = text;
  if (token !== trimmed) {
    sanitized = sanitized.replaceAll(token, "[REDACTED]");
    const encodedRaw = encodeURIComponent(token);
    if (encodedRaw) {
      sanitized = sanitized.replaceAll(encodedRaw, "[REDACTED]");
    }
  }

  sanitized = sanitized.replaceAll(trimmed, "[REDACTED]");
  const encodedTrimmed = encodeURIComponent(trimmed);
  if (encodedTrimmed) {
    sanitized = sanitized.replaceAll(encodedTrimmed, "[REDACTED]");
  }
  return sanitized;
}

/**
 * Sanitized Telegram Bot API error that never exposes the bot token.
 */
export class TelegramAPIError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramAPIError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Raised when a Telegram chat is blocked, deactivated, or no longer reachable.
 */
export class TelegramChatUnavailableError extends TelegramAPIError {
  constructor(message: string) {
    super(message);
    this.name = "TelegramChatUnavailableError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function raiseForTelegramError(
  method: string,
  statusCode: number,
  data: Record<string, unknown>,
  reasonPhrase: string,
  token: string,
): never {
  const rawDescription =
    (typeof data.description === "string" && data.description.length > 0
      ? data.description
      : data.description !== undefined && data.description !== null
        ? String(data.description)
        : "") ||
    reasonPhrase ||
    "Unknown Telegram API error";

  const description = sanitizeTelegramError(rawDescription, token);
  const descLower = description.toLowerCase();

  const isUnavailable =
    statusCode === 403 ||
    (statusCode === 400 &&
      UNAVAILABLE_400_PHRASES.some((phrase) => descLower.includes(phrase)));

  if (isUnavailable) {
    throw new TelegramChatUnavailableError(
      `Telegram chat unavailable on ${method} (${statusCode}): ${description}`,
    );
  }

  throw new TelegramAPIError(
    `Telegram API error on ${method} (${statusCode}): ${description}`,
  );
}

/**
 * Minimal async `fetch`-based client for the Telegram Bot HTTP API.
 */
export class TelegramClient {
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #fetchFn: typeof fetch;

  constructor(token: string, fetchFn?: typeof fetch) {
    this.#token = token.trim();
    this.#baseUrl = `https://api.telegram.org/bot${this.#token}`;
    this.#fetchFn = fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  toString(): string {
    return "<TelegramClient>";
  }

  get [Symbol.toStringTag](): string {
    return "TelegramClient";
  }

  async #post(
    method: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const url = `${this.#baseUrl}/${method}`;
    let response: Response;
    try {
      response = await this.#fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      const rawType =
        err instanceof Error
          ? err.name && err.name !== "Error"
            ? err.name
            : err.constructor?.name || "Error"
          : "NetworkError";
      const safeType = sanitizeTelegramError(rawType, this.#token);
      throw new TelegramAPIError(
        `Telegram network error on ${method}: ${safeType}`,
      );
    }

    let parsed: unknown = {};
    try {
      parsed = await response.json();
    } catch {
      parsed = {};
    }

    const data: Record<string, unknown> =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};

    if (response.status !== 200 || data.ok !== true) {
      raiseForTelegramError(
        method,
        response.status,
        data,
        response.statusText || "",
        this.#token,
      );
    }

    return data;
  }

  /**
   * Send a message to a Telegram chat.
   */
  async sendMessage(
    chatId: number,
    text: string,
    replyMarkup?: InlineKeyboardMarkup | null,
    parseMode: string = "HTML",
  ): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text,
      parse_mode: parseMode,
    };
    if (replyMarkup !== undefined && replyMarkup !== null) {
      payload.reply_markup = replyMarkup;
    }
    return this.#post("sendMessage", payload);
  }

  /**
   * Edit an existing Telegram message's text and inline keyboard.
   */
  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    replyMarkup?: InlineKeyboardMarkup | null,
    parseMode: string = "HTML",
  ): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: parseMode,
    };
    if (replyMarkup !== undefined && replyMarkup !== null) {
      payload.reply_markup = replyMarkup;
    }
    return this.#post("editMessageText", payload);
  }

  /**
   * Acknowledge an inline keyboard callback query.
   */
  async answerCallbackQuery(
    callbackQueryId: string,
    text?: string | null,
    showAlert: boolean = false,
  ): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {
      callback_query_id: callbackQueryId,
      show_alert: showAlert,
    };
    if (text !== undefined && text !== null) {
      payload.text = text;
    }
    return this.#post("answerCallbackQuery", payload);
  }

  /**
   * Configure the Telegram Bot webhook URL and secret token.
   */
  async setWebhook(
    url: string,
    secretToken: string,
  ): Promise<Record<string, unknown>> {
    return this.#post("setWebhook", {
      url,
      secret_token: secretToken,
    });
  }

  /**
   * Register the bot's slash command list in Telegram.
   */
  async setMyCommands(
    commands: ReadonlyArray<TelegramBotCommand>,
  ): Promise<Record<string, unknown>> {
    return this.#post("setMyCommands", { commands });
  }

  /**
   * Return basic information about the bot from Telegram's `getMe` endpoint.
   */
  async getMe(): Promise<Record<string, unknown>> {
    return this.#post("getMe", {});
  }
}
