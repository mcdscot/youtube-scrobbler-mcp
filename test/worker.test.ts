import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const SCROBBLE_TOKEN = "test-scrobble-secret-token-1234";
const MCP_TOKEN = "test-mcp-readonly-token-5678";

async function mcpRequest(body: Record<string, unknown>, token: string | null = MCP_TOKEN) {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token !== null) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return SELF.fetch("http://localhost/", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function parseMcpResponse(response: Response): Promise<Record<string, unknown>> {
  const contentType = response.headers.get("Content-Type") ?? "";
  const text = await response.text();
  if (contentType.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .find((line) => line.startsWith("data: "));
    if (!dataLine) {
      throw new Error(`No SSE data line in response: ${text}`);
    }
    return JSON.parse(dataLine.slice("data: ".length)) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

describe("music-scrobble-mcp Worker", () => {
  it("exposes an unauthenticated /health check with security headers", async () => {
    const res = await SELF.fetch("http://localhost/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const json = await res.json();
    expect(json).toEqual({ status: "ok", service: "music-scrobble-mcp" });
  });

  it("validates ListenBrainz tokens and enforces token separation", async () => {
    const validRes = await SELF.fetch("http://localhost/1/validate-token", {
      headers: { Authorization: `Token ${SCROBBLE_TOKEN}` },
    });
    expect(validRes.status).toBe(200);
    expect(await validRes.json()).toEqual({
      code: 200,
      message: "Token valid.",
      valid: true,
      user_name: "listener",
    });

    // MCP_TOKEN must NOT work on the scrobble ingest side
    const wrongScopeRes = await SELF.fetch("http://localhost/1/validate-token", {
      headers: { Authorization: `Token ${MCP_TOKEN}` },
    });
    expect(wrongScopeRes.status).toBe(200);
    expect(await wrongScopeRes.json()).toEqual({
      code: 200,
      message: "Token invalid.",
      valid: false,
    });
  });

  it("rejects unauthenticated scrobble submissions and MCP requests", async () => {
    const unauthScrobble = await SELF.fetch("http://localhost/1/submit-listens", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ listen_type: "single", payload: [] }),
    });
    expect(unauthScrobble.status).toBe(401);

    // SCROBBLE_TOKEN must NOT work on /mcp
    const wrongMcpToken = await mcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      },
      SCROBBLE_TOKEN,
    );
    expect(wrongMcpToken.status).toBe(401);
    expect(wrongMcpToken.headers.get("WWW-Authenticate")).toContain("Bearer");
  });

  it("ingests scrobbles, deduplicates retries, and correlates with a Garmin run window via MCP", async () => {
    // Run window: 2026-12-06T07:00:00Z to 2026-12-06T07:30:00Z
    const runStart = Math.floor(Date.parse("2026-12-06T07:00:00Z") / 1000);
    const runEnd = Math.floor(Date.parse("2026-12-06T07:30:00Z") / 1000);

    const payload = {
      listen_type: "import",
      payload: [
        // Way before run (outside buffer)
        {
          listened_at: runStart - 3600,
          track_metadata: {
            artist_name: "Boards of Canada",
            track_name: "Roygbiv",
            release_name: "Music Has the Right to Children",
            additional_info: { duration_ms: 151000, music_service_name: "YouTube Music" },
          },
        },
        // Started 30 seconds before hitting Start on Garmin (caught by default 120s buffer)
        {
          listened_at: runStart - 30,
          track_metadata: {
            artist_name: "Bicep",
            track_name: "Glue",
            release_name: "Bicep",
            additional_info: { duration_ms: 269000, music_service_name: "YouTube Music" },
          },
        },
        // Mid-run track 1
        {
          listened_at: runStart + 240,
          track_metadata: {
            artist_name: "The Chemical Brothers",
            track_name: "Galvanize",
            release_name: "Push the Button",
            additional_info: { duration_ms: 393000, music_service_name: "TIDAL" },
          },
        },
        // Mid-run track 2
        {
          listened_at: runStart + 900,
          track_metadata: {
            artist_name: "Bicep",
            track_name: "Apricots",
            release_name: "Isles",
            additional_info: { duration_ms: 246000, music_service_name: "YouTube Music" },
          },
        },
        // After run (outside buffer)
        {
          listened_at: runEnd + 1800,
          track_metadata: {
            artist_name: "Bonobo",
            track_name: "Cirrus",
            release_name: "The North Borders",
            additional_info: { duration_ms: 352000, music_service_name: "TIDAL" },
          },
        },
      ],
    };

    // Submit twice to verify idempotent deduplication
    const firstSubmit = await SELF.fetch("http://localhost/1/submit-listens", {
      method: "POST",
      headers: {
        Authorization: `Token ${SCROBBLE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    expect(firstSubmit.status).toBe(200);
    expect(await firstSubmit.json()).toEqual({ status: "ok" });

    const duplicateSubmit = await SELF.fetch("http://localhost/1/submit-listens", {
      method: "POST",
      headers: {
        Authorization: `Token ${SCROBBLE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    expect(duplicateSubmit.status).toBe(200);

    // Submit playing_now
    const nowPlayingRes = await SELF.fetch("http://localhost/1/submit-listens", {
      method: "POST",
      headers: {
        Authorization: `Token ${SCROBBLE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        listen_type: "playing_now",
        payload: [
          {
            track_metadata: {
              artist_name: "Four Tet",
              track_name: "Loved",
              additional_info: { music_service_name: "YouTube Music" },
            },
          },
        ],
      }),
    });
    expect(nowPlayingRes.status).toBe(200);

    // Verify ListenBrainz listen-count reflects 5 deduplicated rows (not 10, not including playing_now)
    const countRes = await SELF.fetch("http://localhost/1/user/listener/listen-count", {
      headers: { Authorization: `Token ${SCROBBLE_TOKEN}` },
    });
    expect(countRes.status).toBe(200);
    expect(await countRes.json()).toEqual({ payload: { count: 5 } });

    // Verify MCP initialize handshake + notification + origin rejection
    const initRes = await mcpRequest({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    expect(initRes.status).toBe(200);
    const initJson = await parseMcpResponse(initRes);
    expect((initJson.result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");

    const notifRes = await mcpRequest({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notifRes.status).toBe(202);

    const badOriginRes = await SELF.fetch("http://localhost/", {
      method: "POST",
      headers: {
        Host: "localhost",
        Origin: "https://evil.example.com",
        Authorization: `Bearer ${MCP_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }),
    });
    expect(badOriginRes.status).toBe(403);

    // Verify MCP tools/list
    const listToolsRes = await mcpRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(listToolsRes.status).toBe(200);
    const listToolsJson = await parseMcpResponse(listToolsRes);
    const tools = (listToolsJson.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "get_listening_stats",
      "get_listens_in_window",
      "get_recent_listens",
      "search_listens",
    ]);

    // Call MCP tool: get_listens_in_window for the Garmin run
    const windowRes = await mcpRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "get_listens_in_window",
        arguments: {
          start_time: "2026-12-06T07:00:00Z",
          end_time: "2026-12-06T07:30:00Z",
        },
      },
    });
    expect(windowRes.status).toBe(200);
    const windowJson = await parseMcpResponse(windowRes);
    const windowContent = (
      windowJson.result as { content: Array<{ type: string; text: string }> }
    ).content[0];
    const windowData = JSON.parse(windowContent!.text) as {
      count: number;
      tracks: Array<{ artist: string; track: string; offset_from_start: string }>;
    };

    expect(windowData.count).toBe(3);
    expect(windowData.tracks.map((t) => [t.artist, t.track, t.offset_from_start])).toEqual([
      ["Bicep", "Glue", "-00:30"],
      ["The Chemical Brothers", "Galvanize", "+04:00"],
      ["Bicep", "Apricots", "+15:00"],
    ]);

    // Call MCP tool: get_recent_listens (includes now_playing)
    const recentRes = await mcpRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "get_recent_listens",
        arguments: { limit: 2 },
      },
    });
    expect(recentRes.status).toBe(200);
    const recentData = JSON.parse(
      (
        (await parseMcpResponse(recentRes)).result as {
          content: Array<{ text: string }>;
        }
      ).content[0]!.text,
    ) as { now_playing: { artist: string; track: string } | null; count: number };
    expect(recentData.count).toBe(2);
    expect(recentData.now_playing?.artist).toBe("Four Tet");
    expect(recentData.now_playing?.track).toBe("Loved");

    // Call MCP tool: search_listens
    const searchRes = await mcpRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "search_listens",
        arguments: { query: "bicep" },
      },
    });
    expect(searchRes.status).toBe(200);
    const searchData = JSON.parse(
      (
        (await parseMcpResponse(searchRes)).result as {
          content: Array<{ text: string }>;
        }
      ).content[0]!.text,
    ) as { count: number };
    expect(searchData.count).toBe(2);

    // Call MCP tool: get_listening_stats
    const statsRes = await mcpRequest({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "get_listening_stats",
        arguments: {},
      },
    });
    expect(statsRes.status).toBe(200);
    const statsData = JSON.parse(
      (
        (await parseMcpResponse(statsRes)).result as {
          content: Array<{ text: string }>;
        }
      ).content[0]!.text,
    ) as {
      total_listens: number;
      unique_artists: number;
      top_artists: Array<{ artist_name: string; play_count: number }>;
    };
    expect(statsData.total_listens).toBe(5);
    expect(statsData.unique_artists).toBe(4);
    expect(statsData.top_artists[0]).toEqual({ artist_name: "Bicep", play_count: 2 });
  });
});
