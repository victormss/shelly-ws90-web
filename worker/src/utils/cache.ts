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

const CLIENT_NO_CACHE_HEADER = "no-store, max-age=0";

/**
 * Wrap a `GET` handler with Cloudflare's `caches.default` edge cache.
 * Stores entries in `caches.default` with `public, max-age=${ttlSeconds}`, while always
 * returning `Cache-Control: no-store, max-age=0` to the browser so refreshes never serve
 * stale API JSON (and Cloudflare's zone Browser Cache TTL cannot inflate client `max-age`).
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
        const clientHeaders = new Headers(cached.headers);
        clientHeaders.set("Cache-Control", CLIENT_NO_CACHE_HEADER);
        return new Response(cached.body, {
          status: cached.status,
          statusText: cached.statusText,
          headers: clientHeaders,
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

  const [clientBody, cacheBody] = fresh.body
    ? fresh.body.tee()
    : [null, null];

  if (edgeCache) {
    const edgeHeaders = new Headers(fresh.headers);
    edgeHeaders.set("Cache-Control", `public, max-age=${ttlSeconds}`);
    const edgeResponse = new Response(cacheBody, {
      status: fresh.status,
      statusText: fresh.statusText,
      headers: edgeHeaders,
    });

      const putPromise = edgeCache
        .put(cacheKey, edgeResponse)
        .catch(() => undefined);
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(putPromise);
      } else {
        await putPromise;
      }
    } else if (cacheBody) {
      await cacheBody.cancel().catch(() => undefined);
    }

    const clientHeaders = new Headers(fresh.headers);
    clientHeaders.set("Cache-Control", CLIENT_NO_CACHE_HEADER);

    return new Response(clientBody, {
      status: fresh.status,
      statusText: fresh.statusText,
      headers: clientHeaders,
    });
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
