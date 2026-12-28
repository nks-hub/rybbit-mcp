import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RybbitClient, pageRows, unwrapRows, apiPath } from "../client.js";
import { jsonResult, output } from "../response.js";
import { analyticsInputSchema, bucketSchema, paginationSchema, siteIdSchema } from "../schemas.js";

interface TimeseriesDataPoint {
  time: string;
  [key: string]: unknown;
}

// Output schemas
// Backend returns `{ count: 117 }`. The MCP wrapper previously assumed a bare
// number — when the upstream changed shape, output validation rejected the
// result. We now normalize to `{ liveUsers: <number> }` regardless of upstream
// shape and accept either bare number or `{ count }`.
const liveUsersOutput = {
  liveUsers: z.number().describe("Current live/active user count (normalized from upstream {count} envelope)"),
};

const overviewOutput = {
  sessions: z.number().nullish(),
  pageviews: z.number().nullish(),
  users: z.number().nullish(),
  pages_per_session: z.number().nullish().describe("null when the range has no sessions"),
  bounce_rate: z.number().nullish().describe("Percent; null when the range has no sessions"),
  session_duration: z.number().nullish().describe("Average in seconds; null when the range has no sessions"),
};

const overviewTimeseriesOutput = {
  data: z
    .array(
      z
        .object({
          time: z.string().optional(),
        })
        .passthrough()
    )
    .describe("Time-bucketed overview metrics"),
};

const sessionLocationsOutput = {
  data: z
    .array(
      z
        .object({
          lat: z.number().optional(),
          lon: z.number().optional(),
          city: z.string().optional(),
          country: z.string().optional(),
          count: z.number().optional().describe("Sessions at this location"),
        })
        .passthrough()
    )
    .describe("Session locations, busiest first"),
  totalCount: z.number().optional().describe("Locations in the range, across all pages"),
};

export function registerOverviewTools(
  server: McpServer,
  client: RybbitClient
): void {
  server.registerTool(
    "rybbit_live_users",
    {
      title: "Live User Count",
      description:
        "Get the current number of live/active users on a site in real-time",
      inputSchema: {
        siteId: siteIdSchema,
      },
      outputSchema: output(liveUsersOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Reading live users…",
        "openai/toolInvocation/invoked": "Live users loaded",
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        // Backend returns either a bare number (old) or `{ count: N }` (new).
        // Normalize to a number so structuredContent matches outputSchema.
        const raw = await client.get<unknown>(
          apiPath`/sites/${args.siteId}/live-user-count`
        );
        let count = 0;
        if (typeof raw === "number") {
          count = raw;
        } else if (raw && typeof raw === "object" && "count" in raw) {
          const c = (raw as { count: unknown }).count;
          count = typeof c === "number" ? c : Number(c) || 0;
        } else if (raw && typeof raw === "object" && "liveUsers" in raw) {
          const c = (raw as { liveUsers: unknown }).liveUsers;
          count = typeof c === "number" ? c : Number(c) || 0;
        }

        const result = { liveUsers: count };

        return jsonResult(result);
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
    "rybbit_get_overview",
    {
      title: "Site Overview",
      description:
        "Get aggregated overview metrics for a site: sessions, pageviews, users, pages_per_session, bounce_rate (percent) and session_duration (average seconds). Supports date range and filters.",
      inputSchema: {
        ...analyticsInputSchema,
      },
      outputSchema: output(overviewOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Querying overview…",
        "openai/toolInvocation/invoked": "Overview loaded",
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const params = client.buildAnalyticsParams({
          startDate: args.startDate,
          endDate: args.endDate,
          timeZone: args.timeZone,
          filters: args.filters,
          pastMinutesStart: args.pastMinutesStart,
          pastMinutesEnd: args.pastMinutesEnd,
        });

        const raw = await client.get<{ data?: Record<string, unknown> }>(
          apiPath`/sites/${args.siteId}/overview`,
          params
        );

        return jsonResult(raw?.data ?? raw);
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
    "rybbit_get_overview_timeseries",
    {
      title: "Overview Time Series",
      description:
        "Get overview metrics as time-series data, one row per day unless another bucket (minute, hour, week, month) is given. Returns arrays of data points for charting trends.",
      inputSchema: {
        ...analyticsInputSchema,
        bucket: bucketSchema,
      },
      outputSchema: output(overviewTimeseriesOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Querying timeseries…",
        "openai/toolInvocation/invoked": "Timeseries loaded",
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const params = client.buildAnalyticsParams({
          startDate: args.startDate,
          endDate: args.endDate,
          timeZone: args.timeZone,
          filters: args.filters,
          pastMinutesStart: args.pastMinutesStart,
          pastMinutesEnd: args.pastMinutesEnd,
          bucket: args.bucket,
        });

        const data = await client.get<TimeseriesDataPoint[]>(
          apiPath`/sites/${args.siteId}/overview/time-series`,
          params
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
    "rybbit_get_session_locations",
    {
      title: "Session Locations",
      description:
        "Get geographic session location data with coordinates. Returns latitude, longitude, city, country, and session count, busiest location first. " +
        "Returns 100 locations per page by default; `totalCount` says how many there are.",
      inputSchema: {
        ...analyticsInputSchema,
        ...paginationSchema(100),
      },
      outputSchema: output(sessionLocationsOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Loading locations…",
        "openai/toolInvocation/invoked": "Locations loaded",
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const { page, limit, ...rest } = args;
        const params = client.buildAnalyticsParams(rest);

        const data = await client.get(
          apiPath`/sites/${args.siteId}/sessions/locations`,
          params
        );

        // The endpoint returns every location and has no limit parameter.
        const rows = unwrapRows(data).rows.sort((a, b) => Number(b.count) - Number(a.count));

        return jsonResult(pageRows(rows, page, limit));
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
