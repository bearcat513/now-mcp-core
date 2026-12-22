import { z } from "zod";
import { recordNumber, sysId, tableName, ToolInputError, truncateValues } from "../../helpers.ts";
import { ServiceNowError } from "../../servicenow.ts";
import { READ, resolveTarget, type RegisterTool, type ToolContext } from "../shared.ts";

const ELEMENTS = { comments: "comment", work_notes: "work_note" } as const;
type Element = keyof typeof ELEMENTS;

const target = {
  table: tableName.optional().describe("Table name, e.g. incident. Required with sys_id; inferred from a number."),
  sys_id: sysId.optional(),
  number: recordNumber.optional(),
};

/** The journal fields of `table` the caller may see, after SN_DENIED_FIELDS. */
async function visibleElements(ctx: ToolContext, table: string, wanted: Element[]): Promise<Element[]> {
  const out: Element[] = [];
  for (const e of wanted) if (!(await ctx.policy.isFieldDenied(table, e))) out.push(e);
  return out;
}

export const registerGetJournal: RegisterTool = (ctx) => {
  const { tool, sn } = ctx;
  tool(
    "sn_get_journal",
    {
      title: "Get comments and work notes",
      description:
        "Get a record's comments (customer-visible) and work notes (internal), newest first. Identify the record by number " +
        "(e.g. INC0010023) or by table + sys_id. Returns { table, sys_id, number, entries: [{ type, at, by, text }] }.",
      inputSchema: {
        ...target,
        type: z.enum(["all", "comments", "work_notes"]).default("all"),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: READ,
    },
    async ({ table, sys_id, number, type, limit }) => {
      const rec = await resolveTarget(ctx, { table, sys_id, number });
      const elements = await visibleElements(ctx, rec.table, type === "all" ? ["comments", "work_notes"] : [type]);
      if (!elements.length) throw new ToolInputError("Those journal fields are blocked by SN_DENIED_FIELDS.");

      try {
        const rows: Array<Record<string, string>> = await sn("/api/now/table/sys_journal_field", {
          params: {
            sysparm_query: `element_id=${rec.sys_id}^elementIN${elements.join(",")}^ORDERBYDESCsys_created_on`,
            sysparm_fields: "element,value,sys_created_by,sys_created_on",
            sysparm_limit: limit,
          },
        });
        const entries = rows.map((r) => ({
          type: ELEMENTS[r.element as Element] ?? r.element,
          at: r.sys_created_on,
          by: r.sys_created_by,
          text: r.value,
        }));
        return truncateValues({ ...rec, entries }, 4000);
      } catch (err) {
        if (!(err instanceof ServiceNowError && err.status === 403)) throw err;
        // Some instances don't let users read sys_journal_field directly; the record's journal fields
        // give the same history as formatted text.
        const record = await sn<Record<string, string>>(`/api/now/table/${rec.table}/${rec.sys_id}`, {
          params: { sysparm_fields: elements.join(","), sysparm_display_value: "true" },
        });
        return truncateValues({ ...rec, format: "text", ...record }, 8000);
      }
    },
  );
};

function registerAdd(ctx: ToolContext, name: string, element: Element, title: string, description: string) {
  const { tool, sn, meta, policy } = ctx;
  tool(
    name,
    {
      title,
      description,
      inputSchema: { ...target, text: z.string().min(1).max(4000) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ table, sys_id, number, text }, call) => {
      const rec = await resolveTarget(ctx, { table, sys_id, number });
      if (!(await meta.hierarchy(rec.table)).includes("task")) {
        throw new ToolInputError(`${rec.table} is not a task table, so it has no ${element}.`);
      }
      if (await policy.isFieldDenied(rec.table, element)) {
        throw new ToolInputError(`${rec.table}.${element} is blocked by SN_DENIED_FIELDS.`);
      }
      call.audit({ sys_id: rec.sys_id, fields: [element] });
      const updated = await sn<Record<string, string>>(`/api/now/table/${rec.table}/${rec.sys_id}`, {
        method: "PATCH",
        body: { [element]: text },
        params: { sysparm_fields: "sys_id,number" },
      });
      return { table: rec.table, sys_id: rec.sys_id, number: updated?.number ?? rec.number, added: ELEMENTS[element] };
    },
  );
}

export const registerAddComment: RegisterTool = (ctx) =>
  registerAdd(
    ctx,
    "sn_add_comment",
    "comments",
    "Add a comment",
    "Add a customer-visible comment to a task record (incident, request item, change, ...). The caller of the record sees it. " +
      "Show the user the exact text and get their confirmation before calling. For internal notes use sn_add_work_note.",
  );

export const registerAddWorkNote: RegisterTool = (ctx) =>
  registerAdd(
    ctx,
    "sn_add_work_note",
    "work_notes",
    "Add a work note",
    "Add an internal work note (not visible to the caller) to a task record. Show the user the exact text and get their " +
      "confirmation before calling.",
  );
