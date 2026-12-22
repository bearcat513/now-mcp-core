import { parseFieldRules, parseTablePatterns, type FieldRule, type TablePatterns } from "./patterns.ts";
import { applyProfile, isProfileName, PROFILE_NAMES, PROFILES, type ProfileName } from "./profiles.ts";

export type AuthMode = "service" | "user";

export const WRITE_TOOL_GROUPS = ["generic", "comments", "approvals", "development"] as const;
export type WriteToolGroup = (typeof WRITE_TOOL_GROUPS)[number];

export interface Config {
  /** e.g. https://dev12345.service-now.com (no trailing slash) */
  baseUrl: string;
  authMode: AuthMode;
  /** Authorization header used for ServiceNow in service mode; null in user mode. */
  serviceAuthHeader: string | null;
  /** Integration user name, for audit logs in service mode. */
  serviceUser: string | null;
  readOnly: boolean;
  /** null = every table the caller can read (not recommended). */
  allowedTables: TablePatterns | null;
  /** Always blocked, even if the allowlist matches. */
  deniedTables: TablePatterns | null;
  /** Tables the generic sn_create_record / sn_update_record may write. null = none. */
  writableTables: TablePatterns | null;
  /** Fields never returned, queried or written. */
  deniedFields: readonly FieldRule[];
  /** Write tool groups to register; always empty when readOnly. */
  writeTools: ReadonlySet<WriteToolGroup>;
  /** Tool calls per minute per caller (token); 0 = no limit. */
  rateLimitPerMinute: number;
  /** Optional shared bearer token for /mcp (service mode only). */
  mcpToken: string | null;
  /** Profiles served: the default one at /mcp, each one at /mcp/<name>. */
  profiles: readonly ProfileName[];
  port: number;
  /** Problems worth logging at startup that don't stop the server. */
  warnings: readonly string[];
}

type Env = Record<string, string | undefined>;

const clean = (v: string | undefined) => {
  const t = v?.trim();
  return t ? t : undefined;
};

export function resolveBaseUrl(instance: string): string {
  const raw = instance.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(raw)) {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.hostname !== "localhost") {
      throw new Error("SN_INSTANCE must use https");
    }
    return url.origin;
  }
  if (!/^[a-z0-9-]+$/i.test(raw)) {
    throw new Error(`SN_INSTANCE "${instance}" is not an instance name or URL`);
  }
  return `https://${raw.toLowerCase()}.service-now.com`;
}

function parseBool(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  switch (value.toLowerCase()) {
    case "true":
    case "1":
    case "yes":
      return true;
    case "false":
    case "0":
    case "no":
      return false;
    default:
      throw new Error(`${name} must be true or false, got "${value}"`);
  }
}

function parseInteger(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(value ?? fallback);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} "${value}" is invalid`);
  return n;
}

function parseWriteTools(raw: string | undefined): Set<WriteToolGroup> {
  const list = (raw ?? "generic")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  for (const t of list) {
    if (!(WRITE_TOOL_GROUPS as readonly string[]).includes(t)) {
      throw new Error(`SN_WRITE_TOOLS: "${t}" is not one of ${WRITE_TOOL_GROUPS.join(", ")}`);
    }
  }
  return new Set(list as WriteToolGroup[]);
}

function parseProfiles(raw: string | undefined): ProfileName[] {
  if (!raw) return [...PROFILE_NAMES];
  const list = [...new Set(raw.split(",").map((p) => p.trim().toLowerCase()).filter(Boolean))];
  for (const p of list) {
    if (!isProfileName(p)) throw new Error(`MCP_PROFILES: "${p}" is not one of ${PROFILE_NAMES.join(", ")}`);
  }
  if (!list.length) throw new Error("MCP_PROFILES is empty");
  return list as ProfileName[];
}

export function loadConfig(env: Env): Config {
  const instance = clean(env.SN_INSTANCE);
  if (!instance) throw new Error("SN_INSTANCE is required");
  const baseUrl = resolveBaseUrl(instance);

  const modeRaw = (clean(env.SN_AUTH_MODE) ?? "service").toLowerCase();
  if (modeRaw !== "service" && modeRaw !== "user") {
    throw new Error(`SN_AUTH_MODE must be "service" or "user", got "${modeRaw}"`);
  }
  const authMode: AuthMode = modeRaw;

  const snToken = clean(env.SN_TOKEN);
  const snUser = clean(env.SN_USER);
  const snPassword = env.SN_PASSWORD; // passwords may contain spaces; don't trim
  const mcpToken = clean(env.MCP_TOKEN) ?? null;

  let serviceAuthHeader: string | null = null;
  if (authMode === "service") {
    if (snToken) serviceAuthHeader = `Bearer ${snToken}`;
    else if (snUser && snPassword) serviceAuthHeader = `Basic ${btoa(`${snUser}:${snPassword}`)}`;
    else throw new Error("SN_USER/SN_PASSWORD or SN_TOKEN required when SN_AUTH_MODE=service");
  } else if (mcpToken) {
    throw new Error("MCP_TOKEN cannot be used with SN_AUTH_MODE=user (both use the Authorization header)");
  }

  const readOnly = parseBool("SN_READ_ONLY", clean(env.SN_READ_ONLY), true);
  const allowedTables = parseTablePatterns("SN_ALLOWED_TABLES", env.SN_ALLOWED_TABLES);
  const deniedTables = parseTablePatterns("SN_DENIED_TABLES", env.SN_DENIED_TABLES);
  const writableTables = parseTablePatterns("SN_WRITABLE_TABLES", env.SN_WRITABLE_TABLES);
  const deniedFields = parseFieldRules("SN_DENIED_FIELDS", env.SN_DENIED_FIELDS);
  const writeToolsRaw = clean(env.SN_WRITE_TOOLS);
  const writeTools = readOnly ? new Set<WriteToolGroup>() : parseWriteTools(writeToolsRaw);
  if (readOnly && writeToolsRaw) parseWriteTools(writeToolsRaw); // still reject typos

  const warnings: string[] = [];
  if (!allowedTables) {
    warnings.push("SN_ALLOWED_TABLES is not set; every table the caller can read is exposed");
  }
  if (readOnly && writeToolsRaw) {
    warnings.push("SN_WRITE_TOOLS is ignored because SN_READ_ONLY is true");
  }
  if (writeTools.has("generic") && !writableTables) {
    warnings.push(
      "Generic writes are on but SN_WRITABLE_TABLES is empty, so sn_create_record and sn_update_record are not registered",
    );
  }
  for (const t of writableTables?.exact ?? []) {
    if ((allowedTables && !allowedTables.matches(t)) || deniedTables?.matches(t)) {
      warnings.push(`SN_WRITABLE_TABLES lists "${t}", which SN_ALLOWED_TABLES/SN_DENIED_TABLES don't allow, so it can't be written`);
    }
  }

  const profilesRaw = clean(env.MCP_PROFILES);
  const profiles = parseProfiles(profilesRaw);
  // Only for profiles picked on purpose: when every profile is served, unused ones would just add noise.
  for (const name of profilesRaw ? profiles : []) {
    const profile = PROFILES[name];
    if (!profile.writableTables || !profile.writeTools?.includes("generic") || !writeTools.has("generic")) continue;
    const access = applyProfile({ allowedTables, deniedTables, writableTables, deniedFields, writeTools }, profile);
    if (!access.writableTables) {
      warnings.push(
        `Profile "${name}" can write ${profile.writableTables.join(", ")}, but none of them is in SN_WRITABLE_TABLES, so its generic write tools are not registered`,
      );
    }
  }

  return {
    baseUrl,
    authMode,
    serviceAuthHeader,
    serviceUser: authMode === "service" ? (snUser && !snToken ? snUser : "sn_token") : null,
    readOnly,
    allowedTables,
    deniedTables,
    writableTables,
    deniedFields,
    writeTools,
    rateLimitPerMinute: parseInteger("MCP_RATE_LIMIT", clean(env.MCP_RATE_LIMIT), 120, 0, 100_000),
    mcpToken,
    profiles,
    port: parseInteger("PORT", clean(env.PORT), 3000, 1, 65535),
    warnings,
  };
}
