/**
 * Cloudflare Edge Cache API (`caches.default`) helpers with safe fallback in local/test runtimes.
 */

interface CacheStorageWithDefault {
  default?: Cache;
}

function getDefaultEdgeCache(): Cache | undefined {
  if (typeof caches === "undefined") {
    return undefined;
  }
  return (caches as unknown as CacheStorageWithDefault).default;
}

/**
 * Wrap a `GET` handler with Cloudflare's `caches.default` edge cache.
 * Clones cached response headers so downstream Hono middlewares can safely append headers,
 * and gracefully bypasses caching when `caches.default` is unavailable or response status !== 200.
 */
export async function withEdgeCache(
  request: Request,
  ctx: ExecutionContext | undefined,
  ttlSeconds: number,
  compute: () => Promise<Response>,
): Promise<Response> {
  if (request.method !== "GET" || ttlSeconds <= 0) {
    return compute();
  }

  const edgeCache = getDefaultEdgeCache();
  const cacheKey = new Request(request.url, { method: "GET" });

  if (edgeCache) {
    try {
      const cached = await edgeCache.match(cacheKey);
      if (cached) {
        return new Response(cached.body, {
          status: cached.status,
          statusText: cached.statusText,
          headers: new Headers(cached.headers),
        });
      }
    } catch {
      // Fall back to fresh computation if Cache API throws in non-edge environments
    }
  }

  const fresh = await compute();
  if (fresh.status !== 200) {
    return fresh;
  }

  const headers = new Headers(fresh.headers);
  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", `public, max-age=${ttlSeconds}`);
  }

  const cacheableResponse = new Response(fresh.body, {
    status: fresh.status,
    statusText: fresh.statusText,
    headers,
  });

  if (edgeCache) {
    const putPromise = edgeCache
      .put(cacheKey, cacheableResponse.clone())
      .catch(() => undefined);
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }

  return cacheableResponse;
}

/**
 * Purge one or more relative or absolute paths from `caches.default` after new data is ingested.
 */
export async function purgeEdgeCachePaths(
  origin: string,
  paths: string[],
): Promise<void> {
  const edgeCache = getDefaultEdgeCache();
  if (!edgeCache || paths.length === 0) {
    return;
  }

  await Promise.all(
    paths.map(async (path) => {
      try {
        const targetUrl = new URL(path, origin).toString();
        await edgeCache.delete(new Request(targetUrl, { method: "GET" }));
      } catch {
        // Ignore individual cache purge failures
      }
    }),
  );
}
