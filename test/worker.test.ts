import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { computeTrackSyncTiming, lookupBbcLiveListen } from "../src/bbc-live";
import { backfillDerivedMetadata } from "../src/db";
import {
  buildLyricsTrackKey,
  cleanTrackTitle,
  lookupLyricsFromLrclib,
  parseLrc,
} from "../src/lyrics";
import { deriveListenMetadata, deriveStationFromAlbum } from "../src/metadata";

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

  it("streams live now-playing updates and recent listens over WebSockets via NowPlayingHub", async () => {
    // Non-upgrade request to /now-playing/ws returns 426
    const nonUpgrade = await SELF.fetch("http://localhost/now-playing/ws");
    expect(nonUpgrade.status).toBe(426);

    // Connect a WebSocket client to the live hub
    const wsRes = await SELF.fetch("http://localhost/now-playing/ws", {
      headers: { Upgrade: "websocket" },
    });
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket;
    expect(ws).toBeTruthy();
    ws!.accept();

    const received: Array<Record<string, unknown>> = [];
    let resolveNext: ((msg: Record<string, unknown>) => void) | null = null;
    const nextMessage = (): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        if (received.length > 0) {
          resolve(received.shift()!);
        } else {
          resolveNext = resolve;
        }
      });

    ws!.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      if (event.data === "pong") {
        const msg = { type: "pong" };
        if (resolveNext) {
          const r = resolveNext;
          resolveNext = null;
          r(msg);
        } else {
          received.push(msg);
        }
        return;
      }
      const parsed = JSON.parse(event.data) as Record<string, unknown>;
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r(parsed);
      } else {
        received.push(parsed);
      }
    });

    // 1. Initial snapshot arrives immediately on connect
    const initial = await nextMessage();
    expect(initial.type).toBe("snapshot");
    expect(initial.viewers).toBe(1);

    // 2. Keepalive ping receives auto-response pong
    ws!.send("ping");
    const pong = await nextMessage();
    expect(pong.type).toBe("pong");

    // 3. Submitting a playing_now scrobble pushes a live update to the socket
    const playRes = await SELF.fetch("http://localhost/1/submit-listens", {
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
              artist_name: "Boards of Canada",
              track_name: "Dayvan Cowboy",
              release_name: "The Campfire Headphase",
              additional_info: {
                duration_ms: 300000,
                music_service_name: "YouTube Music",
              },
            },
          },
        ],
      }),
    });
    expect(playRes.status).toBe(200);

    const liveUpdate = await nextMessage();
    expect(liveUpdate.type).toBe("update");
    expect(liveUpdate.is_playing).toBe(true);
    expect((liveUpdate.now_playing as { artist_name: string; track_name: string }).artist_name).toBe(
      "Boards of Canada",
    );
    expect((liveUpdate.now_playing as { artist_name: string; track_name: string }).track_name).toBe(
      "Dayvan Cowboy",
    );

    // 4. Submitting a completed single scrobble pushes updated recent_listens
    const singleRes = await SELF.fetch("http://localhost/1/submit-listens", {
      method: "POST",
      headers: {
        Authorization: `Token ${SCROBBLE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        listen_type: "single",
        payload: [
          {
            listened_at: Math.floor(Date.now() / 1000),
            track_metadata: {
              artist_name: "Mogwai",
              track_name: "Auto Rock",
              release_name: "Mr Beast",
            },
          },
        ],
      }),
    });
    expect(singleRes.status).toBe(200);

    const recentUpdate = await nextMessage();
    expect(recentUpdate.type).toBe("update");
    const recentList = recentUpdate.recent_listens as Array<{
      artist_name: string;
      track_name: string;
    }>;
    expect(recentList[0]?.artist_name).toBe("Mogwai");
    expect(recentList[0]?.track_name).toBe("Auto Rock");

    // 5. HTTP state snapshot endpoint matches
    const stateRes = await SELF.fetch("http://localhost/now-playing/state");
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as {
      is_playing: boolean;
      now_playing: { track_name: string } | null;
      recent_listens: Array<{ track_name: string }>;
    };
    expect(stateJson.is_playing).toBe(true);
    expect(stateJson.now_playing?.track_name).toBe("Dayvan Cowboy");
    expect(stateJson.recent_listens[0]?.track_name).toBe("Auto Rock");

    ws!.close(1000, "done");
  });

  it("derives Sonos stations, surfaces media_player, flags presenter links, and supports idempotent backfill", async () => {
    // Unit-check station normalisation table
    expect(deriveStationFromAlbum("Radio 6 Music")).toBe("BBC 6 Music");
    expect(deriveStationFromAlbum("  BBC Radio 6 Music  ")).toBe("BBC 6 Music");
    expect(deriveStationFromAlbum("BBC Radio 6 Music - Lauren Laverne")).toBe("BBC 6 Music");
    expect(deriveStationFromAlbum("Radio 2")).toBe("BBC Radio 2");
    expect(deriveStationFromAlbum("BBC Radio 1")).toBe("BBC Radio 1");
    expect(deriveStationFromAlbum("Radio 1's Live Lounge")).toBeNull();
    expect(deriveStationFromAlbum("The Bones Of What You Believe")).toBeNull();

    // Precedence: explicit media_player beats Sonos default while keeping album-derived station
    expect(
      deriveListenMetadata({
        artist_name: "Factory Floor",
        track_name: "Continuation",
        release_name: "Radio 6 Music",
        media_player: "BBC Sounds",
      }),
    ).toEqual({
      source: "BBC Sounds",
      station: "BBC 6 Music",
      is_presenter_link: false,
    });

    const baseTs = Math.floor(Date.parse("2026-12-14T11:25:00Z") / 1000);

    // Submit Sonos Radio 6 Music tracks, presenter links, a BBC Sounds phone listen, and an unknown listen
    const submitRes = await SELF.fetch("http://localhost/1/submit-listens", {
      method: "POST",
      headers: {
        Authorization: `Token ${SCROBBLE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        listen_type: "import",
        payload: [
          {
            listened_at: baseTs,
            track_metadata: {
              artist_name: "Factory Floor",
              track_name: "Continuation",
              release_name: "Radio 6 Music",
            },
          },
          {
            listened_at: baseTs + 120,
            track_metadata: {
              artist_name: "Lauren Laverne 10:00 – 13:00",
              track_name: "Words from David Stubbs around new Burial collection of essays",
              release_name: "Radio 6 Music",
            },
          },
          {
            listened_at: baseTs + 240,
            track_metadata: {
              artist_name: "Lauren Laverne 10:00 – 13:00",
              track_name: "Words from David Stubbs around new Burial collection of essays",
              release_name: "Radio 6 Music",
            },
          },
          {
            listened_at: baseTs + 360,
            track_metadata: {
              artist_name: "Ed O'Brien",
              track_name: "Blue Morpho",
              release_name: "Radio 6 Music",
            },
          },
          {
            listened_at: baseTs + 480,
            track_metadata: {
              artist_name: "« Rewound to 09:14",
              track_name: "Nick Grimshaw",
            },
          },
          {
            listened_at: baseTs + 600,
            track_metadata: {
              artist_name: "Vashti Bunyan",
              track_name: "Train Song",
              additional_info: {
                media_player: "BBC Sounds",
              },
            },
          },
          {
            listened_at: baseTs + 720,
            track_metadata: {
              artist_name: "The Strokes",
              track_name: "Someday",
              release_name: "Is This It",
            },
          },
        ],
      }),
    });
    expect(submitRes.status).toBe(200);

    // 1. get_recent_listens returns additive source, station, is_presenter_link and preserves original album
    const recentRes = await mcpRequest({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: {
        name: "get_recent_listens",
        arguments: { limit: 10 },
      },
    });
    expect(recentRes.status).toBe(200);
    const recentPayload = JSON.parse(
      (
        (await parseMcpResponse(recentRes)).result as {
          content: Array<{ text: string }>;
        }
      ).content[0]!.text,
    ) as {
      tracks: Array<{
        artist: string;
        track: string;
        album?: string;
        source: string | null;
        station: string | null;
        is_presenter_link: boolean;
      }>;
    };

    const factoryFloor = recentPayload.tracks.find((t) => t.artist === "Factory Floor");
    expect(factoryFloor).toMatchObject({
      artist: "Factory Floor",
      track: "Continuation",
      album: "Radio 6 Music",
      source: "Sonos",
      station: "BBC 6 Music",
      show: "Lauren Laverne 10:00 – 13:00",
      is_presenter_link: false,
    });

    const lauren = recentPayload.tracks.find((t) => t.artist.startsWith("Lauren Laverne"));
    expect(lauren).toMatchObject({
      album: "Radio 6 Music",
      source: "Sonos",
      station: "BBC 6 Music",
      show: "Lauren Laverne 10:00 – 13:00",
      is_presenter_link: true,
    });

    // Live /now-playing/state excludes presenter links from recent_listens and attaches show to music tracks
    const liveStateRes = await SELF.fetch("http://localhost/now-playing/state");
    expect(liveStateRes.status).toBe(200);
    const liveState = (await liveStateRes.json()) as {
      recent_listens: Array<{
        artist_name: string;
        track_name: string;
        show: string | null;
        is_presenter_link: boolean;
      }>;
    };
    expect(liveState.recent_listens.some((t) => t.is_presenter_link)).toBe(false);
    expect(liveState.recent_listens.some((t) => t.artist_name.includes("Lauren Laverne"))).toBe(
      false,
    );
    const liveFactoryFloor = liveState.recent_listens.find(
      (t) => t.artist_name === "Factory Floor",
    );
    expect(liveFactoryFloor?.show).toBe("Lauren Laverne 10:00 – 13:00");

    // A playing_now presenter link must NOT replace an actively playing song on /now-playing/state
    await SELF.fetch("http://localhost/1/submit-listens", {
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
              artist_name: "Erika de Casier",
              track_name: "Whispers",
              release_name: "Radio 6 Music",
            },
          },
        ],
      }),
    });
    await SELF.fetch("http://localhost/1/submit-listens", {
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
              artist_name: "Lauren Laverne 10:00 – 13:00",
              track_name: "Words from David Stubbs around new Burial collection of essays",
              release_name: "Radio 6 Music",
            },
          },
        ],
      }),
    });
    const afterPresenterNp = (await (
      await SELF.fetch("http://localhost/now-playing/state")
    ).json()) as {
      is_playing: boolean;
      now_playing: { artist_name: string; track_name: string; show: string | null } | null;
    };
    expect(afterPresenterNp.is_playing).toBe(true);
    expect(afterPresenterNp.now_playing?.artist_name).toBe("Erika de Casier");
    expect(afterPresenterNp.now_playing?.track_name).toBe("Whispers");
    expect(afterPresenterNp.now_playing?.show).toBe("Lauren Laverne 10:00 – 13:00");

    const bbcSoundsPhone = recentPayload.tracks.find((t) => t.artist === "Vashti Bunyan");
    expect(bbcSoundsPhone).toMatchObject({
      artist: "Vashti Bunyan",
      track: "Train Song",
      source: "BBC Sounds",
      station: null,
      is_presenter_link: false,
    });

    const unknownListen = recentPayload.tracks.find((t) => t.artist === "The Strokes");
    expect(unknownListen).toMatchObject({
      album: "Is This It",
      source: null,
      station: null,
      is_presenter_link: false,
    });

    // 2. get_listening_stats excludes presenter links from top_artists/top_tracks and reports by_service + by_station
    const statsRes = await mcpRequest({
      jsonrpc: "2.0",
      id: 102,
      method: "tools/call",
      params: {
        name: "get_listening_stats",
        arguments: {
          start_time: baseTs,
          end_time: baseTs + 720,
        },
      },
    });
    expect(statsRes.status).toBe(200);
    const stats = JSON.parse(
      (
        (await parseMcpResponse(statsRes)).result as {
          content: Array<{ text: string }>;
        }
      ).content[0]!.text,
    ) as {
      total_listens: number;
      music_listens: number;
      presenter_links: number;
      top_artists: Array<{ artist_name: string; play_count: number }>;
      by_service: Array<{ service: string; play_count: number }>;
      by_station: Array<{ station: string; play_count: number }>;
    };

    expect(stats.total_listens).toBe(7);
    expect(stats.music_listens).toBe(4);
    expect(stats.presenter_links).toBe(3);
    expect(stats.top_artists.some((a) => a.artist_name.includes("Lauren Laverne"))).toBe(false);
    expect(stats.top_artists.some((a) => a.artist_name.includes("Rewound"))).toBe(false);
    expect(stats.by_service).toEqual(
      expect.arrayContaining([
        { service: "Sonos", play_count: 4 },
        { service: "BBC Sounds", play_count: 1 },
        { service: "Unknown", play_count: 2 },
      ]),
    );
    expect(stats.by_station).toEqual([{ station: "BBC 6 Music", play_count: 4 }]);

    // 3. Backfill idempotency: wipe derived columns on existing rows, run backfill twice
    await env.DB.prepare(
      "UPDATE listens SET source = NULL, station = NULL, show = NULL, is_presenter_link = 0 WHERE listened_at >= ?",
    )
      .bind(baseTs)
      .run();

    const firstBackfill = await backfillDerivedMetadata(env.DB);
    expect(firstBackfill.updated_listens).toBe(6); // 4 Sonos + 1 Rewound + 1 BBC Sounds (The Strokes stays null/null/0)

    const secondBackfill = await backfillDerivedMetadata(env.DB);
    expect(secondBackfill.updated_listens).toBe(0);
    expect(secondBackfill.updated_now_playing).toBe(0);
  });

  it("matches live BBC Sounds tracks against BBC RMS segments and broadcast schedule", async () => {
    const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.includes("/services/bbc_6music/segments/latest")) {
        return Response.json({
          data: [
            {
              segment_type: "music",
              titles: {
                primary: "Camille Yarbrough",
                secondary: "Take Yo' Praise",
              },
              offset: { now_playing: true },
            },
          ],
        });
      }
      if (url.includes("/broadcasts/poll/bbc_6music")) {
        return Response.json({
          data: [
            {
              start: "2026-12-14T13:00:00Z",
              end: "2026-12-14T16:00:00Z",
              titles: {
                primary: "Craig Charles",
                secondary: "An uplifting mix of music and chat with Alan Leeds",
              },
            },
          ],
        });
      }
      return Response.json({ data: [] });
    };

    const listenSec = Math.floor(Date.parse("2026-12-14T13:19:00Z") / 1000);

    // Matches live track (even with curly apostrophe) and resolves station + show slot
    const match = await lookupBbcLiveListen(
      {
        artist_name: "Camille Yarbrough",
        track_name: "Take Yo’ Praise",
        listen_sec: listenSec,
      },
      mockFetch,
    );
    expect(match).toMatchObject({
      station: "BBC 6 Music",
      show: "Craig Charles 13:00 – 16:00",
      isPresenterLink: false,
    });
    expect(match?.parsedShow).toMatchObject({
      presenter: "Craig Charles",
      slot: "13:00 – 16:00",
      start_minutes: 780,
      end_minutes: 960,
    });

    // Matches BBC Sounds presenter bumper where track_name is presenter and artist_name is show blurb
    const bumperMatch = await lookupBbcLiveListen(
      {
        artist_name: "An uplifting mix of music and chat with Alan Leeds",
        track_name: "Craig Charles",
        listen_sec: listenSec,
      },
      mockFetch,
    );
    expect(bumperMatch).toMatchObject({
      station: "BBC 6 Music",
      show: "Craig Charles 13:00 – 16:00",
      isPresenterLink: true,
    });

    // Non-matching on-demand / catch-up track returns null (no false positives)
    const noMatch = await lookupBbcLiveListen(
      {
        artist_name: "Boards of Canada",
        track_name: "Roygbiv",
        listen_sec: listenSec,
      },
      mockFetch,
    );
    expect(noMatch).toBeNull();
  });

  it("deduplicates mid-track source handoffs while keeping genuine later replays", async () => {
    const startTs = Math.floor(Date.parse("2026-12-14T13:34:00Z") / 1000);

    // 1. Start track on BBC Sounds (bare metadata)
    const first = await SELF.fetch("http://localhost/1/submit-listens", {
      method: "POST",
      headers: {
        Authorization: `Token ${SCROBBLE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        listen_type: "single",
        payload: [
          {
            listened_at: startTs,
            track_metadata: {
              artist_name: "Brand Nubian",
              track_name: "All for One",
              additional_info: { media_player: "BBC Sounds" },
            },
          },
        ],
      }),
    });
    expect(first.status).toBe(200);

    // 2. Switch to Sonos 150s later on the same track -> deduplicated, enriches station on existing row
    const handoff = await SELF.fetch("http://localhost/1/submit-listens", {
      method: "POST",
      headers: {
        Authorization: `Token ${SCROBBLE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        listen_type: "single",
        payload: [
          {
            listened_at: startTs + 150,
            track_metadata: {
              artist_name: "Brand Nubian",
              track_name: "All for One",
              release_name: "Radio 6 Music",
              additional_info: { media_player: "Sonos" },
            },
          },
        ],
      }),
    });
    expect(handoff.status).toBe(200);

    // 3. Genuine replay 10 minutes later -> counted as a second listen
    const replay = await SELF.fetch("http://localhost/1/submit-listens", {
      method: "POST",
      headers: {
        Authorization: `Token ${SCROBBLE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        listen_type: "single",
        payload: [
          {
            listened_at: startTs + 600,
            track_metadata: {
              artist_name: "Brand Nubian",
              track_name: "All for One",
              release_name: "Radio 6 Music",
              additional_info: { media_player: "Sonos" },
            },
          },
        ],
      }),
    });
    expect(replay.status).toBe(200);

    const searchRes = await mcpRequest({
      jsonrpc: "2.0",
      id: 201,
      method: "tools/call",
      params: {
        name: "search_listens",
        arguments: { query: "Brand Nubian" },
      },
    });
    const searchData = JSON.parse(
      (
        (await parseMcpResponse(searchRes)).result as {
          content: Array<{ text: string }>;
        }
      ).content[0]!.text,
    ) as { count: number; tracks: Array<{ station: string | null; source: string | null }> };

    expect(searchData.count).toBe(2);
    // Original BBC Sounds row was enriched with BBC 6 Music from the handoff
    expect(searchData.tracks.every((t) => t.station === "BBC 6 Music")).toBe(true);
  });

  it("parses LRC timestamps, multi-timestamps, offsets, and resolves lyrics from LRCLIB", async () => {
    const rawLrc = [
      "[ar:Daft Punk]",
      "[ti:Instant Crush]",
      "[offset:+500]",
      "[00:05.00][01:02.500] I didn't want to be the one to forget",
      "[00:10.25] <00:10.25> I thought of <00:11.00> everything I'd never regret",
      "[00:20.00] ",
      "[00:30.10] And we will never be alone again",
    ].join("\n");

    const parsed = parseLrc(rawLrc);
    expect(parsed).toEqual([
      { time_ms: 4500, text: "I didn't want to be the one to forget" },
      { time_ms: 9750, text: "I thought of everything I'd never regret" },
      { time_ms: 19500, text: "" },
      { time_ms: 29600, text: "And we will never be alone again" },
      { time_ms: 62000, text: "I didn't want to be the one to forget" },
    ]);

    expect(cleanTrackTitle("Glue (Official Video) [2021 Remaster]")).toBe("Glue");
    expect(cleanTrackTitle("Lose Yourself - Radio Edit")).toBe("Lose Yourself");
    expect(buildLyricsTrackKey("Bicep - Topic", "Apricots")).toBe("bicep::apricots");

    // Verify /api/get skips radio station as album_name and falls back to /api/search on 404
    const requestedUrls: string[] = [];
    const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes("/api/get?")) {
        return Response.json({ statusCode: 404, name: "TrackNotFound" }, { status: 404 });
      }
      if (url.includes("/api/search?")) {
        return Response.json([
          {
            id: 101,
            artistName: "The Cure",
            trackName: "Just Like Heaven",
            duration: 212,
            instrumental: false,
            plainLyrics: "Show me show me show me",
            syncedLyrics: null,
          },
          {
            id: 102,
            artistName: "The Cure",
            trackName: "Just Like Heaven",
            duration: 213,
            instrumental: false,
            plainLyrics: "Show me show me show me\nHow you do that trick",
            syncedLyrics: "[00:34.10] Show me, show me, show me\n[00:37.40] How you do that trick",
          },
        ]);
      }
      return new Response("Not Found", { status: 404 });
    };

    const lyrics = await lookupLyricsFromLrclib(
      {
        artist_name: "The Cure",
        track_name: "Just Like Heaven (2006 Remaster)",
        release_name: "BBC 6 Music",
        station: "BBC 6 Music",
        duration_ms: 213_000,
      },
      mockFetch,
      1_700_000_000,
    );

    expect(requestedUrls[0]).toContain("/api/get?");
    expect(requestedUrls[0]).not.toContain("album_name=");
    expect(requestedUrls[1]).toContain("/api/search?");
    expect(lyrics).toMatchObject({
      status: "synced",
      source: "lrclib",
      duration_ms: 213_000,
      lines: [
        { time_ms: 34100, text: "Show me, show me, show me" },
        { time_ms: 37400, text: "How you do that trick" },
      ],
    });

    // Transient 429 must return null so callers do not negative-cache rate limits
    const rateLimited = await lookupLyricsFromLrclib(
      { artist_name: "Bicep", track_name: "Glue" },
      async () => new Response("Too Many Requests", { status: 429 }),
    );
    expect(rateLimited).toBeNull();
  });

  it("extracts BBC RMS segment offsets for single-station lookups and computes two-tier BBC auto-nudge", async () => {
    const broadcastStartIso = "2026-12-14T13:00:00Z";
    const broadcastStartMs = Date.parse(broadcastStartIso);
    const segmentOffsetStartSec = 770; // 13:12:50Z
    const segmentOffsetEndSec = 1034; // 264s duration
    const nowMs = broadcastStartMs + segmentOffsetStartSec * 1000 + 55_000; // 55s after studio start

    const requestedUrls: string[] = [];
    const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes("/services/bbc_6music/segments/latest")) {
        return Response.json({
          data: [
            {
              segment_type: "music",
              titles: { primary: "Eminem", secondary: "Lose Yourself" },
              offset: {
                start: segmentOffsetStartSec,
                end: segmentOffsetEndSec,
                label: "Now Playing",
                now_playing: true,
              },
            },
          ],
        });
      }
      if (url.includes("/broadcasts/poll/bbc_6music")) {
        return Response.json({
          data: [
            {
              start: broadcastStartIso,
              end: "2026-12-14T16:00:00Z",
              titles: { primary: "Craig Charles" },
            },
          ],
        });
      }
      return Response.json({ data: [] });
    };

    // Known Sonos station queries ONLY bbc_6music (not all 6 stations)
    const match = await lookupBbcLiveListen(
      {
        artist_name: "Eminem",
        track_name: "Lose Yourself",
        listen_sec: Math.floor(nowMs / 1000),
        knownStation: "BBC 6 Music",
      },
      mockFetch,
    );

    expect(requestedUrls).toHaveLength(2);
    expect(match).toMatchObject({
      station: "BBC 6 Music",
      show: "Craig Charles 13:00 – 16:00",
      isPresenterLink: false,
      segmentStartMs: broadcastStartMs + segmentOffsetStartSec * 1000,
      segmentDurationMs: 264_000,
      segmentNowPlaying: true,
    });

    // Tier 1: exact BBC RMS anchor + 22s stream buffer
    const rmsTiming = computeTrackSyncTiming({
      nowMs,
      durationMs: null,
      station: "BBC 6 Music",
      source: "Sonos",
      bbcMatch: match,
    });
    expect(rmsTiming).toEqual({
      started_at_ms: broadcastStartMs + segmentOffsetStartSec * 1000 + 22_000,
      sync_source: "bbc_rms",
      sync_offset_ms: 33_000,
      duration_ms: 264_000,
    });

    // Catch-up / out-of-window BBC segment falls back to Tier 2 (bbc_auto_nudge)
    const catchupTiming = computeTrackSyncTiming({
      nowMs: nowMs + 3_600_000, // 1 hour later
      durationMs: null,
      station: "BBC 6 Music",
      source: "BBC Sounds",
      bbcMatch: match,
    });
    expect(catchupTiming).toEqual({
      started_at_ms: nowMs + 3_600_000 - 12_000,
      sync_source: "bbc_auto_nudge",
      sync_offset_ms: 12_000,
      duration_ms: 264_000,
    });

    // On-demand player uses standard scrobble latency compensation
    const ytmTiming = computeTrackSyncTiming({
      nowMs,
      durationMs: 240_000,
      station: null,
      source: "YouTube Music",
      bbcMatch: null,
    });
    expect(ytmTiming).toEqual({
      started_at_ms: nowMs - 1_500,
      sync_source: "scrobble",
      sync_offset_ms: 1_500,
      duration_ms: 240_000,
    });
  });

  it("serves /visualizer with strict CSP, exposes /now-playing/lyrics with CORS, and preserves timing on mid-track handoffs", async () => {
    const vizRes = await SELF.fetch("http://localhost/visualizer");
    expect(vizRes.status).toBe(200);
    expect(vizRes.headers.get("Content-Type")).toContain("text/html");
    expect(vizRes.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(vizRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const html = await vizRes.text();
    expect(html).toContain("/now-playing/ws");
    expect(html).toContain("BBC Auto-Nudge");

    const vizPost = await SELF.fetch("http://localhost/visualizer", { method: "POST" });
    expect(vizPost.status).toBe(405);

    // Post a live BBC Radio playing_now scrobble (BBC_LIVE_LOOKUP is false in test env -> Tier 2 bbc_auto_nudge)
    const firstPost = await SELF.fetch("http://localhost/1/submit-listens", {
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
              artist_name: "Fontaines D.C.",
              track_name: "Starburster",
              release_name: "BBC Radio 6 Music",
              additional_info: { media_player: "Sonos" },
            },
          },
        ],
      }),
    });
    expect(firstPost.status).toBe(200);

    const stateRes = await SELF.fetch("http://localhost/now-playing/state");
    expect(stateRes.status).toBe(200);
    expect(stateRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const state = (await stateRes.json()) as {
      is_playing: boolean;
      server_time_ms: number;
      now_playing: {
        artist_name: string;
        station: string | null;
        started_at_ms: number;
        sync_source: string;
        sync_offset_ms: number;
      };
    };
    expect(state.is_playing).toBe(true);
    expect(state.now_playing.station).toBe("BBC 6 Music");
    expect(state.now_playing.sync_source).toBe("bbc_auto_nudge");
    expect(state.now_playing.sync_offset_ms).toBe(12_000);
    expect(typeof state.server_time_ms).toBe("number");

    const firstStartedAtMs = state.now_playing.started_at_ms;

    // Wait briefly and post same track again (simulating mid-track source handoff) -> preserves started_at_ms
    await new Promise((r) => setTimeout(r, 30));
    const handoffPost = await SELF.fetch("http://localhost/1/submit-listens", {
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
              artist_name: "Fontaines D.C.",
              track_name: "Starburster",
              additional_info: { media_player: "BBC Sounds" },
            },
          },
        ],
      }),
    });
    expect(handoffPost.status).toBe(200);

    const afterHandoff = (await (
      await SELF.fetch("http://localhost/now-playing/state")
    ).json()) as {
      now_playing: { started_at_ms: number; station: string | null };
    };
    expect(afterHandoff.now_playing.started_at_ms).toBe(firstStartedAtMs);
    expect(afterHandoff.now_playing.station).toBe("BBC 6 Music");

    // /now-playing/lyrics exposes active track lyrics state with CORS
    const lyricsRes = await SELF.fetch("http://localhost/now-playing/lyrics");
    expect(lyricsRes.status).toBe(200);
    expect(lyricsRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const lyricsBody = (await lyricsRes.json()) as {
      is_playing: boolean;
      track_key: string | null;
      lyrics: unknown;
    };
    expect(lyricsBody.is_playing).toBe(true);
    expect(lyricsBody.track_key).toBe("fontaines d c::starburster");
  });
});
