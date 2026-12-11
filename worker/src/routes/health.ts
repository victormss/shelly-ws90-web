/**
 * System health check route (`GET /api/health`).
 * Mirrors `health_check` in `weather-api/app/main.py`.
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HealthResponseSchema } from "../schemas";
import type { Env } from "../types";

const healthRoute = createRoute({
  method: "get",
  path: "/api/health",
  tags: ["system"],
  summary: "Health check",
  description: "Check API and D1 database connectivity.",
  responses: {
    200: {
      description: "Health check response.",
      content: {
        "application/json": {
          schema: HealthResponseSchema,
        },
      },
    },
  },
});

/**
 * Register the `/api/health` endpoint on an existing `OpenAPIHono` app instance.
 */
export function registerHealthRoutes(app: OpenAPIHono<{ Bindings: Env }>): void {
  app.openapi(healthRoute, async (c) => {
    let dbStatus: "connected" | "disconnected" = "connected";
    try {
      await c.env.DB.prepare("SELECT 1").first();
    } catch (err) {
      dbStatus = "disconnected";
      console.error(
        JSON.stringify({
          event: "health_check_db_error",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }

    const version = c.env.APP_VERSION?.trim() || "1.0.0";
    return c.json(
      {
        status: dbStatus === "connected" ? "healthy" : "degraded",
        version,
        database: dbStatus,
      },
      200,
    );
  });
}

/**
 * Create a standalone `OpenAPIHono` router containing the health check endpoint.
 */
export function createHealthRouter(): OpenAPIHono<{ Bindings: Env }> {
  const app = new OpenAPIHono<{ Bindings: Env }>();
  registerHealthRoutes(app);
  return app;
}
