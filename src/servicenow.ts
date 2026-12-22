import pkg from "../package.json" with { type: "json" };

export const VERSION: string = pkg.version;

export type Params = Record<string, string | number | boolean | undefined>;

export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  params?: Params;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as-is with this content type instead of a JSON body (e.g. an attachment upload). */
  binary?: { data: Uint8Array; contentType: string };
  /** "bytes" returns the raw response body as { data, contentType } instead of the JSON `result`. */
  responseType?: "json" | "bytes";
}

export interface BinaryResult {
  data: Uint8Array;
  contentType: string;
}

/** Calls a ServiceNow REST path and returns the response's `result` field. */
export type SnClient = <T = any>(path: string, opts?: RequestOptions) => Promise<T>;

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ClientOptions {
  /** Retries for GETs that get 429 or 503. Default 1 (two attempts in all). */
  retries?: number;
  /** Longest wait before a retry; a longer Retry-After means no retry. Default 5000. */
  maxRetryDelayMs?: number;
  timeoutMs?: number;
  /** Injected in tests. */
  sleep?: (ms: number) => Promise<unknown>;
}

export class ServiceNowError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly timedOut = false,
  ) {
    super(message);
    this.name = "ServiceNowError";
  }
}

/** What the model should do about an error, appended to the ServiceNow message. */
const HINTS: Record<number, string> = {
  401: "The ServiceNow sign-in was rejected or has expired. Ask the user to sign in to ServiceNow again.",
  403: "The user's ServiceNow roles or ACLs don't allow this. Don't retry; tell the user they don't have access.",
  404: "No such record or table, or the user can't see it.",
  429: "ServiceNow is rate-limiting requests. Wait a moment, then try again.",
  500: "ServiceNow had an internal error. Try again later.",
  502: "ServiceNow is unreachable or restarting. Try again later.",
  503: "ServiceNow is unavailable or overloaded. Try again later.",
  504: "ServiceNow took too long. Try a narrower query or try again later.",
};

export const DEFAULT_TIMEOUT_MS = 30_000;

/** Milliseconds to wait before a retry, from Retry-After (seconds or HTTP date) or exponential backoff. */
function retryDelay(header: string | null, attempt: number): number {
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const at = Date.parse(header);
    if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  }
  return 500 * 2 ** attempt + Math.floor(Math.random() * 250);
}

export function makeClient(baseUrl: string, authHeader: string, fetchImpl: FetchFn = fetch, opts: ClientOptions = {}): SnClient {
  const { retries = 1, maxRetryDelayMs = 5_000, timeoutMs = DEFAULT_TIMEOUT_MS, sleep = Bun.sleep } = opts;

  return async (path, { method = "GET", params = {}, body, binary, responseType = "json" } = {}) => {
    const url = new URL(path, baseUrl);
    url.searchParams.set("sysparm_exclude_reference_link", "true");
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }

    let res: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetchImpl(url, {
          method,
          headers: {
            Authorization: authHeader,
            Accept: responseType === "bytes" ? "*/*" : "application/json",
            "User-Agent": `servicenow-mcp/${VERSION}`,
            ...(body !== undefined && !binary && { "Content-Type": "application/json" }),
            ...(binary && { "Content-Type": binary.contentType }),
          },
          body: binary ? binary.data : body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "manual", // a redirect usually means a login page; never follow it with the token
        });
      } catch (err) {
        if (err instanceof Error && err.name === "TimeoutError") {
          throw new ServiceNowError(
            0,
            `ServiceNow request failed: timed out after ${timeoutMs / 1000}s. Try a narrower query (fewer fields, a smaller limit) or try again.`,
            true,
          );
        }
        throw new ServiceNowError(0, `ServiceNow request failed: ${String(err)}`);
      }

      // Only GETs are retried: a POST or PATCH may already have been applied.
      if ((res.status === 429 || res.status === 503) && method === "GET" && attempt < retries) {
        const delay = retryDelay(res.headers.get("retry-after"), attempt);
        if (delay <= maxRetryDelayMs) {
          await res.body?.cancel();
          await sleep(delay);
          continue;
        }
      }
      break;
    }

    if (res.ok && responseType === "bytes") {
      return { data: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get("content-type") ?? "application/octet-stream" } satisfies BinaryResult;
    }
    const text = await res.text();
    if (res.ok && !text && (res.status === 204 || method === "DELETE")) return undefined;
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }

    if (!res.ok) {
      const e = json?.error;
      const detail = [e?.message, e?.detail].filter(Boolean).join(" – ") || text.slice(0, 300) || res.statusText;
      const hint = HINTS[res.status];
      throw new ServiceNowError(res.status, `ServiceNow ${res.status}: ${detail}${hint ? `. ${hint}` : ""}`);
    }
    if (json === undefined) {
      throw new ServiceNowError(res.status, `ServiceNow returned a non-JSON response (${res.status})`);
    }
    return json.result;
  };
}
