export type SourceState = "ok" | "stale" | "error" | "empty";

export interface Fetched<T> {
  data: T | null;
  state: SourceState;
  fetchedAt: string;
  error?: string;
}

const lastGood = new Map<string, { data: unknown; at: string }>();

const USER_AGENT = "HokejHub/0.1 (personal, non-commercial)";

const RETRY_DELAYS_MS = [400, 1200];

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GET with retries (exponential backoff) on network errors, timeouts and 5xx/429. */
async function fetchWithRetry(url: string, revalidate: number, accept = "application/json"): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "user-agent": USER_AGENT, accept },
        next: { revalidate },
        signal: AbortSignal.timeout(8000),
      });
      const retryable = res.status >= 500 || res.status === 429;
      if (!retryable || attempt >= RETRY_DELAYS_MS.length) return res;
    } catch (e) {
      if (attempt >= RETRY_DELAYS_MS.length) throw e;
    }
    await sleep(RETRY_DELAYS_MS[attempt]!);
  }
}

/**
 * Next hands out an expired entry once more while it fetches a new one, however old it is: the
 * first visitor after a quiet hour would see a running game as not started. An answer (dated by
 * its own `date` header) well past its lifetime is therefore fetched anew. The fragment only
 * makes another cache key, shared by everyone asking in the same moment; it is never sent.
 */
async function fetchFresh(url: string, revalidate: number, accept?: string): Promise<Response> {
  const res = await fetchWithRetry(url, revalidate, accept);
  const at = Date.parse(res.headers.get("date") ?? "");
  if (revalidate > 60 || !Number.isFinite(at) || Date.now() - at < Math.max(revalidate * 3, 45) * 1000) return res;
  return fetchWithRetry(`${url}#${Math.floor(Date.now() / (revalidate * 1000))}`, revalidate, accept);
}

/**
 * Fetches and parses JSON with Next's data cache. With `notFoundIsEmpty`, a 404 means "no data
 * for this key" (e.g. a day without games), not a failure. On failure it falls back to the last
 * good value seen by this server instance and reports the result as `stale`. `raw` keeps that
 * value apart when the same file is also read through another parser.
 */
export async function fetchJson<T>(
  url: string,
  parse: (json: unknown) => T,
  opts: { revalidate: number; notFoundIsEmpty?: boolean; text?: boolean; raw?: boolean },
): Promise<Fetched<T>> {
  const now = new Date().toISOString();
  const key = opts.raw ? `raw:${url}` : url;
  try {
    const res = await fetchFresh(url, opts.revalidate, opts.text ? "text/html" : "application/json");
    if (res.status === 404 && opts.notFoundIsEmpty) return { data: null, state: "empty", fetchedAt: now };
    if (!res.ok) throw new HttpError(res.status);
    const data = parse(opts.text ? await res.text() : await res.json());
    lastGood.set(key, { data, at: now });
    return { data, state: "ok", fetchedAt: now };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error(`[fetch] ${url}: ${error}`);
    const prev = lastGood.get(key);
    if (prev) return { data: prev.data as T, state: "stale", fetchedAt: prev.at, error };
    return { data: null, state: "error", fetchedAt: now, error };
  }
}
