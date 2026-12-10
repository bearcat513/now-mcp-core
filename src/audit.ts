import type { SnClient } from "./servicenow.ts";

const TTL_MS = 15 * 60_000;
const MAX_ENTRIES = 5_000;

export const hashToken = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0, 16);

/**
 * Maps a caller's Authorization header to a ServiceNow user_name, cached by token hash.
 * Never stores or logs the token itself.
 */
export function makeUserResolver(clientFor: (authHeader: string) => SnClient) {
  const cache = new Map<string, { user: string; exp: number }>();

  return async function resolveUser(authHeader: string): Promise<string> {
    const key = hashToken(authHeader);
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.exp > now) return hit.user;
    try {
      const [u] = await clientFor(authHeader)<Array<{ user_name?: string }>>("/api/now/table/sys_user", {
        params: { sysparm_query: "sys_id=javascript:gs.getUserID()", sysparm_fields: "user_name", sysparm_limit: 1 },
      });
      const user = u?.user_name || "unknown";
      if (cache.size >= MAX_ENTRIES) {
        for (const [k, v] of cache) if (v.exp <= now) cache.delete(k);
        if (cache.size >= MAX_ENTRIES) cache.clear();
      }
      cache.set(key, { user, exp: now + TTL_MS });
      return user;
    } catch {
      return "unresolved";
    }
  };
}

export interface ToolCallEvent {
  ts: string;
  event: "tool_call";
  user_name: string;
  tool: string | undefined;
  table: string | undefined;
  status: number;
  is_error: boolean | undefined;
  ms: number;
}
