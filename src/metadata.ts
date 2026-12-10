import { TtlCache } from "./cache.ts";
import { tableHierarchy } from "./helpers.ts";
import type { SnClient } from "./servicenow.ts";

export interface FieldInfo {
  name: string;
  label: string;
  type: string;
  reference?: string;
  mandatory: boolean;
  read_only: boolean;
  /** The table in the hierarchy whose dictionary entry wins. */
  definedOn: string;
}

export interface TableFields {
  table: string;
  hierarchy: string[];
  fields: Map<string, FieldInfo>;
  /** True when the dictionary query hit its row cap, so some fields may be missing. */
  truncated: boolean;
}

type DictRow = {
  name: string;
  element: string;
  column_label: string;
  "internal_type.name": string;
  "reference.name": string;
  mandatory: string;
  read_only: string;
};

const DICT_LIMIT = 2000;

/** Well-known number prefixes, used when sys_number can't be read. */
export const KNOWN_PREFIXES: Record<string, string> = {
  INC: "incident",
  CHG: "change_request",
  CTASK: "change_task",
  PRB: "problem",
  PTASK: "problem_task",
  REQ: "sc_request",
  RITM: "sc_req_item",
  SCTASK: "sc_task",
  TASK: "task",
  KB: "kb_knowledge",
};

/**
 * Cached ServiceNow metadata lookups. `namespace` separates callers (one per user token in user mode),
 * so a user never sees metadata that was fetched with someone else's rights.
 */
export function makeMetadata(sn: SnClient, cache = new TtlCache(), namespace = "") {
  const key = (k: string) => `${namespace}|${k}`;

  const hierarchy = (table: string) => cache.get(key(`hierarchy:${table}`), () => tableHierarchy(sn, table));

  const fields = (table: string) =>
    cache.get<TableFields>(key(`fields:${table}`), async () => {
      const chain = await hierarchy(table);
      const rows: DictRow[] = await sn("/api/now/table/sys_dictionary", {
        params: {
          sysparm_query: `nameIN${chain.join(",")}^elementISNOTEMPTY^internal_type!=collection`,
          sysparm_fields: "name,element,column_label,internal_type.name,reference.name,mandatory,read_only",
          sysparm_limit: DICT_LIMIT,
        },
      });
      // A field defined on a child table overrides the parent's definition.
      const rank = (t: string) => chain.indexOf(t);
      const sorted = [...rows].sort((a, b) => rank(a.name) - rank(b.name));
      const map = new Map<string, FieldInfo>();
      for (const r of sorted) {
        if (map.has(r.element)) continue;
        map.set(r.element, {
          name: r.element,
          label: r.column_label,
          type: r["internal_type.name"],
          ...(r["reference.name"] && { reference: r["reference.name"] }),
          mandatory: r.mandatory === "true",
          read_only: r.read_only === "true",
          definedOn: r.name,
        });
      }
      return { table, hierarchy: chain, fields: map, truncated: rows.length >= DICT_LIMIT };
    });

  /** The current user's preferred language, "en" when unknown. */
  const userLanguage = () =>
    cache.get(key("language"), async () => {
      try {
        const [u] = await sn<Array<{ preferred_language?: string }>>("/api/now/table/sys_user", {
          params: {
            sysparm_query: "sys_id=javascript:gs.getUserID()",
            sysparm_fields: "preferred_language",
            sysparm_limit: 1,
          },
        });
        return u?.preferred_language || "en";
      } catch {
        return "en";
      }
    });

  /** Tables whose records use a number prefix such as INC, from sys_number with a built-in fallback. */
  const tablesForPrefix = (prefix: string) =>
    cache.get(key(`prefix:${prefix}`), async () => {
      let tables: string[] = [];
      try {
        const rows = await sn<Array<{ category?: string }>>("/api/now/table/sys_number", {
          params: { sysparm_query: `prefix=${prefix}`, sysparm_fields: "category", sysparm_limit: 10 },
        });
        tables = [...new Set(rows.map((r) => r.category).filter((c): c is string => Boolean(c)))];
      } catch {}
      if (!tables.length && KNOWN_PREFIXES[prefix]) tables = [KNOWN_PREFIXES[prefix]];
      return tables;
    });

  return { hierarchy, fields, userLanguage, tablesForPrefix };
}

export type Metadata = ReturnType<typeof makeMetadata>;
