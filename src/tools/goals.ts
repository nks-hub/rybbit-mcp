import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RybbitClient, unwrapRows, apiPath } from "../client.js";
import { jsonResult, output } from "../response.js";
import { filterSchema, paginationSchema, siteIdSchema } from "../schemas.js";

// Output schemas
const goalShape = z
  .object({
    goalId: z.number().nullish(),
    name: z.string().nullish(),
    goalType: z.string().nullish().describe("path or event"),
    config: z.record(z.string(), z.unknown()).nullish(),
    total_conversions: z.number().nullish(),
    total_sessions: z.number().nullish(),
    conversion_rate: z.number().nullish(),
  })
  .passthrough();

const listGoalsOutput = {
  data: z.array(goalShape).describe("Goals with conversion metrics"),
  totalCount: z.number().optional().describe("Goals on the site, across all pages"),
};

const goalSessionsOutput = {
  data: z.array(z.record(z.string(), z.unknown())).optional().describe("Sessions that hit the goal"),
};

const goalMutationOutput = {
  success: z.boolean().optional(),
  goalId: z.number().optional(),
  message: z.string().optional(),
};

export function registerGoalsTools(
  server: McpServer,
  client: RybbitClient
): void {
  server.registerTool(
    "rybbit_list_goals",
    {
      title: "List Goals",
      description:
        "List the goals of a site with their conversion metrics and configuration, 25 per page (the server allows at most 100); `totalCount` says how many there are.",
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
        ...paginationSchema(25),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(25)
          .describe("Rows per page; the server maximum is 100"),
      },
      outputSchema: output(listGoalsOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Listing goals…",
        "openai/toolInvocation/invoked": "Goals loaded",
      },
    },
    async (args) => {
      try {
        const { siteId, page, limit, ...rest } = args;

        const params = client.buildAnalyticsParams(rest);
        params.page = page;
        // The goals endpoint pages 10 at a time by default.
        params.page_size = limit;

        const data = await client.get<{ meta?: { total?: number } }>(
          apiPath`/sites/${siteId}/goals`,
          params
        );
        return jsonResult({ data: unwrapRows(data).rows, totalCount: data?.meta?.total });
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
    "rybbit_get_goal_sessions",
    {
      title: "Goal Sessions",
      description:
        "Get sessions that completed a specific goal. Useful for analyzing which users and sessions triggered goal conversions.",
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      inputSchema: {
        siteId: siteIdSchema,
        goalId: z
          .string()
          .describe("Goal ID to get sessions for. Use rybbit_list_goals to find goal IDs."),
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
        ...paginationSchema(10),
      },
      outputSchema: output(goalSessionsOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Loading sessions…",
        "openai/toolInvocation/invoked": "Sessions loaded",
      },
    },
    async (args) => {
      try {
        const { siteId, goalId, ...rest } = args as {
          siteId: string;
          goalId: string;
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

        const data = await client.get(
          apiPath`/sites/${siteId}/goals/${goalId}/sessions`,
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

  // Shared schema for goal config payload
  const goalConfigSchema = z
    .object({
      pathPattern: z
        .string()
        .optional()
        .describe("Path pattern (required when goalType='path'). Supports wildcards like /products/*"),
      eventName: z
        .string()
        .optional()
        .describe("Event name (required when goalType='event')"),
      eventPropertyKey: z
        .string()
        .optional()
        .describe("Event property key to match (optional, must be paired with eventPropertyValue)"),
      eventPropertyValue: z
        .union([z.string(), z.number(), z.boolean()])
        .optional()
        .describe("Event property value to match (optional, must be paired with eventPropertyKey)"),
      propertyFilters: z
        .array(
          z.object({
            key: z.string(),
            value: z.union([z.string(), z.number(), z.boolean()]),
          })
        )
        .optional()
        .describe("Multiple property filters (alternative to single eventPropertyKey/Value pair)"),
    })
    .describe("Goal configuration. Use pathPattern for path goals or eventName for event goals.");

  server.registerTool(
    "rybbit_create_goal",
    {
      title: "Create Goal",
      description:
        "Create a new conversion goal for a site. Goal can be path-based (URL match) or event-based (custom event triggered).",
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
        destructiveHint: false,
      },
      inputSchema: {
        siteId: siteIdSchema,
        name: z.string().optional().describe("Optional display name for the goal"),
        goalType: z.enum(["path", "event"]).describe("'path' = URL pattern, 'event' = custom event"),
        config: goalConfigSchema,
      },
      outputSchema: output(goalMutationOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Creating goal…",
        "openai/toolInvocation/invoked": "Goal created",
      },
    },
    async (args) => {
      try {
        const { siteId, ...body } = args as {
          siteId: string;
          name?: string;
          goalType: "path" | "event";
          config: Record<string, unknown>;
        };

        const data = await client.post(apiPath`/sites/${siteId}/goals`, body);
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
    "rybbit_update_goal",
    {
      title: "Update Goal",
      description: "Update an existing goal's name, type, or configuration.",
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      inputSchema: {
        siteId: siteIdSchema,
        goalId: z.number().int().positive().describe("Numeric goal ID to update"),
        name: z.string().optional(),
        goalType: z.enum(["path", "event"]),
        config: goalConfigSchema,
      },
      outputSchema: output(goalMutationOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Updating goal…",
        "openai/toolInvocation/invoked": "Goal updated",
      },
    },
    async (args) => {
      try {
        const { siteId, goalId, ...body } = args as {
          siteId: string;
          goalId: number;
          name?: string;
          goalType: "path" | "event";
          config: Record<string, unknown>;
        };

        // Servers before the REST paths validate numeric IDs in the body; later ones ignore them.
        const data = await client.put(apiPath`/sites/${siteId}/goals/${goalId}`, {
          ...body,
          goalId,
          ...(/^\d+$/.test(siteId) && { siteId: Number(siteId) }),
        });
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
    "rybbit_delete_goal",
    {
      title: "Delete Goal",
      description: "Permanently delete a goal. This action cannot be undone.",
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
        destructiveHint: true,
      },
      inputSchema: {
        siteId: siteIdSchema,
        goalId: z.number().int().positive().describe("Numeric goal ID to delete"),
      },
      outputSchema: output(goalMutationOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Deleting goal…",
        "openai/toolInvocation/invoked": "Goal deleted",
      },
    },
    async (args) => {
      try {
        const { siteId, goalId } = args as { siteId: string; goalId: number };
        const data = await client.delete(apiPath`/sites/${siteId}/goals/${goalId}`);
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
