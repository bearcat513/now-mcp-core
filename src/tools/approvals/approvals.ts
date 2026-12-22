import { z } from "zod";
import { display, raw, recordNumber, sysId, ToolInputError } from "../../helpers.ts";
import { READ, type RegisterTool, type ToolContext } from "../shared.ts";

export const APPROVAL_TABLE = "sysapproval_approver";

const MINE = "approver=javascript:gs.getUserID()";
const FIELDS = "sys_id,state,sys_created_on,due_date,source_table,sysapproval,sysapproval.number,sysapproval.short_description";

type Row = Record<string, unknown>;

/** One approval for the model. The item's description is only shown if its table is allowed. */
function summarize(ctx: ToolContext, r: Row) {
  const table = String(raw(r.source_table) ?? "");
  const number = display(r["sysapproval.number"]) || display(r.sysapproval) || undefined;
  return {
    approval_sys_id: raw(r.sys_id),
    state: raw(r.state),
    requested_on: display(r.sys_created_on),
    ...(display(r.due_date) ? { due: display(r.due_date) } : {}),
    item: {
      table: table || undefined,
      number,
      ...(table && ctx.policy.canRead(table) ? { short_description: display(r["sysapproval.short_description"]) } : {}),
    },
  };
}

export const registerMyApprovals: RegisterTool = (ctx) => {
  const { tool, sn } = ctx;
  tool(
    "sn_my_approvals",
    {
      title: "My pending approvals",
      description:
        "List approvals waiting for the current user (requested state), newest first. " +
        "Returns [{ approval_sys_id, state, requested_on, due?, item: { table, number, short_description? } }].",
      inputSchema: { limit: z.number().int().min(1).max(50).default(20) },
      annotations: READ,
    },
    async ({ limit }) => {
      const rows: Row[] = await sn(`/api/now/table/${APPROVAL_TABLE}`, {
        params: {
          sysparm_query: `${MINE}^state=requested^ORDERBYDESCsys_created_on`,
          sysparm_fields: FIELDS,
          sysparm_display_value: "all",
          sysparm_limit: limit,
        },
      });
      return rows.map((r) => summarize(ctx, r));
    },
  );
};

function registerDecision(ctx: ToolContext, decision: "approved" | "rejected") {
  const { tool, sn } = ctx;
  const verb = decision === "approved" ? "approve" : "reject";
  tool(
    `sn_${verb}`,
    {
      title: decision === "approved" ? "Approve" : "Reject",
      description:
        `${verb[0]!.toUpperCase()}${verb.slice(1)} one of the current user's pending approvals, identified by approval_sys_id ` +
        `(from sn_my_approvals) or by the item's number, e.g. RITM0010001 or CHG0030001. ` +
        (decision === "rejected" ? "A comment explaining why is required. " : "") +
        "Confirm the item and decision with the user before calling.",
      inputSchema: {
        approval_sys_id: sysId.optional(),
        number: recordNumber.optional().describe("Number of the item awaiting approval, e.g. RITM0010001"),
        comment: decision === "rejected" ? z.string().min(1).max(4000) : z.string().max(4000).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ approval_sys_id, number, comment }, call) => {
      if (Boolean(approval_sys_id) === Boolean(number)) {
        throw new ToolInputError("Pass exactly one of approval_sys_id or number.");
      }
      // Only the user's own pending approvals: the filter is part of the lookup, not a later check.
      const which = approval_sys_id ? `sys_id=${approval_sys_id}` : `sysapproval.number=${number}`;
      const rows: Row[] = await sn(`/api/now/table/${APPROVAL_TABLE}`, {
        params: { sysparm_query: `${MINE}^state=requested^${which}`, sysparm_fields: FIELDS, sysparm_display_value: "all", sysparm_limit: 5 },
      });
      if (!rows.length) {
        throw new ToolInputError(`No pending approval for the current user matches ${approval_sys_id ?? number}. Check sn_my_approvals.`);
      }
      if (rows.length > 1) {
        throw new ToolInputError(
          `${rows.length} pending approvals match ${number}; pass approval_sys_id instead: ${rows.map((r) => raw(r.sys_id)).join(", ")}`,
        );
      }
      const id = String(raw(rows[0]!.sys_id));
      call.audit({ sys_id: id, fields: comment ? ["state", "comments"] : ["state"] });
      await sn(`/api/now/table/${APPROVAL_TABLE}/${id}`, {
        method: "PATCH",
        body: { state: decision, ...(comment && { comments: comment }) },
        params: { sysparm_fields: "sys_id,state" },
      });
      return { ...summarize(ctx, rows[0]!), state: decision };
    },
  );
}

export const registerApprove: RegisterTool = (ctx) => registerDecision(ctx, "approved");
export const registerReject: RegisterTool = (ctx) => registerDecision(ctx, "rejected");
