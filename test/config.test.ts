import { describe, expect, test } from "bun:test";
import { loadConfig, resolveBaseUrl } from "../src/config.ts";

const base = { SN_INSTANCE: "dev12345", SN_USER: "mcp", SN_PASSWORD: "pw" };

describe("resolveBaseUrl", () => {
  test("expands an instance name", () => {
    expect(resolveBaseUrl("dev12345")).toBe("https://dev12345.service-now.com");
  });
  test("accepts a URL and strips trailing slashes and paths", () => {
    expect(resolveBaseUrl("https://contoso.service-now.com/")).toBe("https://contoso.service-now.com");
  });
  test("rejects plain http and junk", () => {
    expect(() => resolveBaseUrl("http://contoso.service-now.com")).toThrow(/https/);
    expect(() => resolveBaseUrl("dev 123/../x")).toThrow();
  });
});

describe("loadConfig", () => {
  test("defaults: service mode, read-only, all tables, port 3000", () => {
    const c = loadConfig(base);
    expect(c.authMode).toBe("service");
    expect(c.readOnly).toBe(true);
    expect(c.allowedTables).toBeNull();
    expect(c.port).toBe(3000);
    expect(c.serviceAuthHeader).toBe(`Basic ${btoa("mcp:pw")}`);
    expect(c.serviceUser).toBe("mcp");
  });

  test("requires SN_INSTANCE", () => {
    expect(() => loadConfig({ SN_USER: "a", SN_PASSWORD: "b" })).toThrow(/SN_INSTANCE/);
  });

  test("service mode requires credentials", () => {
    expect(() => loadConfig({ SN_INSTANCE: "dev1" })).toThrow(/SN_USER\/SN_PASSWORD or SN_TOKEN/);
  });

  test("SN_TOKEN takes precedence over basic auth", () => {
    const c = loadConfig({ ...base, SN_TOKEN: "abc" });
    expect(c.serviceAuthHeader).toBe("Bearer abc");
  });

  test("user mode needs no credentials and refuses MCP_TOKEN", () => {
    const c = loadConfig({ SN_INSTANCE: "dev1", SN_AUTH_MODE: "user" });
    expect(c.serviceAuthHeader).toBeNull();
    expect(() => loadConfig({ SN_INSTANCE: "dev1", SN_AUTH_MODE: "user", MCP_TOKEN: "x" })).toThrow(/MCP_TOKEN/);
  });

  test("rejects an unknown auth mode", () => {
    expect(() => loadConfig({ ...base, SN_AUTH_MODE: "oauth" })).toThrow(/SN_AUTH_MODE/);
  });

  test("parses SN_READ_ONLY strictly", () => {
    expect(loadConfig({ ...base, SN_READ_ONLY: "false" }).readOnly).toBe(false);
    expect(loadConfig({ ...base, SN_READ_ONLY: "TRUE" }).readOnly).toBe(true);
    expect(() => loadConfig({ ...base, SN_READ_ONLY: "nope" })).toThrow(/SN_READ_ONLY/);
  });

  test("parses the table allowlist", () => {
    const c = loadConfig({ ...base, SN_ALLOWED_TABLES: " incident, KB_Knowledge ,," });
    expect([...c.allowedTables!]).toEqual(["incident", "kb_knowledge"]);
  });

  test("validates PORT", () => {
    expect(loadConfig({ ...base, PORT: "8080" }).port).toBe(8080);
    expect(() => loadConfig({ ...base, PORT: "abc" })).toThrow(/PORT/);
  });
});
