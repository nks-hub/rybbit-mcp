/**
 * HTTP client for Rybbit API requests.
 */

import { AuthConfig, getAuthHeaders } from "./auth.js";
import { MAX_PAGE_SIZE, MAX_SCANNED_SESSIONS, REQUEST_TIMEOUT_MS } from "./constants.js";

export interface FilterParam {
  parameter: string;
  type: string;
  value: (string | number)[];
}

export interface QueryParams {
  [key: string]: string | number | boolean | undefined;
}

/**
 * Template tag for API paths. Encodes every value and rejects those that would
 * address another resource: with funnelId "..", DELETE /sites/5/funnels/.. is
 * DELETE /sites/5, because fetch resolves dot segments.
 */
export function apiPath(strings: TemplateStringsArray, ...values: (string | number)[]): string {
  return String.raw(
    { raw: strings },
    ...values.map((value) => {
      const segment = String(value).trim();
      if (segment === "" || segment === "." || segment === "..") {
        throw new Error(`"${value}" is not a valid ID.`);
      }
      return encodeURIComponent(segment);
    })
  );
}

export class RybbitClient {
  private sessionCookie: string | null = null;

  constructor(private config: AuthConfig) {}

  async get<T>(path: string, params?: QueryParams): Promise<T> {
    const url = this.buildUrl(path, params);
    return this.request<T>("GET", url);
  }

  async post<T>(path: string, body?: unknown, params?: QueryParams): Promise<T> {
    const url = this.buildUrl(path, params);
    return this.request<T>("POST", url, body);
  }

  async put<T>(path: string, body?: unknown, params?: QueryParams): Promise<T> {
    const url = this.buildUrl(path, params);
    return this.request<T>("PUT", url, body);
  }

  async delete<T>(path: string, params?: QueryParams): Promise<T> {
    const url = this.buildUrl(path, params);
    return this.request<T>("DELETE", url);
  }

  private buildUrl(path: string, params?: QueryParams): string {
    const base = `${this.config.baseUrl}/api${path}`;
    if (!params) return base;

    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") {
        searchParams.set(key, String(value));
      }
    }

    const qs = searchParams.toString();
    return qs ? `${base}?${qs}` : base;
  }

  private async request<T>(method: string, url: string, body?: unknown): Promise<T> {
    try {
      return await this.send<T>(method, url, body);
    } catch (err) {
      if (err instanceof DOMException && err.name === "TimeoutError") {
        throw new Error(
          `Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s. Try narrowing the date range or adding filters.`
        );
      }
      throw err;
    }
  }

  private async send<T>(
    method: string,
    url: string,
    body?: unknown,
    isRetry = false
  ): Promise<T> {
    const auth = await getAuthHeaders(this.config, this.sessionCookie);
    const headers = auth.headers;
    this.sessionCookie = auth.sessionCookie;

    // Remove Content-Type for requests without body (DELETE, GET)
    if (!body) {
      delete headers["Content-Type"];
    }

    // The signal also covers reading the body, so it has to outlive fetch().
    const res = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    // Only a session cookie can expire; an API key would be refused again.
    if (res.status === 401 && !isRetry && !this.config.apiKey && this.config.email) {
      this.sessionCookie = null;
      return this.send<T>(method, url, body, true);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(formatApiError(res.status, text));
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      return (await res.json()) as T;
    }

    return (await res.text()) as unknown as T;
  }

  buildAnalyticsParams(options: {
    startDate?: string;
    endDate?: string;
    timeZone?: string;
    filters?: FilterParam[];
    pastMinutesStart?: number;
    pastMinutesEnd?: number;
    bucket?: string;
    page?: number;
    limit?: number;
    offset?: number;
  }): QueryParams {
    const params: QueryParams = {};

    // The server answers a reversed range with zeros, which reads like "no traffic".
    if (options.startDate && options.endDate && options.endDate < options.startDate) {
      throw new Error(
        `endDate (${options.endDate}) is before startDate (${options.startDate}). Swap them or correct the range.`
      );
    }

    if (options.startDate) params.start_date = options.startDate;
    if (options.endDate) params.end_date = options.endDate;
    if (options.timeZone) params.time_zone = options.timeZone;
    if (options.filters && options.filters.length > 0) {
      params.filters = JSON.stringify(options.filters);
    }
    // The server rejects one bound without the other; "until now" is the natural default.
    if (options.pastMinutesStart !== undefined) {
      params.past_minutes_start = options.pastMinutesStart;
      params.past_minutes_end = options.pastMinutesEnd ?? 0;
    } else if (options.pastMinutesEnd !== undefined) {
      params.past_minutes_end = options.pastMinutesEnd;
    }
    if (options.bucket) params.bucket = options.bucket;
    if (options.page !== undefined) params.page = options.page;
    if (options.limit !== undefined) params.limit = options.limit;
    if (options.offset !== undefined) params.offset = options.offset;

    return params;
  }
}

function formatApiError(status: number, body: string): string {
  // The server names what went wrong ("Goal not found", "user_id is required").
  let detail = body.slice(0, 300);
  try {
    const parsed = JSON.parse(body) as { message?: unknown; error?: unknown };
    const text = parsed.message ?? parsed.error;
    if (typeof text === "string") detail = text;
  } catch {
    // not JSON: keep the raw text
  }
  const said = detail ? ` Server said: ${detail}.` : "";

  switch (status) {
    case 401:
      return `Not authorized (401).${said} Either the credentials are wrong (check RYBBIT_API_KEY or RYBBIT_EMAIL/RYBBIT_PASSWORD) or an ID in the request, such as organizationId, does not exist or belongs to someone else. rybbit_list_sites shows the organization and site IDs these credentials can use.`;
    case 403:
      return `Permission denied (403).${said} The site does not exist or these credentials have no access to it. Use rybbit_list_sites to see available sites.`;
    case 404:
      return `Not found (404).${said} Check the IDs passed to this tool.`;
    case 429:
      return "Rate limit exceeded. Wait a moment before making more requests.";
    case 500:
      return `Server error (500).${said} The request may not be valid for this endpoint, or the Rybbit instance is overloaded.`;
    default:
      return `API error (${status}).${said}`;
  }
}

/**
 * Extracts the row array from a Rybbit list response. The server is not consistent:
 * some endpoints return a bare array, most return { data: [...] }, paginated ones
 * (metric, performance/by-dimension) nest it as { data: { data: [...], totalCount } }
 * and journeys uses { journeys: [...] }. Tools declare `data: array` in their output
 * schema, so wrapping any of these once more fails the SDK's structuredContent check.
 */
export function unwrapRows(raw: unknown): {
  rows: Record<string, unknown>[];
  totalCount?: number;
} {
  let value: unknown = raw;
  let totalCount: number | undefined;
  for (let depth = 0; depth < 3; depth++) {
    if (Array.isArray(value)) break;
    if (!value || typeof value !== "object") break;
    const obj = value as Record<string, unknown>;
    if (typeof obj.totalCount === "number") totalCount = obj.totalCount;
    value = obj.data ?? obj.journeys;
  }
  return {
    rows: Array.isArray(value) ? (value as Record<string, unknown>[]) : [],
    totalCount,
  };
}

/**
 * Reads the newest sessions page by page, up to MAX_SCANNED_SESSIONS. `note` is
 * set when the range may hold more than was read.
 */
export async function scanSessions(
  client: RybbitClient,
  siteId: string,
  params: QueryParams
): Promise<{ rows: Record<string, unknown>[]; pages: number; note?: string }> {
  const rows: Record<string, unknown>[] = [];
  let pages = 0;
  while (rows.length < MAX_SCANNED_SESSIONS) {
    pages++;
    const batch = unwrapRows(
      await client.get(apiPath`/sites/${siteId}/sessions`, { ...params, page: pages, limit: MAX_PAGE_SIZE })
    ).rows;
    rows.push(...batch);
    if (batch.length < MAX_PAGE_SIZE) return { rows, pages };
  }
  return {
    rows,
    pages,
    note: `Only the newest ${rows.length} sessions of the range were read. Narrow the date range or add filters to cover all of them.`,
  };
}

/**
 * Pages rows in memory, for endpoints that return every row whatever limit is sent.
 */
export function pageRows<T>(
  rows: T[],
  page: number,
  limit: number
): { data: T[]; totalCount: number } {
  const start = (page - 1) * limit;
  return { data: rows.slice(start, start + limit), totalCount: rows.length };
}
