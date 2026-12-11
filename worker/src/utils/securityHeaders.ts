/**
 * HTTP security response headers middleware matching `nginx/snippets/security-headers-ssl.conf`.
 */

import type { MiddlewareHandler } from "hono";

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Frame-Options": "SAMEORIGIN",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

/**
 * Hono middleware that attaches standard security headers to every `/api/*` response.
 */
export const securityHeadersMiddleware: MiddlewareHandler = async (c, next) => {
  await next();
  for (const [headerName, headerValue] of Object.entries(SECURITY_HEADERS)) {
    c.header(headerName, headerValue);
  }
};
