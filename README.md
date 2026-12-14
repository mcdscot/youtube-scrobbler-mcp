# youtube-scrobbler-mcp

A self-hosted, zero-runtime-dependency **Cloudflare Worker + D1 + Durable Objects** service that pairs:

1. **A private, ListenBrainz-compatible scrobble ingest API** (`/1/*`) for **Pano Scrobbler** on Android (works with YouTube Music, TIDAL, or any media player via Android's local media session — no Google/TIDAL credentials shared).
2. **A read-only remote MCP server** (`/` and `/mcp`, Streamable HTTP JSON-RPC 2.0) built to correlate listening history with Garmin activity start/end timestamps.
3. **A live Now Playing feed** (`/now-playing/ws` and `/now-playing/state`) backed by a SQLite Durable Object (`NowPlayingHub`) using Cloudflare's **WebSocket Hibernation API** to push track changes in real time on the Workers Free plan.

> This is a **self-hosted** project — deploy your own instance to your own Cloudflare account and domain.

## Security Model

- **Zero runtime npm dependencies** (no third-party supply-chain surface in the deployed Worker; ~11 KiB gzipped).
- **Strict privilege separation:**
  - `SCROBBLE_TOKEN` (`Authorization: Token <token>`) — write/ingest token for Pano Scrobbler on `/1/*`. Rejected on `/` and `/mcp`.
  - `MCP_TOKEN` (`Authorization: Bearer <token>`) — read-only token for MCP clients on `/` (and `/mcp`). Rejected on `/1/*`.
- **Public read-only live feed isolation:** `/now-playing/ws` and `/now-playing/state` are intentionally unauthenticated for public dashboards and expose only sanitized track metadata (`artist_name`, `track_name`, `release_name`, `duration_ms`, player/service, and timestamps) — never tokens, raw `additional_info`, or internal database IDs.
- **Constant-time verification:** All token checks hash both inputs with SHA-256 and compare using `crypto.subtle.timingSafeEqual`.
- **Fail-closed & hardened:** Missing secrets fail closed, bounded request body readers prevent memory exhaustion, `Origin` header validation blocks cross-origin browser requests to the MCP endpoint, all D1 queries are parameterized, and responses include `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and `Referrer-Policy: no-referrer`.

## Deploy Your Own Instance

```bash
npm install
npx wrangler login

# 1. Create your D1 database and paste its database_id into wrangler.jsonc
npx wrangler d1 create music-scrobble-db

# 2. Apply the schema migration
npm run db:migrate:remote

# 3. Generate and set two separate random tokens as Worker secrets
openssl rand -hex 32 | npx wrangler secret put SCROBBLE_TOKEN
openssl rand -hex 32 | npx wrangler secret put MCP_TOKEN

# 4. Deploy
npm run deploy
```

### Optional: Automated Deploy via Cloudflare Workers Builds

To connect this public repository to Cloudflare Workers Builds without committing your D1 UUID or custom domain:

1. Set **Build command** to `npm run typegen && npm run typecheck` and **Deploy command** to `npm run deploy:ci`.
2. Add private build environment variables in Cloudflare:
   - `D1_DATABASE_ID` — your D1 database UUID
   - `CUSTOM_DOMAIN` — optional custom hostname (e.g. `scrobbler.example.com`; automatically disables `workers.dev` and preview URLs)
   - `LISTENER_USERNAME` — optional display username returned by `/1/validate-token`

### Optional: Custom Domain & Cloudflare Browser Integrity Check

Uncomment the `routes` block in `wrangler.jsonc` (e.g. `scrobbler.example.com` with `"custom_domain": true`) and redeploy.

If your MCP client sends a non-browser `User-Agent` (such as `Python-urllib/3.12`), Cloudflare's zone-level **Browser Integrity Check (BIC)** may return `403` before requests reach the Worker. Add a Cloudflare Configuration Rule scoped strictly to your custom hostname (`http.host eq "scrobbler.example.com"`) with **Browser Integrity Check** disabled.

## 1. Configure Pano Scrobbler (Android)

1. Open **Pano Scrobbler** → **Settings** → **Configure** → **Scrobble to** → **Custom ListenBrainz**.
2. Set **API URL** to your Worker URL (without `/1`), for example:
   ```text
   https://scrobbler.example.com
   ```
   *(Pano Scrobbler automatically appends `/1/validate-token` and `/1/submit-listens`.)*
3. Paste your **`SCROBBLE_TOKEN`** as the token and save.
4. Under **Choose apps**, enable **YouTube Music** and/or **TIDAL**.

## 2. Configure Your MCP Client

Point your MCP client at your Worker's root URL (or `/mcp`):

```json
{
  "mcpServers": {
    "music-scrobble": {
      "url": "https://scrobbler.example.com/",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_TOKEN>"
      }
    }
  }
}
```

## Available MCP Tools (All Read-Only)

| Tool | Purpose |
| --- | --- |
| `get_listens_in_window` | Primary Garmin correlation tool. Pass `start_time` and `end_time` (ISO-8601 or Unix epoch) plus optional `buffer_seconds` (default `120`). Returns chronological tracks with exact timestamps and `offset_from_start` (e.g. `+04:12`). |
| `get_recent_listens` | Returns the most recent `N` tracks plus `now_playing` if active within the last 10 minutes. |
| `search_listens` | Case-insensitive substring search across artist, track, and album, with optional time bounds. |
| `get_listening_stats` | Total listens, music listens, presenter link count, unique artists/tracks, top artists/tracks (excluding radio presenter links by default), source breakdown (`by_service`), and radio station breakdown (`by_station`) over an optional time window. |

Each listen returned by the read-only tools also includes derived additive fields while preserving the raw `album` metadata:

- `source` (`string | null`) — explicit `media_player` / music service when supplied (e.g. `"YouTube Music"`, `"BBC Sounds"`), `"Sonos"` when derived from a radio station album, or `null` when no signal is present.
- `station` (`string | null`) — canonical radio station name derived from album metadata (e.g. `"BBC 6 Music"`, `"BBC Radio 2"`), or `null`.
- `is_presenter_link` (`boolean`) — `true` for radio presenter/rewind pseudo-tracks so stats exclude them from top artists/tracks by default.

## Live Now Playing Stream

The Worker exports a SQLite-backed Durable Object (`NowPlayingHub`, `new_sqlite_classes` — compatible with the Cloudflare Workers Free plan) that fans out track updates to connected dashboards without polling D1:

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/now-playing/ws` | `GET` (`Upgrade: websocket`) | Hibernatable WebSocket stream. Sends an immediate `"snapshot"` on connect (hydrating from D1 on cold start), pushes `"update"` frames whenever `/1/submit-listens` or `/1/delete-listen` changes state, and replies `"pong"` to `"ping"` at the edge without waking the Durable Object. |
| `/now-playing/state` | `GET` | JSON snapshot of the current `now_playing` track, last 10 `recent_listens`, and live `viewers` count. |

When a `playing_now` scrobble arrives, `NowPlayingHub` also schedules a Durable Object alarm (10 minutes by default, or track duration + 90s when available) so connected clients transition cleanly to an idle state when playback stops.

## Local Development & Tests

```bash
# Type check and run Workers runtime + D1 tests
npm run typecheck
npm test

# Local dev (copy .dev.vars.example to .dev.vars first)
npm run db:migrate:local
npm run dev
```

## License

[MIT](LICENSE)
