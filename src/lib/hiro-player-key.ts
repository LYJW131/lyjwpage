import { parseTemplate } from "amcore-hiro-ts/fairplay";
import { PREFETCH_KEY } from "amcore-hiro-ts/hls";
import type { KeyIV } from "amcore-hiro-ts/mp4";
import { object } from "@shared/json";

const KEY_CACHE_MAX = 256;
const MAX_RETRY_AFTER_MS = 10_000;
const DEFAULT_429_RETRY_MS = 1_500;

export type KeyFetchImpl = typeof fetch;

class KeyRequestError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

function shouldSkipRegionFallback(error: unknown): boolean {
  if (!(error instanceof KeyRequestError)) return false;
  return error.status === 400 || error.status === 403 || error.status === 429 || error.status === 503;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(header: string | null): number {
  const raw = header?.trim() ?? "";
  if (!raw) return DEFAULT_429_RETRY_MS;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(250, Math.round(seconds * 1000)));
  }
  return DEFAULT_429_RETRY_MS;
}

export function buildPlayerKeyUrl(
  endpoint: string,
  adamId: string,
  uri: string,
  storefront?: string,
): string {
  const reqAdam = uri === PREFETCH_KEY ? "0" : adamId;
  const params = new URLSearchParams({
    adamId: reqAdam,
    uri,
    format: "aes128cbc",
  });
  const region = storefront?.trim().toLowerCase() ?? "";
  if (region && /^[a-z]{2,3}$/.test(region)) {
    params.set("region", region);
  }
  const sep = endpoint.includes("?") ? "&" : "?";
  return `${endpoint}${sep}${params.toString()}`;
}

export class HiroKeyClient {
  private readonly endpoint: string;
  private readonly fetchImpl: KeyFetchImpl;
  private readonly cache = new Map<string, KeyIV>();
  private readonly inflight = new Map<string, Promise<KeyIV>>();

  constructor(endpoint: string, fetchImpl: KeyFetchImpl = (...args) => fetch(...args)) {
    this.endpoint = endpoint;
    this.fetchImpl = fetchImpl;
  }

  invalidate(uri: string): void {
    this.cache.delete(uri);
  }

  clear(): void {
    this.cache.clear();
    this.inflight.clear();
  }

  seedKey(uri: string, raw: Record<string, unknown>): KeyIV | null {
    try {
      const parsed = parseTemplate(raw);
      const kv: KeyIV = { key: parsed.key, iv: parsed.iv };
      this.store(uri, kv);
      return kv;
    } catch {
      return null;
    }
  }

  async getKey(
    adamId: string,
    uri: string,
    opts: { storefront?: string; forceRefresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<KeyIV> {
    if (opts.forceRefresh) {
      this.cache.delete(uri);
    } else {
      const hit = this.cache.get(uri);
      if (hit) return hit;
      const pending = this.inflight.get(uri);
      if (pending) return pending;
    }

    const task = this.requestWithRegionFallback(adamId, uri, opts.storefront, opts.signal)
      .then((kv) => {
        this.store(uri, kv);
        return kv;
      })
      .finally(() => {
        if (this.inflight.get(uri) === task) {
          this.inflight.delete(uri);
        }
      });

    this.inflight.set(uri, task);
    return task;
  }

  private store(uri: string, kv: KeyIV): void {
    this.cache.delete(uri);
    this.cache.set(uri, kv);
    while (this.cache.size > KEY_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
      else break;
    }
  }

  private async requestWithRegionFallback(
    adamId: string,
    uri: string,
    storefront: string | undefined,
    signal?: AbortSignal,
  ): Promise<KeyIV> {
    try {
      return await this.requestOnce(adamId, uri, storefront, signal);
    } catch (error) {
      if (signal?.aborted || !storefront?.trim() || shouldSkipRegionFallback(error)) throw error;
      return await this.requestOnce(adamId, uri, undefined, signal);
    }
  }

  private async requestOnce(
    adamId: string,
    uri: string,
    storefront: string | undefined,
    signal?: AbortSignal,
  ): Promise<KeyIV> {
    const url = buildPlayerKeyUrl(this.endpoint, adamId, uri, storefront);

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal,
      });

      if (response.status === 429 && attempt === 0) {
        await sleepWithAbort(parseRetryAfterMs(response.headers.get("Retry-After")), signal);
        continue;
      }

      const payload = object(await response.json().catch(() => null));
      if (!response.ok) {
        const msg = typeof payload?.msg === "string" && payload.msg ? payload.msg : `Key server returned ${response.status}`;
        throw new KeyRequestError(msg, response.status);
      }
      if (!payload || payload.code !== 0 || !object(payload.data)) {
        const msg = typeof payload?.msg === "string" && payload.msg ? payload.msg : "Invalid key response";
        throw new KeyRequestError(msg, response.status);
      }

      const parsed = parseTemplate(payload.data as Record<string, unknown>);
      return { key: parsed.key, iv: parsed.iv };
    }

    throw new KeyRequestError("Key server rate limited", 429);
  }
}
