import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FilterParam, QueryParams, RybbitClient, pageRows, apiPath, scanSessions } from "../client.js";
import { jsonResult, output } from "../response.js";
import { analyticsInputSchema, limitSchema, paginationSchema, siteIdSchema } from "../schemas.js";

interface SessionRow {
  identified_user_id: string;
  user_id: string;
  session_duration: number;
  traits?: Record<string, unknown> | null;
  country?: string;
  city?: string;
  browser?: string;
  device_type?: string;
  [key: string]: unknown;
}

interface AggregatedUser {
  identified_user_id: string;
  user_id: string;
  total_duration: number;
  sessions: number;
  traits: Record<string, unknown> | null;
  country: string;
  city: string;
  browser: string;
  device_type: string;
}

// Output schemas
const listUsersOutput = {
  data: z.array(z.record(z.string(), z.unknown())).optional().describe("User rows"),
  totalCount: z.number().optional().describe("Users matching the query, across all pages"),
  page: z.number().optional(),
  pageSize: z.number().optional(),
};

const userDetailOutput = {
  user_id: z.string().nullish().describe("Device hash"),
  identified_user_id: z.string().nullish(),
  sessions: z.number().nullish(),
  pageviews: z.number().nullish(),
  events: z.number().nullish(),
  duration: z.number().nullish().describe("Total session time in seconds"),
  first_seen: z.string().nullish(),
  last_seen: z.string().nullish(),
  traits: z.record(z.string(), z.unknown()).nullish(),
  linked_devices: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe("Anonymous device ids merged into this user"),
};

const userTraitsOutput = {
  // mode=keys returns array of { key, userCount } objects (not bare strings);
  // accept either shape so old and new payloads validate.
  keys: z
    .array(
      z.union([
        z.string(),
        z
          .object({
            key: z.string().optional(),
            userCount: z.number().optional(),
            count: z.number().optional(),
          })
          .passthrough(),
      ])
    )
    .optional(),
  values: z
    .array(z.object({ value: z.string().nullish(), userCount: z.number().nullish() }).passthrough())
    .optional()
    .describe("mode=values: distinct values of the trait"),
  users: z.array(z.record(z.string(), z.unknown())).optional().describe("mode=users: users having the trait value"),
  total: z.number().optional().describe("Values or users matching, across all pages"),
  hasMore: z.boolean().optional(),
};

const userEventBreakdownOutput = {
  data: z
    .array(
      z
        .object({
          eventName: z.string().nullish(),
          count: z.number().nullish(),
        })
        .passthrough()
    )
    .optional(),
};

const userSessionCountOutput = {
  data: z
    .array(
      z
        .object({
          date: z.string().optional(),
          sessions: z.number().optional(),
        })
        .passthrough()
    )
    .optional(),
};

async function fetchUsersByDuration(
  client: RybbitClient,
  siteId: string,
  args: {
    startDate?: string;
    endDate?: string;
    timeZone?: string;
    filters?: FilterParam[];
    pastMinutesStart?: number;
    pastMinutesEnd?: number;
    sortOrder?: string;
    search?: string;
    searchField?: string;
    page: number;
    limit: number;
  }
): Promise<{ data: AggregatedUser[]; totalCount: number; note?: string }> {
  const { rows, note } = await scanSessions(client, siteId, {
    ...client.buildAnalyticsParams({
      startDate: args.startDate,
      endDate: args.endDate,
      timeZone: args.timeZone,
      filters: args.filters,
      pastMinutesStart: args.pastMinutesStart,
      pastMinutesEnd: args.pastMinutesEnd,
    }),
    identified_only: "true",
  });
  const allSessions = rows as SessionRow[];

  // Aggregate duration per identified user
  const userMap = new Map<string, AggregatedUser>();
  for (const s of allSessions) {
    const uid = s.identified_user_id || s.user_id;
    if (!uid) continue;
    const existing = userMap.get(uid);
    if (existing) {
      existing.total_duration += s.session_duration ?? 0;
      existing.sessions++;
    } else {
      userMap.set(uid, {
        identified_user_id: s.identified_user_id ?? "",
        user_id: s.user_id ?? "",
        total_duration: s.session_duration ?? 0,
        sessions: 1,
        traits: (s.traits as Record<string, unknown>) ?? null,
        country: (s.country as string) ?? "",
        city: (s.city as string) ?? "",
        browser: (s.browser as string) ?? "",
        device_type: (s.device_type as string) ?? "",
      });
    }
  }

  // The sessions endpoint has no user search, so the one of /users is repeated here.
  const wanted = args.search?.toLowerCase();
  const field = args.searchField ?? "username";
  const matching = [...userMap.values()].filter(
    (user) =>
      !wanted ||
      (field === "user_id" ? [user.identified_user_id, user.user_id] : [user.traits?.[field]]).some((value) =>
        String(value ?? "").toLowerCase().includes(wanted)
      )
  );

  const sorted = matching.sort((a, b) =>
    args.sortOrder === "asc"
      ? a.total_duration - b.total_duration
      : b.total_duration - a.total_duration
  );

  return { ...pageRows(sorted, args.page, args.limit), note };
}

export function registerUsersTools(server: McpServer, client: RybbitClient): void {
  server.registerTool(
    "rybbit_list_users",
    {
      title: "List Users",
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false, destructiveHint: false },
      description:
        "List users for a site. Returns user IDs, session counts, first/last seen dates, and user traits. " +
        "Supports filtering by most analytics dimensions. Use 'search' param to find users by username/email/name (case-insensitive partial match). " +
        "IMPORTANT: `event_name` filter is silently STRIPPED here — upstream backend returns HTTP 500. " +
        "To rank users by a specific event, use `rybbit_get_event_user_leaderboard` instead. " +
        "Call `rybbit_describe_dimension` to see capability per filter dimension.",
      inputSchema: {
        ...analyticsInputSchema,
        ...paginationSchema(15),
        search: z
          .string()
          .optional()
          .describe("Search users by trait value (e.g. username, email). Uses case-insensitive partial matching (ILIKE)."),
        searchField: z
          .enum(["username", "name", "email", "user_id"])
          .optional()
          .describe("Which field to search in (default: 'username'). Only used when 'search' is provided."),
        identifiedOnly: z
          .boolean()
          .optional()
          .describe("Only return identified users (users with identified_user_id). Default: false."),
        sortBy: z
          .enum(["first_seen", "last_seen", "pageviews", "sessions", "events", "duration"])
          .optional()
          .describe("Sort field (default: 'last_seen'). 'duration' sorts by total time spent (aggregated from sessions, requires date range)."),
        sortOrder: z
          .enum(["asc", "desc"])
          .optional()
          .describe("Sort direction (default: 'desc')"),
      },
      outputSchema: output(listUsersOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Listing users…",
        "openai/toolInvocation/invoked": "Users loaded",
      },
    },
    async (args) => {
      try {
        if (args.sortBy === "duration") {
          const data = await fetchUsersByDuration(client, args.siteId, {
            startDate: args.startDate,
            endDate: args.endDate,
            timeZone: args.timeZone,
            filters: args.filters,
            pastMinutesStart: args.pastMinutesStart,
            pastMinutesEnd: args.pastMinutesEnd,
            sortOrder: args.sortOrder,
            search: args.search,
            searchField: args.searchField,
            page: args.page,
            limit: args.limit,
          });
          return jsonResult(data);
        }

        // Workaround: event_name filter crashes the backend getUsers endpoint
        // (applies session-level subquery to CTE outer query where session_id doesn't exist).
        // Strip it from filters and add a warning.
        const safeFilters = args.filters?.filter(
          (f) => f.parameter !== "event_name"
        );
        const hadEventFilter = safeFilters?.length !== args.filters?.length;
        const { limit, ...rest } = args;

        const params = client.buildAnalyticsParams({ ...rest, filters: safeFilters });
        params.page_size = limit;
        if (args.search) params.search = args.search;
        if (args.searchField) params.search_field = args.searchField;
        if (args.identifiedOnly) params.identified_only = "true";
        if (args.sortBy) params.sort_by = args.sortBy;
        if (args.sortOrder) params.sort_order = args.sortOrder;
        const data = await client.get(apiPath`/sites/${args.siteId}/users`, params);

        const wrapped = Array.isArray(data)
          ? { data }
          : (data as Record<string, unknown>);

        return jsonResult(
          hadEventFilter
            ? {
                ...wrapped,
                note: "The event_name filter was ignored: user listing does not support it. Use rybbit_get_event_user_leaderboard to rank users by an event.",
              }
            : wrapped
        );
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
    "rybbit_get_user",
    {
      title: "User Detail",
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false, destructiveHint: false },
      description:
        "Get one user: traits, totals (sessions, pageviews, events, duration), first/last seen, first and last traffic source, plus their locations, devices and linked anonymous devices.",
      inputSchema: {
        siteId: siteIdSchema,
        userId: z.string().describe("User ID (identified_user_id or internal user ID)"),
      },
      outputSchema: output(userDetailOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Loading user…",
        "openai/toolInvocation/invoked": "User loaded",
      },
    },
    async (args) => {
      try {
        const raw = await client.get<{ data?: Record<string, unknown> }>(
          apiPath`/sites/${args.siteId}/users/${args.userId}`
        );
        // Top level, so an oversized linked_devices list can be shortened on its own.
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
    "rybbit_get_user_traits",
    {
      title: "User Traits",
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false, destructiveHint: false },
      description:
        "Get user trait keys, values, or find users by trait. mode='keys' lists all trait keys. mode='values' (default when key is provided) returns distinct values for a trait key. mode='users' finds users matching a specific trait key+value pair (case-insensitive).",
      inputSchema: {
        siteId: siteIdSchema,
        mode: z
          .enum(["keys", "values", "users"])
          .optional()
          .describe("'keys' to list trait keys, 'values' to get values for a key, 'users' to find users by trait. Default: 'keys' if no key provided, 'values' if key is provided."),
        key: z
          .string()
          .optional()
          .describe(
            "Trait key (required for 'values' and 'users' modes)"
          ),
        value: z
          .string()
          .optional()
          .describe("Trait value (required for 'users' mode)"),
        limit: limitSchema(25).describe("Max values or users to return; `total` says how many match"),
      },
      outputSchema: output(userTraitsOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Loading traits…",
        "openai/toolInvocation/invoked": "Traits loaded",
      },
    },
    async (args) => {
      try {
        let data: unknown;
        const resolvedMode = args.mode ?? (args.key ? "values" : "keys");

        const missing =
          resolvedMode === "values" && !args.key
            ? "mode='values' needs `key`"
            : resolvedMode === "users" && (!args.key || args.value === undefined)
              ? "mode='users' needs both `key` and `value`"
              : undefined;
        if (missing) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: ${missing}. Call with mode='keys' to list the trait keys of this site.`,
              },
            ],
            isError: true,
          };
        }

        if (resolvedMode === "users") {
          // API does exact (case-sensitive) match, so resolve the correct case first
          let resolvedValue = args.value;
          if (args.key && args.value) {
            const valuesData = await client.get<{ values: { value: string }[] }>(
              apiPath`/sites/${args.siteId}/user-traits/values`,
              { key: args.key, limit: 1000 }
            );
            const match = valuesData.values?.find(
              (v) => v.value.toLowerCase() === args.value!.toLowerCase()
            );
            if (match) resolvedValue = match.value;
          }
          const params: Record<string, string | number> = {};
          if (args.key !== undefined) params.key = args.key;
          if (resolvedValue !== undefined) params.value = resolvedValue;
          params.limit = args.limit;
          data = await client.get(apiPath`/sites/${args.siteId}/user-traits/users`, params);
        } else if (resolvedMode === "values" && args.key !== undefined) {
          const params: Record<string, string | number> = { key: args.key, limit: args.limit };
          data = await client.get(apiPath`/sites/${args.siteId}/user-traits/values`, params);
        } else {
          data = await client.get(apiPath`/sites/${args.siteId}/user-traits/keys`);
        }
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

  // Tool: Get per-user event breakdown
  // Workaround for missing backend aggregation — fetches events via the events
  // endpoint filtered by user_id and aggregates event counts client-side.
  server.registerTool(
    "rybbit_get_user_event_breakdown",
    {
      title: "User Event Breakdown",
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false, destructiveHint: false },
      description:
        "Get event count breakdown for a specific user. Shows how many times each event_name was triggered by this user. " +
        "Accepts either the Rybbit user_id (device hash) or the identified_user_id (app-provided user ID). " +
        "Useful for analyzing per-user behavior like ad_click, signup, etc.",
      inputSchema: {
        ...analyticsInputSchema,
        userId: z.string().describe("User ID — either Rybbit device hash (user_id) or app-provided ID (identified_user_id). Both are checked."),
      },
      outputSchema: output(userEventBreakdownOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Loading breakdown…",
        "openai/toolInvocation/invoked": "Breakdown loaded",
      },
    },
    async (args) => {
      try {
        // Build filters with user_id (backend checks both user_id and identified_user_id)
        const userFilter: FilterParam = {
          parameter: "user_id",
          type: "equals",
          value: [args.userId],
        };
        const filters = [...(args.filters ?? []), userFilter];
        const safeArgs = { ...args, filters };

        // Fetch event names endpoint — it already returns counts per event_name,
        // and the user_id filter will scope it to this user.
        const params = client.buildAnalyticsParams(safeArgs);
        const data = await client.get(apiPath`/sites/${args.siteId}/events/names`, params);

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
    "rybbit_get_user_session_count",
    {
      title: "User Session Count",
      description:
        "Get the per-day session count for a single user across the requested time range. Useful for plotting user engagement intensity (calendar heatmap or sparkline).",
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      inputSchema: {
        siteId: siteIdSchema,
        userId: z.string().describe("User ID — either identified_user_id or device hash user_id"),
        startDate: z.string().optional().describe("Start date (YYYY-MM-DD)"),
        endDate: z.string().optional().describe("End date (YYYY-MM-DD)"),
        timeZone: z.string().optional().describe("IANA timezone (default UTC)"),
        pastMinutesStart: z.number().optional(),
        pastMinutesEnd: z.number().optional(),
      },
      outputSchema: output(userSessionCountOutput),
      _meta: {
        "openai/toolInvocation/invoking": "Counting sessions…",
        "openai/toolInvocation/invoked": "Counts loaded",
      },
    },
    async (args) => {
      try {
        const { siteId, userId, ...rest } = args as {
          siteId: string;
          userId: string;
          startDate?: string;
          endDate?: string;
          timeZone?: string;
          pastMinutesStart?: number;
          pastMinutesEnd?: number;
        };

        const params: QueryParams = {
          ...client.buildAnalyticsParams(rest),
          user_id: userId,
        };

        const data = await client.get(
          apiPath`/sites/${siteId}/users/session-count`,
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
}
