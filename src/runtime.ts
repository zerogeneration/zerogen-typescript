const DEFAULT_BASE_URL = "https://api.zerogen.com/v1";

/** @internal An environment variable, on a runtime that has them. */
export function env(name: string): string | undefined {
  try {
    const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
      ?.env?.[name];
    return value || undefined;
  } catch {
    return undefined;
  }
}

/**
 * @internal The API's address: `baseURL`, then the `ZEROGEN_BASE_URL`
 * environment variable, then `https://api.zerogen.com/v1`, without a trailing
 * slash.
 */
export function resolveBaseURL(baseURL?: string): string {
  return (baseURL ?? env("ZEROGEN_BASE_URL") ?? DEFAULT_BASE_URL).replace(/\/+$/u, "");
}

/** @internal Waits `ms`, or rejects with `signal`'s reason when it aborts. */
export function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** @internal The longest `Retry-After` worth waiting for; a longer one ends the retries. */
export const RETRY_AFTER_MAX_MS = 60_000;

/** @internal A response's `Retry-After` in milliseconds, when it gives one in seconds. */
export function retryAfter(headers: Headers): number | undefined {
  const seconds = Number(headers.get("retry-after") ?? Number.NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

/** @internal The time and waiting that signing in uses, which tests replace. */
export const clock = { now: () => Date.now(), sleep };
