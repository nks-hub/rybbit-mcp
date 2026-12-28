import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RybbitClient, unwrapRows, apiPath } from "../client.js";
import { jsonResult, output } from "../response.js";
import { analyticsInputSchema, filterSchema, paginationSchema, siteIdSchema } from "../schemas.js";

interface FunnelStep {
  value: string;
  type: "page" | "event";
  name?: string;
}

interface FunnelDefinition {
  id: string | number;
  name: string;
  steps: FunnelStep[];
  [key: string]: unknown;
}

// Output schemas
const funnelStepShape = z
  .object({
    value: z.string().optional(),
    type: z.enum(["page", "event"]).optional(),
    name: z.string().optional(),
  })
  .passthrough();

const listFunnelsOutput = {
  data: z
    .array(
      z
        .object({
          id: z.union([z.string(), z.number()]).optional(),
          name: z.string().optional(),
          steps: z.array(funnelStepShape).optional(),
        })
        .passthrough()
    )
    .describe("Saved funnels"),
};

const analyzeFunnelOutput = {
  data: z
    .array(
      z
        .object({
          step_number: z.number().nullish(),
          step_name: z.string().nullish(),
          sessions: z.number().nullish(),
          visitors: z.number().nullish(),
          conversion_rate: z.number().nullish().describe("Percent of the first step; null when nobody entered the funnel"),
          dropoff_rate: z.number().nullish().describe("Percent lost since the previous step"),
        })
        .passthrough()
    )
    .describe("One row per funnel step, in order"),
};

const funnelStepSessionsOutput = {
  data: z.array(z.record(z.string(), z.unknown())).optional().describe("Sessions for the step"),
};

const createFunnelOutput = {
  success: z.boolean().optional(),
  funnelId: z.union([z.string(), z.number()]).optional().describe("ID of the saved funnel"),
};

const deleteFunnelOutput = {
  success: z.boolean().optional(),
  message: z.string().optional(),
};

export function registerFunnelsTools(
  server: McpServer,
  client: RybbitClient
): void {
  server.registerTool(
    "rybbit_list_funnels",
    {
      title: "List Funnels",
      description:
        "List all saved funnels for a site with their step definitions.",
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      inputSchema: {
        siteId: siteIdSchema,
      },
      outputSchema: output(listFunnelsOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Listing funnels…",
        "openai/toolInvocation/invoked": "Funnels loaded",
      },
    },
    async (args) => {
      try {
        const { siteId } = args as { siteId: string };

        const data = await client.get<FunnelDefinition[]>(
          apiPath`/sites/${siteId}/funnels`
        );
        const { rows, totalCount } = unwrapRows(data);
        const wrapped = { data: rows, ...(totalCount !== undefined ? { totalCount } : {}) };
        return jsonResult(wrapped);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Error: ${message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "rybbit_analyze_funnel",
    {
      title: "Analyze Funnel",
      description:
        "Analyze a custom funnel by defining steps (page visits or events). Returns one row per step with sessions, visitors, conversion_rate and dropoff_rate.",
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      inputSchema: {
        siteId: siteIdSchema,
        startDate: z
          .string()
          .optional()
          .describe("Start date (YYYY-MM-DD)"),
        endDate: z
          .string()
          .optional()
          .describe("End date (YYYY-MM-DD)"),
        timeZone: z
          .string()
          .optional()
          .describe("IANA timezone (default UTC)"),
        filters: z
          .array(filterSchema)
          .optional()
          .describe("Filters to apply"),
        pastMinutesStart: z
          .number()
          .optional()
          .describe("Minutes ago start"),
        pastMinutesEnd: z
          .number()
          .optional()
          .describe("Minutes ago end"),
        steps: z
          .array(
            z.object({
              value: z.string().describe("Page path or event name"),
              type: z.enum(["page", "event"]).describe("Step type"),
              name: z
                .string()
                .optional()
                .describe("Display name for the step"),
            })
          )
          .min(2)
          .describe("Funnel steps to analyze (minimum 2)"),
      },
      outputSchema: output(analyzeFunnelOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Analyzing funnel…",
        "openai/toolInvocation/invoked": "Funnel analyzed",
      },
    },
    async (args) => {
      try {
        const { siteId, steps, ...rest } = args as {
          siteId: string;
          steps: FunnelStep[];
          startDate?: string;
          endDate?: string;
          timeZone?: string;
          filters?: Array<{
            parameter: string;
            type: string;
            value: (string | number)[];
          }>;
          pastMinutesStart?: number;
          pastMinutesEnd?: number;
        };

        const params = client.buildAnalyticsParams(rest);

        const data = await client.post<unknown>(
          apiPath`/sites/${siteId}/funnels/analyze`,
          { steps },
          params
        );
        return jsonResult({ data: unwrapRows(data).rows });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Error: ${message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "rybbit_get_funnel_step_sessions",
    {
      title: "Funnel Step Sessions",
      description:
        "Get the sessions that reached (or dropped off at) a specific funnel step. Useful for drilling into why users drop off at a particular funnel step.",
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      inputSchema: {
        siteId: siteIdSchema,
        stepNumber: z
          .number()
          .int()
          .min(1)
          .describe("The funnel step number to get sessions for (1-indexed)"),
        mode: z
          .enum(["reached", "dropped"])
          .describe("'reached' = sessions that made it to this step, 'dropped' = sessions that dropped off at this step"),
        startDate: z
          .string()
          .optional()
          .describe("Start date (YYYY-MM-DD)"),
        endDate: z
          .string()
          .optional()
          .describe("End date (YYYY-MM-DD)"),
        timeZone: z
          .string()
          .optional()
          .describe("IANA timezone (default UTC)"),
        filters: z
          .array(filterSchema)
          .optional()
          .describe("Filters to apply"),
        pastMinutesStart: z
          .number()
          .optional()
          .describe("Minutes ago start"),
        pastMinutesEnd: z
          .number()
          .optional()
          .describe("Minutes ago end"),
        steps: z
          .array(
            z.object({
              value: z.string().describe("Page path or event name"),
              type: z.enum(["page", "event"]).describe("Step type"),
              name: z
                .string()
                .optional()
                .describe("Display name for the step"),
            })
          )
          .min(2)
          .describe("The funnel steps definition (same as used in rybbit_analyze_funnel)"),
        ...paginationSchema(10),
      },
      outputSchema: output(funnelStepSessionsOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Loading step sessions…",
        "openai/toolInvocation/invoked": "Sessions loaded",
      },
    },
    async (args) => {
      try {
        const { siteId, stepNumber, mode, steps, ...rest } = args as {
          siteId: string;
          stepNumber: number;
          mode: "reached" | "dropped";
          steps: FunnelStep[];
          startDate?: string;
          endDate?: string;
          timeZone?: string;
          filters?: Array<{
            parameter: string;
            type: string;
            value: (string | number)[];
          }>;
          pastMinutesStart?: number;
          pastMinutesEnd?: number;
          page?: number;
          limit?: number;
        };

        const params = client.buildAnalyticsParams(rest);
        params.mode = mode;

        const data = await client.post(
          apiPath`/sites/${siteId}/funnels/${stepNumber}/sessions`,
          { steps },
          params
        );
        const wrapped = Array.isArray(data) ? { data } : (data as Record<string, unknown>);
        return jsonResult(wrapped);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Error: ${message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "rybbit_create_funnel",
    {
      title: "Create Funnel",
      description:
        "Save a new named funnel definition. Steps are evaluated in order. Pass an existing funnel report ID to overwrite that funnel instead of creating a new one.",
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
        destructiveHint: false,
      },
      inputSchema: {
        siteId: siteIdSchema,
        name: z.string().min(1).describe("Funnel display name"),
        steps: z
          .array(
            z.object({
              value: z.string().describe("Page path or event name"),
              type: z.enum(["page", "event"]).describe("Step type"),
              name: z.string().optional().describe("Display name for the step"),
            })
          )
          .min(2)
          .describe("Funnel steps in order (minimum 2)"),
        reportId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional existing funnel report ID to overwrite (instead of creating a new one)"),
      },
      outputSchema: output(createFunnelOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Saving funnel…",
        "openai/toolInvocation/invoked": "Funnel saved",
      },
    },
    async (args) => {
      try {
        const { siteId, ...body } = args as {
          siteId: string;
          name: string;
          steps: FunnelStep[];
          reportId?: number;
        };

        const data = await client.post(apiPath`/sites/${siteId}/funnels`, body);
        const wrapped = (data && typeof data === "object" && !Array.isArray(data))
          ? (data as Record<string, unknown>)
          : { data };
        return jsonResult(wrapped);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Error: ${message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "rybbit_delete_funnel",
    {
      title: "Delete Funnel",
      description: "Permanently delete a saved funnel. This action cannot be undone.",
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
        destructiveHint: true,
      },
      inputSchema: {
        siteId: siteIdSchema,
        funnelId: z
          .union([z.string(), z.number()])
          .describe("Funnel ID to delete (from rybbit_list_funnels)"),
      },
      outputSchema: output(deleteFunnelOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Deleting funnel…",
        "openai/toolInvocation/invoked": "Funnel deleted",
      },
    },
    async (args) => {
      try {
        const { siteId, funnelId } = args as { siteId: string; funnelId: string | number };
        const data = await client.delete(apiPath`/sites/${siteId}/funnels/${funnelId}`);
        const wrapped = (data && typeof data === "object" && !Array.isArray(data))
          ? (data as Record<string, unknown>)
          : { success: true };
        return jsonResult(wrapped);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Error: ${message}` }],
          isError: true,
        };
      }
    }
  );
}
