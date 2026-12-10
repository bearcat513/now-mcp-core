import type { SnClient } from "./servicenow.ts";

const TTL_MS = 15 * 60_000;
/** Failed lookups are cached briefly so a bad token doesn't cost an extra ServiceNow call on every request. */
const FAILURE_TTL_MS = 60_000;
const MAX_ENTRIES = 5_000;

export const hashToken = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0, 16);

/**
 * Maps a caller's Authorization header to a ServiceNow user_name, cached by token hash.
 * Never stores or logs the token itself.
 */
export function makeUserResolver(clientFor: (authHeader: string) => SnClient) {
  const cache = new Map<string, { user: string; exp: number }>();

  const remember = (key: string, user: string, ttl: number) => {
    const now = Date.now();
    if (cache.size >= MAX_ENTRIES) {
      for (const [k, v] of cache) if (v.exp <= now) cache.delete(k);
      if (cache.size >= MAX_ENTRIES) cache.clear();
    }
    cache.set(key, { user, exp: now + ttl });
  };

  return async function resolveUser(authHeader: string): Promise<string> {
    const key = hashToken(authHeader);
    const hit = cache.get(key);
    if (hit && hit.exp > Date.now()) return hit.user;
    try {
      const [u] = await clientFor(authHeader)<Array<{ user_name?: string }>>("/api/now/table/sys_user", {
        params: { sysparm_query: "sys_id=javascript:gs.getUserID()", sysparm_fields: "user_name", sysparm_limit: 1 },
      });
      const user = u?.user_name || "unknown";
      remember(key, user, TTL_MS);
      return user;
    } catch {
      remember(key, "unresolved", FAILURE_TTL_MS);
      return "unresolved";
    }
  };
}

export interface ToolCallEvent {
  ts: string;
  event: "tool_call";
  /** The profile (process area) the call came in on. */
  profile: string;
  user_name: string;
  tool: string | undefined;
  table: string | undefined;
  /** HTTP status of the /mcp response: 200 even when the tool failed. Use is_error for failures. */
  status: number;
  is_error: boolean | undefined;
  /** Why the call failed: invalid_input, auth, acl, not_found, rate_limit, mcp_rate_limit, timeout, ... */
  error_kind?: string;
  /** HTTP status ServiceNow returned for the failing call (0 = no response). */
  sn_status?: number;
  /** Writes only: the record written and the names of the fields set (never the values). */
  sys_id?: string;
  fields?: string[];
  /** Time spent in this tool call (whole request when the call never reached a tool). */
  ms: number;
}
