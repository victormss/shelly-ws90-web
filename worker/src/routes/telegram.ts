/**
 * Telegram Bot API HTTP routes (`/api/telegram/info` and `/api/telegram/webhook`).
 * 1:1 parity with `weather-api/app/routers/telegram.py`.
 */

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  ErrorDetailResponseSchema,
  TelegramInfoResponseSchema,
} from "../schemas";
import {
  extractBotUsername,
  sanitizeTelegramError,
  TelegramClient,
  validateBotUsername,
} from "../telegram/client";
import { handleTelegramUpdate } from "../telegram/handlers";
import { isTelegramEnabled, type Env } from "../types";
import { verifyTelegramSecret } from "../utils/auth";
import { withEdgeCache } from "../utils/cache";

export const MAX_WEBHOOK_BODY_BYTES = 65_536;
export const TELEGRAM_INFO_CACHE_TTL_SECONDS = 300;

export interface TelegramRouterOptions {
  clientFactory?: (token: string) => TelegramClient;
  nowFn?: () => number;
}

const WebhookOkResponseSchema = z
  .object({
    ok: z.boolean(),
  })
  .openapi("TelegramWebhookOkResponse");

const telegramInfoRoute = createRoute({
  method: "get",
  path: "/api/telegram/info",
  tags: ["telegram"],
  summary: "Get public Telegram bot info",
  description:
    "Returns whether the Telegram bot is enabled and its public t.me link.",
  responses: {
    200: {
      description: "Public Telegram bot availability and link metadata.",
      content: {
        "application/json": {
          schema: TelegramInfoResponseSchema,
        },
      },
    },
  },
});

const telegramWebhookRoute = createRoute({
  method: "post",
  path: "/api/telegram/webhook",
  tags: ["telegram"],
  summary: "Receive Telegram Bot webhook updates",
  description: "Protected by X-Telegram-Bot-Api-Secret-Token header.",
  responses: {
    200: {
      description: "Webhook update accepted.",
      content: {
        "application/json": {
          schema: WebhookOkResponseSchema,
        },
      },
    },
    400: {
      description: "Invalid JSON payload or non-object JSON body.",
      content: {
        "application/json": {
          schema: ErrorDetailResponseSchema,
        },
      },
    },
    403: {
      description: "Invalid Telegram webhook secret.",
      content: {
        "application/json": {
          schema: ErrorDetailResponseSchema,
        },
      },
    },
    404: {
      description: "Telegram bot integration is disabled.",
      content: {
        "application/json": {
          schema: ErrorDetailResponseSchema,
        },
      },
    },
    413: {
      description: "Webhook payload exceeds 64 KB limit.",
      content: {
        "application/json": {
          schema: ErrorDetailResponseSchema,
        },
      },
    },
    503: {
      description: "Telegram webhook secret is not configured.",
      content: {
        "application/json": {
          schema: ErrorDetailResponseSchema,
        },
      },
    },
  },
});

function getSafeExecutionCtx(c: {
  executionCtx: { waitUntil(promise: Promise<unknown>): void };
}): ExecutionContext | undefined {
  try {
    return c.executionCtx as unknown as ExecutionContext;
  } catch {
    return undefined;
  }
}

async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const body = request.body;
  if (!body) {
    return { ok: true, text: "" };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false };
      }
      chunks.push(value);
    }
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, text: new TextDecoder().decode(combined) };
}

function makeClient(
  token: string,
  options?: TelegramRouterOptions,
): TelegramClient {
  const trimmed = token.trim();
  return options?.clientFactory
    ? options.clientFactory(trimmed)
    : new TelegramClient(trimmed);
}

/**
 * Register Telegram info and webhook routes on an `OpenAPIHono` app instance.
 */
export function registerTelegramRoutes(
  app: OpenAPIHono<{ Bindings: Env }>,
  options?: TelegramRouterOptions,
): void {
  app.openapi(telegramInfoRoute, async (c) => {
    if (!isTelegramEnabled(c.env)) {
      return c.json({ enabled: false, username: null, url: null }, 200);
    }

    const configuredUsername = validateBotUsername(c.env.TELEGRAM_BOT_USERNAME);
    if (configuredUsername !== null) {
      return c.json(
        {
          enabled: true,
          username: configuredUsername,
          url: `https://t.me/${configuredUsername}`,
        },
        200,
      );
    }

    const execCtx = getSafeExecutionCtx(c);
    const cachedResponse = await withEdgeCache(
      c.req.raw,
      execCtx,
      TELEGRAM_INFO_CACHE_TTL_SECONDS,
      async () => {
        const token = c.env.TELEGRAM_BOT_TOKEN ?? "";
        const client = makeClient(token, options);
        try {
          const resp = await client.getMe();
          const username = extractBotUsername(resp);
          if (username === null) {
            return new Response(null, { status: 503 });
          }
          return Response.json(
            {
              enabled: true,
              username,
              url: `https://t.me/${username}`,
            },
            { status: 200 },
          );
        } catch (err) {
          const rawErr =
            err instanceof Error ? `${err.name}: ${err.message}` : String(err);
          console.warn(
            JSON.stringify({
              event: "telegram_get_me_failed",
              error: sanitizeTelegramError(rawErr, token),
            }),
          );
          return new Response(null, { status: 503 });
        }
      },
    );

    if (cachedResponse.status !== 200) {
      return c.json({ enabled: true, username: null, url: null }, 200);
    }

    return cachedResponse as unknown as ReturnType<
      typeof c.json<{ enabled: boolean; username: string | null; url: string | null }, 200>
    >;
  });

  app.openapi(telegramWebhookRoute, async (c) => {
    const contentLengthHeader = c.req.header("content-length");
    if (contentLengthHeader !== undefined) {
      const parsedLength = Number(contentLengthHeader);
      if (Number.isFinite(parsedLength) && parsedLength > MAX_WEBHOOK_BODY_BYTES) {
        return c.json({ detail: "Request body exceeds 64 KB limit" }, 413);
      }
    }

    const bodyResult = await readBodyWithLimit(
      c.req.raw,
      MAX_WEBHOOK_BODY_BYTES,
    );
    if (!bodyResult.ok) {
      return c.json({ detail: "Request body exceeds 64 KB limit" }, 413);
    }

    if (!isTelegramEnabled(c.env)) {
      return c.json({ detail: "Telegram bot integration is disabled" }, 404);
    }

    const configuredSecret = (c.env.TELEGRAM_WEBHOOK_SECRET ?? "").trim();
    if (!configuredSecret) {
      return c.json(
        { detail: "Telegram webhook secret is not configured" },
        503,
      );
    }

    const providedSecret = c.req.header("X-Telegram-Bot-Api-Secret-Token");
    const secretValid = await verifyTelegramSecret(
      providedSecret,
      configuredSecret,
    );
    if (!secretValid) {
      return c.json({ detail: "Invalid Telegram webhook secret" }, 403);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyResult.text);
    } catch {
      return c.json({ detail: "Invalid JSON payload" }, 400);
    }

    if (
      Array.isArray(payload) ||
      payload === null ||
      typeof payload !== "object"
    ) {
      return c.json({ detail: "Webhook payload must be a JSON object" }, 400);
    }

    const token = c.env.TELEGRAM_BOT_TOKEN ?? "";
    const client = makeClient(token, options);
    const updateWork = handleTelegramUpdate(
      c.env,
      payload as Record<string, unknown>,
      client,
      options?.nowFn?.(),
    );

    let dispatched = false;
    try {
      if (typeof c.executionCtx?.waitUntil === "function") {
        c.executionCtx.waitUntil(updateWork);
        dispatched = true;
      }
    } catch {
      dispatched = false;
    }
    if (!dispatched) {
      await updateWork;
    }

    return c.json({ ok: true }, 200);
  });
}

/**
 * Create a standalone `OpenAPIHono` router pre-wired with Telegram routes.
 */
export function createTelegramRouter(
  options?: TelegramRouterOptions,
): OpenAPIHono<{ Bindings: Env }> {
  const router = new OpenAPIHono<{ Bindings: Env }>();
  registerTelegramRoutes(router, options);
  return router;
}
