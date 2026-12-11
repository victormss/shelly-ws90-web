/**
 * Telegram Bot command menu and webhook registration utility.
 *
 * Registers the 8 Spanish bot commands (`setMyCommands`) and optionally configures
 * the HTTPS webhook endpoint (`setWebhook`) with secret token verification.
 *
 * CLI usage:
 *   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_URL=https://.../api/telegram/webhook TELEGRAM_WEBHOOK_SECRET=... node scripts/register-telegram-webhook.mjs
 */

/**
 * Exact command definitions matching `weather-api/app/services/telegram/handlers.py`.
 * @type {ReadonlyArray<{ command: string; description: string }>}
 */
export const BOT_COMMANDS = Object.freeze([
  { command: "menu", description: "Abrir el menú principal" },
  { command: "tiempo", description: "Consultar el tiempo actual" },
  { command: "hoy", description: "Resumen meteorológico de hoy" },
  { command: "records", description: "Ver récords históricos" },
  { command: "alertas", description: "Gestionar alertas por umbral" },
  { command: "avisos", description: "Gestionar avisos diarios" },
  { command: "cancelar", description: "Cancelar la operación en curso" },
  { command: "ayuda", description: "Mostrar ayuda y comandos" },
]);

const TELEGRAM_API_BASE = "https://api.telegram.org";

/**
 * Replace any occurrence of the raw or URL-encoded bot token with `[REDACTED]`.
 *
 * @param {unknown} value
 * @param {string} token
 * @returns {string}
 */
export function redactTelegramToken(value, token) {
  let text = value instanceof Error ? value.message : String(value ?? "");
  if (!token) {
    return text;
  }

  const trimmed = token.trim();
  const candidates = new Set([token, trimmed, encodeURIComponent(token)]);
  if (trimmed) {
    candidates.add(encodeURIComponent(trimmed));
  }

  for (const candidate of candidates) {
    if (candidate) {
      text = text.split(candidate).join("[REDACTED]");
    }
  }
  return text;
}

async function callTelegramApi(endpoint, payload, token, fetchFn) {
  const url = `${TELEGRAM_API_BASE}/bot${token}/${endpoint}`;
  let response;

  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    const safeMessage = redactTelegramToken(err, token);
    throw new Error(`Telegram ${endpoint} network error: ${safeMessage}`);
  }

  let rawBody = "";
  try {
    rawBody = await response.text();
  } catch (err) {
    const safeMessage = redactTelegramToken(err, token);
    throw new Error(
      `Telegram ${endpoint} failed to read response body (HTTP ${response.status}): ${safeMessage}`,
    );
  }

  let parsed = null;
  if (rawBody) {
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok || !parsed || parsed.ok !== true) {
    const detail =
      parsed && typeof parsed.description === "string"
        ? parsed.description
        : rawBody || response.statusText || "Unknown error";
    const safeDetail = redactTelegramToken(detail, token);
    throw new Error(
      `Telegram ${endpoint} failed (HTTP ${response.status}): ${safeDetail}`,
    );
  }

  return parsed;
}

/**
 * Register Telegram bot commands and (when both URL and secret are non-empty) the webhook.
 *
 * @param {object} options
 * @param {string} options.token
 * @param {string} [options.webhookUrl]
 * @param {string} [options.webhookSecret]
 * @param {typeof globalThis.fetch} [options.fetchFn]
 * @returns {Promise<{ commandsCount: number; commandsUpdated: boolean; webhookUpdated: boolean; webhookUrl: string | null }>}
 */
export async function registerTelegramBot({
  token,
  webhookUrl = "",
  webhookSecret = "",
  fetchFn = globalThis.fetch,
}) {
  const trimmedToken = typeof token === "string" ? token.trim() : "";
  if (!trimmedToken) {
    throw new Error("TELEGRAM_BOT_TOKEN is required and must be non-empty");
  }
  if (typeof fetchFn !== "function") {
    throw new TypeError("fetchFn must be a function");
  }

  await callTelegramApi(
    "setMyCommands",
    {
      commands: BOT_COMMANDS.map((cmd) => ({ ...cmd })),
    },
    trimmedToken,
    fetchFn,
  );

  const trimmedUrl = typeof webhookUrl === "string" ? webhookUrl.trim() : "";
  const trimmedSecret = typeof webhookSecret === "string" ? webhookSecret.trim() : "";
  let webhookUpdated = false;

  if (trimmedUrl && trimmedSecret) {
    await callTelegramApi(
      "setWebhook",
      {
        url: trimmedUrl,
        secret_token: trimmedSecret,
        allowed_updates: ["message", "callback_query"],
      },
      trimmedToken,
      fetchFn,
    );
    webhookUpdated = true;
  }

  return {
    commandsCount: BOT_COMMANDS.length,
    commandsUpdated: true,
    webhookUpdated,
    webhookUrl: webhookUpdated ? trimmedUrl : null,
  };
}

const nodeProcess = globalThis.process;
if (
  typeof nodeProcess !== "undefined" &&
  nodeProcess?.versions?.node &&
  typeof nodeProcess.argv?.[1] === "string" &&
  nodeProcess.argv[1].replace(/\\/g, "/").endsWith("register-telegram-webhook.mjs")
) {
  const token = nodeProcess.env?.TELEGRAM_BOT_TOKEN ?? "";
  const webhookUrl = nodeProcess.env?.TELEGRAM_WEBHOOK_URL ?? "";
  const webhookSecret = nodeProcess.env?.TELEGRAM_WEBHOOK_SECRET ?? "";

  registerTelegramBot({ token, webhookUrl, webhookSecret })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(
        `Telegram registration failed: ${redactTelegramToken(err, token)}`,
      );
      nodeProcess.exitCode = 1;
    });
}
