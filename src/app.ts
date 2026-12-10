import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { bodyLimit } from "hono/body-limit";
import { StreamableHTTPTransport } from "@hono/mcp";
import type { Config } from "./config.ts";
import { makeClient, VERSION, type ClientOptions, type FetchFn } from "./servicenow.ts";
import { createServer, toolNames } from "./tools/index.ts";
import { DEFAULT_PROFILE, isProfileName, type ProfileName } from "./profiles.ts";
import type { CallAudit } from "./tools/shared.ts";
import { hashToken, makeUserResolver, type ToolCallEvent } from "./audit.ts";
import { TtlCache } from "./cache.ts";
import { makeRateLimiter } from "./rate-limit.ts";

export interface AppDeps {
  /** fetch used for ServiceNow calls (tests pass a mock). */
  fetch?: FetchFn;
  /** ServiceNow client options (tests shorten retry delays). */
  client?: ClientOptions;
  /** Where audit lines go. Defaults to one JSON line on stdout. */
  log?: (event: ToolCallEvent) => void;
  /** Clock for the rate limiter (tests). */
  now?: () => number;
}

type ToolCallMessage = { id?: string | number; method: "tools/call"; params?: { name?: string; arguments?: Record<string, unknown> } };

type Vars = {
  /** tools/call messages in this request. */
  calls: ToolCallMessage[];
  /** Per-call details from the tool handlers, by JSON-RPC id. */
  auditDetails: Map<string | number, CallAudit>;
  /** Authorization header to use for ServiceNow. */
  snAuth: string;
  /** Profile picked by the path: /mcp is the default profile, /mcp/<name> a named one. */
  profile: ProfileName;
};

/** The profile a /mcp path asks for, or null when the path names none. */
function profileFromPath(path: string): string | null {
  const m = /^\/mcp(?:\/([^/]+))?$/.exec(path);
  return m ? (m[1] ?? DEFAULT_PROFILE) : null;
}

const defaultLog = (e: ToolCallEvent) => console.log(JSON.stringify(e));

export function createApp(config: Config, deps: AppDeps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const log = deps.log ?? defaultLog;
  const clientFor = (authHeader: string) => makeClient(config.baseUrl, authHeader, fetchImpl, deps.client);
  const resolveUser = makeUserResolver(clientFor);
  const metadataCache = new TtlCache();
  const limiter = config.rateLimitPerMinute > 0 ? makeRateLimiter(config.rateLimitPerMinute, deps.now) : null;

  const app = new Hono<{ Variables: Vars }>();

  const served = new Set<string>(config.profiles);
  // Tool counts don't depend on the caller, so work them out once.
  const toolCounts = Object.fromEntries(config.profiles.map((p) => [p, toolNames(config, p).length]));

  app.get("/health", (c) =>
    c.json({
      ok: true,
      version: VERSION,
      instance: config.baseUrl,
      authMode: config.authMode,
      readOnly: config.readOnly,
      profiles: toolCounts,
    }),
  );

  // "/mcp/*" also matches "/mcp". Unknown or unserved profiles stop here, before auth or body parsing.
  app.use("/mcp/*", async (c, next) => {
    const profile = profileFromPath(c.req.path);
    if (!profile || !served.has(profile) || !isProfileName(profile)) return c.text("Not Found", 404);
    c.set("profile", profile);
    await next();
  });

  app.use("/mcp/*", bodyLimit({ maxSize: 1024 * 1024 }));

  // Audit: one JSON line per tools/call, written after the response so it adds no latency.
  app.use("/mcp/*", async (c, next) => {
    const started = Date.now();
    let rpc: unknown;
    if (c.req.method === "POST") {
      try {
        rpc = await c.req.raw.clone().json();
      } catch {}
    }
    const calls = (Array.isArray(rpc) ? rpc : [rpc]).filter((m: any) => m?.method === "tools/call") as ToolCallMessage[];
    const details = new Map<string | number, CallAudit>();
    c.set("calls", calls);
    c.set("auditDetails", details);

    await next();
    if (!calls.length) return;

    const ms = Date.now() - started;
    const status = c.res.status;
    const auth = c.req.header("authorization") ?? "";
    const resClone = c.res.clone();

    void (async () => {
      let responses: any[] = [];
      if (resClone.headers.get("content-type")?.includes("application/json")) {
        try {
          const body = await resClone.json();
          responses = Array.isArray(body) ? body : [body];
        } catch {}
      }
      const user_name =
        config.authMode === "user"
          ? auth.startsWith("Bearer ")
            ? await resolveUser(auth)
            : "anonymous"
          : (config.serviceUser ?? "service");
      for (const call of calls) {
        const res = responses.find((r) => r?.id === call.id);
        const d = call.id !== undefined ? details.get(call.id) : undefined;
        const is_error = res ? Boolean(res.error || res.result?.isError) : status >= 400 ? true : undefined;
        // No handler details means the call never reached a tool: refused here, or rejected by schema validation.
        const error_kind =
          d?.error_kind ??
          (status === 429 ? "mcp_rate_limit" : status === 401 ? "unauthorized" : is_error ? "invalid_input" : undefined);
        log({
          ts: new Date().toISOString(),
          event: "tool_call",
          profile: c.get("profile"),
          user_name,
          tool: call.params?.name,
          table: typeof call.params?.arguments?.table === "string" ? call.params.arguments.table : undefined,
          status,
          is_error,
          ...(error_kind && { error_kind }),
          ...(d?.sn_status !== undefined && { sn_status: d.sn_status }),
          ...(d?.sys_id && { sys_id: d.sys_id }),
          ...(d?.fields && { fields: d.fields }),
          ms: d?.ms ?? ms,
        });
      }
    })();
  });

  if (config.authMode === "service" && config.mcpToken) {
    app.use("/mcp/*", bearerAuth({ token: config.mcpToken }));
  }

  // Authentication (user mode) and per-caller rate limiting.
  app.use("/mcp/*", async (c, next) => {
    const auth = c.req.header("authorization");
    if (config.authMode === "user") {
      if (!auth?.startsWith("Bearer ") || auth.length <= "Bearer ".length) {
        return c.text("Unauthorized", 401, { "WWW-Authenticate": 'Bearer realm="servicenow-mcp"' });
      }
      c.set("snAuth", auth); // the caller's ServiceNow token, forwarded as-is
    } else {
      c.set("snAuth", config.serviceAuthHeader ?? "");
    }

    const calls = c.get("calls");
    if (limiter && calls.length) {
      const verdict = limiter.take(hashToken(auth ?? "anonymous"), calls.length);
      if (!verdict.ok) {
        const message = `Rate limit exceeded: at most ${config.rateLimitPerMinute} tool calls per minute. Try again in ${verdict.retryAfterSec}s.`;
        return c.json({ jsonrpc: "2.0", id: calls[0]?.id ?? null, error: { code: -32000, message } }, 429, {
          "Retry-After": String(verdict.retryAfterSec),
        });
      }
    }
    await next();
  });

  app.all("/mcp/:profile?", async (c) => {
    const snAuth = c.get("snAuth");
    const details = c.get("auditDetails");
    // Stateless: a new server and transport per request; only the metadata cache survives between requests.
    const server = createServer(clientFor(snAuth), config, {
      profile: c.get("profile"),
      cache: metadataCache,
      cacheNamespace: config.authMode === "user" ? hashToken(snAuth) : "service",
      onCall: (id, d) => details.set(id, d),
    });
    const transport = new StreamableHTTPTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c);
  });

  return app;
}
