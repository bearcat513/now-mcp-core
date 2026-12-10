/** Table-name patterns used by SN_ALLOWED_TABLES, SN_DENIED_TABLES, SN_WRITABLE_TABLES and SN_DENIED_FIELDS. */

const TABLE_ENTRY = /^(?:\*|[a-z0-9_]+\*?)$/;
const FIELD_ENTRY = /^(\*|[a-z0-9_]+\*?)\.([a-z0-9_]+)$/;

export interface TablePatterns {
  /** The entries as configured, e.g. ["incident", "cmdb_ci_*"]. */
  readonly entries: readonly string[];
  readonly exact: ReadonlySet<string>;
  /** Prefixes from entries ending in `*` ("" for a bare `*`). */
  readonly prefixes: readonly string[];
  matches(table: string): boolean;
}

export function tablePatterns(entries: readonly string[]): TablePatterns {
  const exact = new Set(entries.filter((e) => !e.endsWith("*")));
  const prefixes = entries.filter((e) => e.endsWith("*")).map((e) => e.slice(0, -1));
  return {
    entries,
    exact,
    prefixes,
    matches: (table) => exact.has(table) || prefixes.some((p) => table.startsWith(p)),
  };
}

const splitList = (raw: string | undefined) => [
  ...new Set(
    (raw ?? "")
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean),
  ),
];

/** Parses "incident, cmdb_ci_*" into patterns; null when the list is empty. */
export function parseTablePatterns(varName: string, raw: string | undefined): TablePatterns | null {
  const entries = splitList(raw);
  if (!entries.length) return null;
  for (const e of entries) {
    if (!TABLE_ENTRY.test(e)) throw new Error(`${varName}: "${e}" is not a table name or a prefix pattern like cmdb_ci_*`);
  }
  return tablePatterns(entries);
}

export interface FieldRule {
  /** As configured, e.g. "sys_user.mobile_phone" or "*.u_ssn". */
  readonly source: string;
  readonly table: TablePatterns;
  readonly field: string;
}

/** Parses "sys_user.mobile_phone, *.u_ssn" into field rules. */
export function parseFieldRules(varName: string, raw: string | undefined): FieldRule[] {
  return splitList(raw).map((source) => {
    const m = FIELD_ENTRY.exec(source);
    if (!m) throw new Error(`${varName}: "${source}" must look like table.field, cmdb_ci_*.field or *.field`);
    return { source, table: tablePatterns([m[1]!]), field: m[2]! };
  });
}
