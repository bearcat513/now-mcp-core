import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { bodyLimit } from "hono/body-limit";
import { StreamableHTTPTransport } from "@hono/mcp";
import type { Config } from "./config.ts";
import { makeClient, type FetchFn } from "./servicenow.ts";
import { createServer } from "./tools/index.ts";
import { makeUserResolver, type ToolCallEvent } from "./audit.ts";

export interface AppDeps {
  /** fetch used for ServiceNow calls (tests pass a mock). */
  fetch?: FetchFn;
  /** Where audit lines go. Defaults to one JSON line on stdout. */
  log?: (event: ToolCallEvent) => void;
}

const defaultLog = (e: ToolCallEvent) => console.log(JSON.stringify(e));

export function createApp(config: Config, deps: AppDeps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const log = deps.log ?? defaultLog;
  const clientFor = (authHeader: string) => makeClient(config.baseUrl, authHeader, fetchImpl);
  const resolveUser = makeUserResolver(clientFor);

  const app = new Hono();

  app.get("/health", (c) =>
    c.json({ ok: true, instance: config.baseUrl, authMode: config.authMode, readOnly: config.readOnly }),
  );

  app.use("/mcp", bodyLimit({ maxSize: 1024 * 1024 }));

  // Audit: one JSON line per tools/call, written after the response so it adds no latency.
  app.use("/mcp", async (c, next) => {
    const started = Date.now();
    let rpc: unknown;
    if (c.req.method === "POST") {
      try {
        rpc = await c.req.raw.clone().json();
      } catch {}
    }
    await next();

    const calls = (Array.isArray(rpc) ? rpc : [rpc]).filter((m: any) => m?.method === "tools/call") as any[];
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
        log({
          ts: new Date().toISOString(),
          event: "tool_call",
          user_name,
          tool: call.params?.name,
          table: call.params?.arguments?.table,
          status,
          is_error: res ? Boolean(res.error || res.result?.isError) : undefined,
          ms,
        });
      }
    })();
  });

  if (config.authMode === "service" && config.mcpToken) {
    app.use("/mcp", bearerAuth({ token: config.mcpToken }));
  }

  app.all("/mcp", async (c) => {
    let authHeader = config.serviceAuthHeader ?? "";
    if (config.authMode === "user") {
      const auth = c.req.header("authorization");
      if (!auth?.startsWith("Bearer ") || auth.length <= "Bearer ".length) {
        return c.text("Unauthorized", 401, { "WWW-Authenticate": 'Bearer realm="servicenow-mcp"' });
      }
      authHeader = auth; // the caller's ServiceNow token, forwarded as-is
    }

    // Stateless: a new server and transport per request; nothing survives between requests.
    const server = createServer(clientFor(authHeader), config);
    const transport = new StreamableHTTPTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c);
  });

  return app;
}
