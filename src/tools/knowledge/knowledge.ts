import { z } from "zod";
import { ServiceNowError } from "../../servicenow.ts";
import { READ, type RegisterTool } from "../shared.ts";

export const KB_TABLE = "kb_knowledge";

const plain = (html: unknown, max = 300) => {
  const text = String(html ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

export const registerSearchKnowledge: RegisterTool = ({ tool, sn, config }) => {
  const link = (number: string) => `${config.baseUrl}/kb_view.do?sysparm_article=${encodeURIComponent(number)}`;

  tool(
    "sn_search_knowledge",
    {
      title: "Search knowledge articles",
      description:
        'Search published knowledge articles by keywords, best match first. Use this for "how do I…" questions. ' +
        "Returns { source, articles: [{ number, title, snippet, sys_id, link }] }. Read a full article with " +
        'sn_get_record (number, fields ["short_description","text"]).',
      inputSchema: {
        query: z
          .string()
          .min(2)
          .max(200)
          .regex(/^[^^\n\r]+$/, "must not contain ^ or newlines")
          .describe("Keywords, e.g. reset VPN password"),
        limit: z.number().int().min(1).max(20).default(5),
      },
      annotations: READ,
    },
    async ({ query, limit }) => {
      // The Knowledge API ranks by relevance and applies knowledge-base user criteria.
      try {
        const result: any = await sn("/api/sn_km_api/knowledge/articles", {
          params: { query, limit, fields: "short_description,number" },
        });
        const articles = (result?.articles ?? []).map((a: any) => {
          const number = a.number ?? a.fields?.number?.value ?? "";
          return {
            number,
            title: a.title ?? a.fields?.short_description?.value ?? "",
            snippet: plain(a.snippet),
            sys_id: a.id,
            link: number ? link(number) : undefined,
          };
        });
        return { source: "knowledge_api", articles };
      } catch (err) {
        // Fall back to a text search on the table when the API is missing (plugin off) or refuses.
        const fallback = err instanceof ServiceNowError && [400, 403, 404].includes(err.status);
        if (!fallback) throw err;
      }

      const rows: Array<Record<string, string>> = await sn(`/api/now/table/${KB_TABLE}`, {
        params: {
          sysparm_query: `123TEXTQUERY321=${query}^workflow_state=published^active=true`,
          sysparm_fields: "sys_id,number,short_description,text",
          sysparm_display_value: "true",
          sysparm_limit: limit,
        },
      });
      return {
        source: "table",
        articles: rows.map((r) => ({
          number: r.number,
          title: r.short_description,
          snippet: plain(r.text),
          sys_id: r.sys_id,
          link: r.number ? link(r.number) : undefined,
        })),
      };
    },
  );
};
