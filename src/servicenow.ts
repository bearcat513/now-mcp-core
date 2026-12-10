export type Params = Record<string, string | number | boolean | undefined>;

export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH";
  params?: Params;
  body?: unknown;
}

/** Calls a ServiceNow REST path and returns the response's `result` field. */
export type SnClient = <T = any>(path: string, opts?: RequestOptions) => Promise<T>;

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class ServiceNowError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ServiceNowError";
  }
}

const TIMEOUT_MS = 30_000;

export function makeClient(baseUrl: string, authHeader: string, fetchImpl: FetchFn = fetch): SnClient {
  return async (path, { method = "GET", params = {}, body } = {}) => {
    const url = new URL(path, baseUrl);
    url.searchParams.set("sysparm_exclude_reference_link", "true");
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method,
        headers: {
          Authorization: authHeader,
          Accept: "application/json",
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual", // a redirect usually means a login page; never follow it with the token
      });
    } catch (err) {
      const reason = err instanceof Error && err.name === "TimeoutError" ? "timed out" : String(err);
      throw new ServiceNowError(0, `ServiceNow request failed: ${reason}`);
    }

    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }

    if (!res.ok) {
      const e = json?.error;
      const detail = [e?.message, e?.detail].filter(Boolean).join(" – ") || text.slice(0, 300) || res.statusText;
      throw new ServiceNowError(res.status, `ServiceNow ${res.status}: ${detail}`);
    }
    if (json === undefined) {
      throw new ServiceNowError(res.status, `ServiceNow returned a non-JSON response (${res.status})`);
    }
    return json.result;
  };
}
