# @nks-hub/rybbit-mcp

[![Build Status](https://github.com/nks-hub/rybbit-mcp/actions/workflows/build.yml/badge.svg)](https://github.com/nks-hub/rybbit-mcp/actions)
[![npm version](https://img.shields.io/npm/v/@nks-hub/rybbit-mcp.svg)](https://www.npmjs.com/package/@nks-hub/rybbit-mcp)
[![Node.js](https://img.shields.io/badge/Node.js-18+-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7+-3178c6.svg)](https://www.typescriptlang.org/)
[![MCP SDK](https://img.shields.io/badge/MCP_SDK-1.32+-8b5cf6.svg)](https://modelcontextprotocol.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-nks-hub-rybbit-mcp-2ac7a7b4/badge.svg)](https://www.tensorblock.co/mcp/servers/github-nks-hub-rybbit-mcp-2ac7a7b4)

> MCP server for [Rybbit Analytics](https://github.com/rybbit-io/rybbit). Claude Code and other MCP clients use it to query statistics, errors, users, sessions, funnels, goals and performance metrics.

## Features

- 🧰 **43 analytics tools** - Overview, metrics, sessions, users, events, errors, performance, funnels, goals, journeys and site management
- 🔐 **Authentication** - API key (recommended) or email and password
- 🔍 **Filtering** - Filter by 31 dimensions (browser, country, UTM, page, device, etc.) with 8 comparison types
- 📅 **Time ranges** - Date ranges (`YYYY-MM-DD`) or relative time (`pastMinutesStart`)
- 📈 **Time series** - Daily buckets by default, any size from one minute to one year
- 📄 **Pagination** - `page` and `limit` with a per-tool default sized to about 10k characters; `totalCount` reports how many rows exist
- ✂️ **Response truncation** - A result over 16k characters loses rows from the end and says so in `truncated` and `note`; text and `structuredContent` carry the same JSON
- 💡 **Error messages** - Pass on what the server rejected ("Goal not found") and what to try next, e.g. call `rybbit_list_sites` for valid IDs

## Requirements

- **Node.js**: 18+
- **Rybbit Analytics**: Self-hosted or cloud instance

## Installation

### npx (recommended)

Configure your MCP client to run the package via `npx`:

```json
{
  "mcpServers": {
    "rybbit": {
      "command": "npx",
      "args": ["-y", "@nks-hub/rybbit-mcp"],
      "env": {
        "RYBBIT_URL": "https://your-rybbit-instance.com",
        "RYBBIT_API_KEY": "your-api-key"
      }
    }
  }
}
```

For Claude Code, add this to `.mcp.json` in the root of your project. Claude Code does not read MCP servers from `settings.json`.

**CLI shorthand**, for all your projects:

```bash
claude mcp add --scope user rybbit -e RYBBIT_URL=https://your-instance.com -e RYBBIT_API_KEY=your-key -- npx -y @nks-hub/rybbit-mcp
```

### From source

For development or contributing:

```bash
git clone https://github.com/nks-hub/rybbit-mcp.git
cd rybbit-mcp
npm install && npm run build
```

Then point your MCP config to the local build:

```json
{
  "mcpServers": {
    "rybbit": {
      "command": "node",
      "args": ["path/to/rybbit-mcp/build/index.js"],
      "env": {
        "RYBBIT_URL": "https://your-rybbit-instance.com",
        "RYBBIT_API_KEY": "your-api-key"
      }
    }
  }
}
```

## Usage

Once the server is configured, Claude Code can answer questions such as:

- "How many users visited the site today?"
- "Show me the top pages by bounce rate this week"
- "What errors occurred in the last hour?"
- "Show user journey from homepage to checkout"
- "Compare browser usage between mobile and desktop"

## Authentication

| Method | Environment Variables | Use Case |
|--------|----------------------|----------|
| **API key** | `RYBBIT_API_KEY` | Recommended for production |
| **Email/password** | `RYBBIT_EMAIL`, `RYBBIT_PASSWORD` | Development/testing |

Both require `RYBBIT_URL` pointing to your Rybbit instance.

## HTTP mode

The server talks over stdio unless `MCP_TRANSPORT=http` is set. In HTTP mode every caller uses the Rybbit account of the server, including the tools that delete sites, so the server listens on `127.0.0.1` and other machines need a token. It needs Node.js 20 or newer. A process keeps up to 100 MCP sessions; one more closes the least recently used session, and its client has to initialize again.

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_HTTP_HOST` | `127.0.0.1` | Address to listen on. Any address other than loopback requires `MCP_HTTP_TOKEN` |
| `MCP_HTTP_PORT` | `3000` | Port |
| `MCP_HTTP_PATH` | `/mcp` | Endpoint path, starting with `/`. `/healthz` is taken by the health check |
| `MCP_HTTP_TOKEN` | none | At least 16 characters, for example from `openssl rand -hex 32`. Clients send it as `Authorization: Bearer <token>`. An empty value is a startup error |
| `MCP_HTTP_ALLOWED_HOSTS` | none | Comma-separated `Host` names to accept besides `localhost` and `MCP_HTTP_HOST`. Requires `MCP_HTTP_TOKEN`. Without this list, a server on a loopback address accepts only local names and a server on any other address accepts every name |
| `MCP_HTTP_ALLOWED_ORIGINS` | none | Comma-separated `Origin` values to accept, including those of browser extensions (`chrome-extension://<id>`). Requests with any other `Origin` get 403. A public `http(s)` origin requires `MCP_HTTP_TOKEN` |
| `MCP_STATELESS` | none | `1` serves every request on its own, without session IDs |

Without a proxy the token travels over plain HTTP, so use that only on a network you trust.

### Behind a reverse proxy

- Set `MCP_HTTP_TOKEN` even when the server listens on `127.0.0.1`: the proxy makes remote callers look local. Without a token the server refuses requests that carry `X-Forwarded-For` or `Forwarded`, but it cannot recognise a proxy that adds neither.
- Add the public name to `MCP_HTTP_ALLOWED_HOSTS` if the proxy passes the original `Host` on.
- Use HTTPS on the proxy.
- The token uses the `Authorization` header. A proxy with its own login in that header (HTTP Basic) has to replace it with `Bearer <token>`.
- The server sends no CORS headers. For a web page on another origin, the proxy has to add them and answer the `OPTIONS` requests itself.

The server has no OAuth, so a client that offers only OAuth or no authentication cannot send the token.

### Updating

From 0.9.3: a server without a token that is behind a proxy now answers 403. Set `MCP_HTTP_TOKEN`.

From 0.8.1 to 0.9.2: these versions listened on every address and asked for no token. After the update:

- a server for other machines needs `MCP_HTTP_HOST` and `MCP_HTTP_TOKEN`
- a server behind a proxy needs `MCP_HTTP_TOKEN`, and `MCP_HTTP_ALLOWED_HOSTS` if the proxy passes the original `Host` on

Stdio needs no change.

## Tools (43)

### Configuration and site management
| Tool | Description |
|------|-------------|
| `rybbit_get_config` | Get server version and configuration |
| `rybbit_list_sites` | List all sites and organizations |
| `rybbit_create_site` | Create a new site (type: `web` or `mobile`; legacy alias `app` maps to `mobile`; mobile sites have bot filtering turned off) |
| `rybbit_delete_site` | Delete a site permanently |
| `rybbit_get_site_id` | Look up site ID by domain name |
| `rybbit_update_site_config` | Update site tracking config (IP, errors, replay, etc.) |
| `rybbit_site_has_data` | Check whether a site has received any events |
| `rybbit_get_page_titles` | Most viewed page titles with pageviews and sessions |
| `rybbit_describe_dimension` | Which tools accept a filter dimension, with example values |

### Real-time and overview
| Tool | Description |
|------|-------------|
| `rybbit_live_users` | Current active users count |
| `rybbit_get_overview` | Aggregated metrics (`sessions`, `pageviews`, `users`, `pages_per_session`, `bounce_rate`, `session_duration`) |
| `rybbit_get_overview_timeseries` | Metrics as time-series with configurable buckets |
| `rybbit_get_session_locations` | Geographic session data with coordinates for map visualization |

### Metrics and dimensions
| Tool | Description |
|------|-------------|
| `rybbit_get_metric` | Breakdown by dimension (browser, OS, country, page, UTM, etc.) |
| `rybbit_get_retention` | User retention cohort analysis |

### Sessions
| Tool | Description |
|------|-------------|
| `rybbit_list_sessions` | Session list with filtering by IP, identified users, min duration, and pagination |
| `rybbit_get_session` | One session with its event timeline, paged by `limit` and `offset` |

### Users
| Tool | Description |
|------|-------------|
| `rybbit_list_users` | Users with search, sort (first/last seen, pageviews, sessions, duration), and identified-only filter |
| `rybbit_get_user` | User detail with traits and activity |
| `rybbit_get_user_traits` | Trait keys, values, or find users by trait |
| `rybbit_get_user_event_breakdown` | Per-user event count breakdown |
| `rybbit_get_user_session_count` | Sessions per day for one user |

### Events
| Tool | Description |
|------|-------------|
| `rybbit_list_events` | Raw event records, newest first, paged by `beforeCursor` |
| `rybbit_get_event_aggregate` | Event counts grouped by any event field, trait or property (scans up to `maxScan` events, 5000 by default, about 3 s) |
| `rybbit_get_event_user_leaderboard` | Top users for one event |
| `rybbit_get_event_names` | Custom event names and counts |
| `rybbit_get_event_properties` | Property breakdowns per event |
| `rybbit_get_event_timeseries` | Event count trends over time with configurable buckets |
| `rybbit_get_outbound_links` | Outbound link clicks with URLs and counts |

### Errors
| Tool | Description |
|------|-------------|
| `rybbit_get_errors` | Error types/counts, individual instances, or timeseries for a specific error |

### Performance (Web Vitals)
| Tool | Description |
|------|-------------|
| `rybbit_get_performance` | Core Web Vitals (LCP, CLS, INP, FCP, TTFB) with percentiles |
| `rybbit_get_performance_timeseries` | Web Vitals trends over time |

### Funnels and goals
| Tool | Description |
|------|-------------|
| `rybbit_list_funnels` | Saved funnels with step definitions |
| `rybbit_analyze_funnel` | Ad-hoc funnel analysis with custom steps |
| `rybbit_get_funnel_step_sessions` | Sessions that reached or dropped off at a funnel step |
| `rybbit_create_funnel` | Save a named funnel |
| `rybbit_delete_funnel` | Delete a saved funnel |
| `rybbit_list_goals` | Goals with conversion metrics |
| `rybbit_get_goal_sessions` | Sessions that completed a specific goal |
| `rybbit_create_goal` | Create a path or event goal |
| `rybbit_update_goal` | Change a goal's name, type or configuration |
| `rybbit_delete_goal` | Delete a goal |

### Journeys
| Tool | Description |
|------|-------------|
| `rybbit_get_journeys` | User navigation path analysis |

## Common parameters

All analytics tools take these parameters. Only `siteId` is required:

| Parameter | Type | Description |
|-----------|------|-------------|
| `siteId` | string | Site identifier (required) |
| `startDate` | string | Start date `YYYY-MM-DD` |
| `endDate` | string | End date `YYYY-MM-DD` |
| `timeZone` | string | IANA timezone (e.g., `Europe/Prague`) |
| `filters` | array | Filter array `[{parameter, type, value[]}]` |
| `pastMinutesStart` | number | Minutes ago (alternative to date range) |
| `pastMinutesEnd` | number | End of the relative range in minutes ago (default 0, now) |

### Filter parameters

`browser`, `browser_version`, `operating_system`, `operating_system_version`, `language`, `country`, `region`, `city`, `device_type`, `device_model`, `app_version`, `dimensions`, `referrer`, `hostname`, `pathname`, `page_title`, `querystring`, `event_name`, `channel`, `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `entry_page`, `exit_page`, `user_id`, `lat`, `lon`, `timezone`, `tag`

### Filter types

`equals`, `not_equals`, `contains`, `not_contains`, `regex`, `not_regex`, `greater_than`, `less_than`

### Time buckets

`minute`, `five_minutes`, `ten_minutes`, `fifteen_minutes`, `hour`, `day`, `week`, `month`, `year`

## Glama listing

[nks-hub/rybbit-mcp on Glama](https://glama.ai/mcp/servers/nks-hub/rybbit-mcp) lists the server's tools and shows its quality score, so you can check what it offers before installing it.

[![nks-hub/rybbit-mcp MCP server](https://glama.ai/mcp/servers/nks-hub/rybbit-mcp/badges/score.svg)](https://glama.ai/mcp/servers/nks-hub/rybbit-mcp)

## Related projects

- [Rybbit Analytics](https://github.com/rybbit-io/rybbit)
- [npm package](https://www.npmjs.com/package/@nks-hub/rybbit-mcp)
- [@nks-hub/rybbit-ts](https://github.com/nks-hub/rybbit-ts): TypeScript tracking SDK
- [rybbit-flutter-sdk](https://github.com/nks-hub/rybbit-flutter-sdk): Flutter/Dart tracking SDK

## Development

```bash
# Install dependencies
npm install

# Build
npm run build

# Watch mode
npm run dev

# Type checking
npx tsc --noEmit

# Tests (builds first, then runs node:test against a stubbed Rybbit API)
npm test
```

### MCP Registry

`server.json` describes this server for the [MCP Registry](https://registry.modelcontextprotocol.io). The `registry` job in `.github/workflows/build.yml` publishes it after the npm release of a `v*` tag and stops if the tag, the `package.json` version and both versions in `server.json` differ.

At the next release, bump the version in `package.json` and both `version` fields in `server.json` together. npm versions up to and including 0.9.1 were published without `mcpName`, so the registry cannot verify them and they cannot be registered.

## Contributing

Contributions are welcome! For major changes, please open an issue first.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'feat: description'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## Support

- 📧 **Email:** dev@nks-hub.cz
- 🐛 **Bug reports:** [GitHub Issues](https://github.com/nks-hub/rybbit-mcp/issues)
- ⭐ **Stars:** if you use Rybbit MCP, a star on GitHub helps other people find it.
- 📖 **MCP Protocol:** [modelcontextprotocol.io](https://modelcontextprotocol.io/)

## License

MIT License — see [LICENSE](LICENSE) for details.

## Star history

[![Star History Chart](https://api.star-history.com/svg?repos=nks-hub/rybbit-mcp&type=Date)](https://www.star-history.com/?repos=nks-hub%2Frybbit-mcp&type=date)

---

<p align="center">
  Made with ❤️ by <a href="https://github.com/nks-hub">NKS Hub</a>
</p>
