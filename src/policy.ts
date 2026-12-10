import { ToolInputError } from "./helpers.ts";
import type { Metadata } from "./metadata.ts";
import type { FieldRule, TablePatterns } from "./patterns.ts";

export interface PolicyConfig {
  /** null = every table. */
  allowedTables: TablePatterns | null;
  deniedTables: TablePatterns | null;
  /** null = no table is writable through the generic write tools. */
  writableTables: TablePatterns | null;
  deniedFields: readonly FieldRule[];
}

// ---------------------------------------------------------------------------
// javascript: in encoded queries

const JS_ARG = String.raw`(?:-?\d{1,6}|'[0-9a-z:\- ]{0,20}')`;
const JS_ARGS = String.raw`\(\s*(?:${JS_ARG}(?:\s*,\s*${JS_ARG})*)?\s*\)`;
const JS_ALLOWED = new RegExp(
  "^(?:" +
    [
      String.raw`gs\.(?:getUserID|getUserName|beginningOf[A-Za-z0-9]+|endOf[A-Za-z0-9]+|(?:days|hours|minutes|months|quarters|years)Ago(?:Start|End)?|dateGenerate)${JS_ARGS}`,
      String.raw`gs\.getUser\(\)\.(?:getMyGroups|getID)\(\)`,
      String.raw`getMyGroups\(\)`,
      String.raw`getMyAssignmentGroups\(\)`,
    ].join("|") +
    String.raw`)\s*;?$`,
);

export const ALLOWED_JAVASCRIPT_HELP =
  "gs.getUserID(), gs.getUserName(), gs.getUser().getMyGroups(), getMyGroups(), gs.beginningOfToday() and the other " +
  "gs.beginningOf…()/gs.endOf…() helpers, gs.daysAgo(n), gs.daysAgoStart(n), gs.daysAgoEnd(n), gs.hoursAgo(n), " +
  "gs.monthsAgo(n), gs.yearsAgo(n) and gs.dateGenerate('yyyy-mm-dd','hh:mm:ss')";

/** Rejects any javascript: expression in an encoded query that isn't a known date or current-user helper. */
export function assertSafeJavascript(query: string) {
  const re = /javascript:/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query))) {
    const rest = query.slice(m.index + m[0].length);
    const expr = /^[^@^]*/.exec(rest)![0];
    // `^^` is an escaped caret inside a value, so the expression would continue past it.
    if (rest.slice(expr.length).startsWith("^^") || !JS_ALLOWED.test(expr.trim())) {
      throw new ToolInputError(
        `javascript:${expr.slice(0, 80)} is not allowed in queries. Allowed expressions: ${ALLOWED_JAVASCRIPT_HELP}.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Encoded query parsing

/**
 * Lists the field names (including dot-walked paths) an encoded query refers to.
 * Field names are lowercase and operators are uppercase or symbols, which makes the split reliable.
 */
export function queryFields(query: string): { fields: string[]; relatedListQuery: boolean } {
  const fields = new Set<string>();
  let relatedListQuery = false;
  for (let token of query.replaceAll("^^", "\u0000").split("^")) {
    if (token.startsWith("RLQUERY") || token.startsWith("ENDRLQUERY")) {
      relatedListQuery = true;
      continue;
    }
    const order = /^(?:ORDERBYDESC|ORDERBY|GROUPBY)([a-z0-9_.]+)/.exec(token);
    if (order) {
      fields.add(order[1]!);
      continue;
    }
    token = token.replace(/^(?:NQ|OR)/, "");
    if (/^(?:123TEXTQUERY321|IR_)/.test(token)) continue;
    const cond = /^([a-z0-9_]+(?:\.[a-z0-9_]+)*)(.*)$/s.exec(token);
    if (!cond) continue;
    fields.add(cond[1]!);
    // Operators that compare against another field carry a field name as their value.
    const other = /^(?:N?SAMEAS|GT_FIELD|LT_FIELD|GT_OR_EQUALS_FIELD|LT_OR_EQUALS_FIELD)([a-z0-9_.]+)/.exec(cond[2]!);
    if (other) fields.add(other[1]!);
  }
  return { fields: [...fields], relatedListQuery };
}

// ---------------------------------------------------------------------------

/** Table, field and query checks for one request. */
export function makePolicy(config: PolicyConfig, meta: Pick<Metadata, "hierarchy" | "fields">) {
  /** True when any table or field restriction is configured, so field paths need checking. */
  const restricted = Boolean(config.allowedTables || config.deniedTables || config.deniedFields.length);

  const canRead = (table: string) =>
    (config.allowedTables === null || config.allowedTables.matches(table)) && !config.deniedTables?.matches(table);

  const canWrite = (table: string) => canRead(table) && Boolean(config.writableTables?.matches(table));

  function assertRead(table: string) {
    if (canRead(table)) return;
    const allowed = config.allowedTables ? ` Allowed tables: ${config.allowedTables.entries.join(", ")}` : "";
    throw new ToolInputError(`Table "${table}" is not allowed.${allowed}`);
  }

  function assertWrite(table: string) {
    assertRead(table);
    if (!canWrite(table)) {
      const writable = config.writableTables?.entries.join(", ") || "none";
      throw new ToolInputError(`Table "${table}" is not writable. Writable tables: ${writable}`);
    }
  }

  async function isFieldDenied(table: string, field: string): Promise<boolean> {
    const rules = config.deniedFields.filter((r) => r.field === field);
    if (!rules.length) return false;
    if (rules.some((r) => r.table.matches(table))) return true;
    // A rule on a parent table (e.g. task.work_notes) also covers its children (incident).
    const chain = await meta.hierarchy(table);
    return rules.some((r) => chain.some((t) => r.table.matches(t)));
  }

  /** Checks one field path: denied fields at every hop, and that each dot-walk lands on an allowed table. */
  async function assertFieldPath(table: string, path: string) {
    const segments = path.split(".");
    let current = table;
    for (const [i, seg] of segments.entries()) {
      if (await isFieldDenied(current, seg)) {
        throw new ToolInputError(`Field "${path}" is not allowed (${current}.${seg} is blocked by SN_DENIED_FIELDS).`);
      }
      if (i === segments.length - 1) break;

      let info;
      try {
        info = (await meta.fields(current)).fields.get(seg);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        throw new ToolInputError(`Can't check the dot-walked field "${path}" (${why}). Use fields without dots instead.`);
      }
      if (!info) {
        throw new ToolInputError(`"${seg}" is not a field on ${current} (in "${path}"). Check names with sn_describe_table.`);
      }
      if (!info.reference || info.type === "glide_list") {
        throw new ToolInputError(`"${seg}" on ${current} is not a reference field, so "${path}" can't dot-walk through it.`);
      }
      if (!canRead(info.reference)) {
        throw new ToolInputError(`"${path}" dot-walks into table "${info.reference}", which is not allowed.`);
      }
      current = info.reference;
    }
  }

  async function assertFields(table: string, paths: readonly string[] | undefined) {
    if (!restricted || !paths?.length) return;
    for (const p of new Set(paths)) await assertFieldPath(table, p);
  }

  async function assertQuery(table: string, query: string | undefined) {
    if (!query) return;
    assertSafeJavascript(query);
    if (!restricted) return;
    const { fields, relatedListQuery } = queryFields(query);
    if (relatedListQuery) {
      throw new ToolInputError("Related-list conditions (RLQUERY) are not supported while table restrictions are configured.");
    }
    await assertFields(table, fields);
  }

  /** Drops plain (non-dotted) field names that are denied. */
  async function allowedFields(table: string, fields: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    for (const f of fields) if (f.includes(".") || !(await isFieldDenied(table, f))) out.push(f);
    return out;
  }

  /** Removes denied top-level fields from records, e.g. when ServiceNow returns more than was asked for. */
  async function stripDenied<T>(table: string, records: T[]): Promise<T[]> {
    if (!config.deniedFields.length) return records;
    const keys = new Set<string>();
    for (const r of records) if (r && typeof r === "object") for (const k of Object.keys(r)) keys.add(k);
    const denied = new Set<string>();
    for (const k of keys) if (!k.includes(".") && (await isFieldDenied(table, k))) denied.add(k);
    if (!denied.size) return records;
    return records.map((r) => {
      if (!r || typeof r !== "object") return r;
      const copy: Record<string, unknown> = { ...(r as Record<string, unknown>) };
      for (const k of denied) delete copy[k];
      return copy as T;
    });
  }

  return { restricted, canRead, canWrite, assertRead, assertWrite, isFieldDenied, assertFields, assertQuery, allowedFields, stripDenied };
}

export type Policy = ReturnType<typeof makePolicy>;
