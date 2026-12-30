import { assertNoDuplicateJsonKeys } from "./specSecurity.js";

/**
 * Canonical Alpaca OpenAPI spec sources. Fetched fresh from docs.alpaca.markets
 * over HTTPS without following redirects, bounded by timeout and response size.
 */
export const SPEC_BASE_URL = "https://docs.alpaca.markets/us/openapi";

export const SPEC_FILES: Record<string, string> = {
  trading: "trading-api.json",
  "market-data": "market-data-api.json",
};

const ALLOWED_SPEC_FILES = new Set(Object.values(SPEC_FILES));

export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_SPEC_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 10_000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

class NonRetryableFetchError extends Error {
  override name = "NonRetryableFetchError";
}

export interface FetchSpecOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}

function isRedirectFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const causeMsg = err.cause instanceof Error ? err.cause.message : String(err.cause ?? "");
  return /redirect/i.test(err.message) || /redirect/i.test(causeMsg);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readBoundedUtf8(res: Response, url: string, maxBytes: number): Promise<string> {
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new NonRetryableFetchError(
        `Refusing ${url}: Content-Length ${declared} exceeds max allowed ${maxBytes} bytes`,
      );
    }
  }

  let bytes: Uint8Array;
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new NonRetryableFetchError(
            `Refusing ${url}: response exceeded max allowed ${maxBytes} bytes`,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new NonRetryableFetchError(
        `Refusing ${url}: response size ${buf.byteLength} exceeds max allowed ${maxBytes} bytes`,
      );
    }
    bytes = buf;
  }

  if (bytes.byteLength === 0) {
    throw new NonRetryableFetchError(`Failed to fetch ${url}: empty response body`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (err) {
    throw new NonRetryableFetchError(
      `Failed to decode UTF-8 from ${url}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function fetchSpec(
  file: string,
  options: FetchSpecOptions = {},
): Promise<unknown> {
  if (!ALLOWED_SPEC_FILES.has(file)) {
    throw new NonRetryableFetchError(`Refusing disallowed spec filename: ${JSON.stringify(file)}`);
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SPEC_BYTES;
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);

  const url = `${SPEC_BASE_URL}/${file}`;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Accept: "application/json",
          "User-Agent": "@alpacahq/alpaca-trade-api-openapi-adopt/1.0",
        },
      });
      if (res.status !== 200) {
        const msg = `Failed to fetch ${url}: HTTP ${res.status} ${res.statusText}`;
        if (RETRYABLE_HTTP_STATUSES.has(res.status)) {
          throw new Error(msg);
        }
        throw new NonRetryableFetchError(msg);
      }
      const text = await readBoundedUtf8(res, url, maxBytes);
      try {
        assertNoDuplicateJsonKeys(text, url);
        return JSON.parse(text);
      } catch (err) {
        throw new NonRetryableFetchError(
          `Failed to parse JSON from ${url}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } catch (err) {
      if (err instanceof NonRetryableFetchError || isRedirectFailure(err)) {
        throw err;
      }
      lastError = err;
      if (attempt < maxAttempts) {
        const delay = Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2 ** (attempt - 1));
        if (delay > 0) await sleep(delay);
      }
    }
  }

  throw lastError;
}
