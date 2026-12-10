export type AuthMode = "service" | "user";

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
  allowedTables: ReadonlySet<string> | null;
  /** Optional shared bearer token for /mcp (service mode only). */
  mcpToken: string | null;
  port: number;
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

  const tables = (env.SN_ALLOWED_TABLES ?? "")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  const port = Number(clean(env.PORT) ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`PORT "${env.PORT}" is invalid`);

  return {
    baseUrl,
    authMode,
    serviceAuthHeader,
    serviceUser: authMode === "service" ? (snUser && !snToken ? snUser : "sn_token") : null,
    readOnly: parseBool("SN_READ_ONLY", clean(env.SN_READ_ONLY), true),
    allowedTables: tables.length ? new Set(tables) : null,
    mcpToken,
    port,
  };
}
