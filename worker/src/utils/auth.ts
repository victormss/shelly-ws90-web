/**
 * Constant-time authentication helpers for Bearer API tokens and Telegram webhook secrets.
 */

const textEncoder = new TextEncoder();

/**
 * Compare two UTF-8 strings in constant time without leaking length differences.
 * Both inputs are hashed with SHA-256 (32 fixed bytes) prior to `crypto.subtle.timingSafeEqual`
 * so different byte lengths never throw `TypeError` or short-circuit early.
 */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const bytesA = textEncoder.encode(a);
  const bytesB = textEncoder.encode(b);

  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", bytesA),
    crypto.subtle.digest("SHA-256", bytesB),
  ]);

  const digestMatch = crypto.subtle.timingSafeEqual(hashA, hashB);
  return digestMatch && bytesA.byteLength === bytesB.byteLength;
}

export type BearerVerificationResult =
  | { ok: true; token: string }
  | { ok: false; status: 403; detail: string };

/**
 * Verify an HTTP `Authorization: Bearer <token>` header against the configured secret.
 * Matches FastAPI `HTTPBearer()` + `verify_api_key` status codes and error messages.
 */
export async function verifyBearerToken(
  authHeader: string | null | undefined,
  expectedSecret: string | undefined,
): Promise<BearerVerificationResult> {
  if (!authHeader) {
    return { ok: false, status: 403, detail: "Not authenticated" };
  }

  const trimmedHeader = authHeader.trimStart();
  const spaceIndex = trimmedHeader.indexOf(" ");
  const scheme = spaceIndex === -1 ? trimmedHeader : trimmedHeader.slice(0, spaceIndex);

  if (scheme.toLowerCase() !== "bearer") {
    return { ok: false, status: 403, detail: "Not authenticated" };
  }

  const token = spaceIndex === -1 ? "" : trimmedHeader.slice(spaceIndex + 1);
  const configuredSecret = expectedSecret ?? "";
  const isMatch = await constantTimeEqual(token, configuredSecret);

  if (
    configuredSecret.trim().length === 0 ||
    token.length === 0 ||
    !isMatch
  ) {
    return { ok: false, status: 403, detail: "Invalid API key" };
  }

  return { ok: true, token };
}

/**
 * Verify the `X-Telegram-Bot-Api-Secret-Token` header in constant time.
 */
export async function verifyTelegramSecret(
  secretHeader: string | null | undefined,
  expectedSecret: string | undefined,
): Promise<boolean> {
  const configured = (expectedSecret ?? "").trim();
  const provided = secretHeader ?? "";
  const isMatch = await constantTimeEqual(provided, configured);
  return configured.length > 0 && provided.length > 0 && isMatch;
}
