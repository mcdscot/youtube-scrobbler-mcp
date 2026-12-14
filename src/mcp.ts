import {
  getListeningStats,
  getListensInWindow,
  getNowPlaying,
  getRecentListens,
  searchListens,
  type ListenRow,
} from "./db";
import { readBoundedJson } from "./listenbrainz";
import { formatIsoUtc, formatOffset, parseFlexibleTimestamp } from "./time";

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const MCP_TOOLS = [
  {
    name: "get_listens_in_window",
    title: "Get Listens in Time Window",
    description:
      "Retrieve all music tracks listened to during a specific time window (ideal for correlating with a Garmin run or workout using its start and end timestamps). Returns tracks in chronological order with exact timestamps and elapsed offset from start_time.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["start_time", "end_time"],
      properties: {
        start_time: {
          oneOf: [{ type: "string" }, { type: "number" }],
          description:
            'Window start time (e.g. Garmin activity startTimeGMT as ISO-8601 "2026-12-06T07:15:00Z" or Unix epoch seconds/milliseconds).',
        },
        end_time: {
          oneOf: [{ type: "string" }, { type: "number" }],
          description:
            "Window end time (e.g. Garmin activity end time as ISO-8601 or Unix epoch seconds/milliseconds).",
        },
        buffer_seconds: {
          type: "integer",
          minimum: 0,
          maximum: 1800,
          default: 120,
          description:
            "Extra seconds before start_time (and after end_time) to catch tracks already playing when the workout started or finishing right at the end. Defaults to 120.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          default: 100,
          description: "Maximum number of tracks to return (1-500, default 100).",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "get_recent_listens",
    title: "Get Recent Listens",
    description:
      "Retrieve the most recently scrobbled tracks (newest first) along with the currently playing track if active in the last 10 minutes.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 20,
          description: "Maximum number of recent tracks to return (1-200, default 20).",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "search_listens",
    title: "Search Listening History",
    description:
      "Search past scrobbles by artist, track title, or album name (case-insensitive substring match), optionally bounded to a time range.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Search text for artist, track, or album.",
        },
        start_time: {
          oneOf: [{ type: "string" }, { type: "number" }],
          description: "Optional lower bound timestamp (ISO-8601 or Unix epoch).",
        },
        end_time: {
          oneOf: [{ type: "string" }, { type: "number" }],
          description: "Optional upper bound timestamp (ISO-8601 or Unix epoch).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
          description: "Maximum number of matching listens to return (1-200, default 50).",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "get_listening_stats",
    title: "Get Listening Stats",
    description:
      "Return summary listening statistics (total listens, music listens, presenter links, unique artists/tracks, top artists, top tracks, source/service breakdown, and radio station breakdown), optionally filtered to a time window. Excludes radio presenter-link pseudo-tracks from top artists/tracks by default.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        start_time: {
          oneOf: [{ type: "string" }, { type: "number" }],
          description: "Optional lower bound timestamp (ISO-8601 or Unix epoch).",
        },
        end_time: {
          oneOf: [{ type: "string" }, { type: "number" }],
          description: "Optional upper bound timestamp (ISO-8601 or Unix epoch).",
        },
        top_limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 10,
          description: "Number of top artists/tracks to include (1-50, default 10).",
        },
        include_presenter_links: {
          type: "boolean",
          default: false,
          description:
            "Set true to include radio presenter-link pseudo-tracks in top artists/tracks and unique counts (default false).",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
] as const;

type JsonRpcId = string | number | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcResult(id: JsonRpcId, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function rpcError(id: JsonRpcId, code: number, message: string, status = 200): Response {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });
}

interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

function toolOk(data: unknown): ToolCallResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function toolError(message: string): ToolCallResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function parseIntArg(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function parseTimestampArg(value: unknown, field: string): number {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`${field} must be an ISO-8601 string or Unix timestamp number.`);
  }
  return parseFlexibleTimestamp(value);
}

function formatListenItem(row: ListenRow, referenceStartSec?: number) {
  const source =
    row.source ?? row.music_service_name ?? row.music_service ?? row.media_player ?? null;

  return {
    listened_at: row.listened_at,
    listened_at_iso: formatIsoUtc(row.listened_at),
    ...(referenceStartSec !== undefined
      ? { offset_from_start: formatOffset(row.listened_at - referenceStartSec) }
      : {}),
    artist: row.artist_name,
    track: row.track_name,
    ...(row.release_name ? { album: row.release_name } : {}),
    ...(row.duration_ms !== null ? { duration_seconds: Math.round(row.duration_ms / 1000) } : {}),
    source,
    station: row.station ?? null,
    show: row.show ?? null,
    is_presenter_link: Boolean(row.is_presenter_link),
  };
}

async function executeTool(
  name: string,
  args: Record<string, unknown>,
  env: Env,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    if (name === "get_listens_in_window") {
      const startSec = parseTimestampArg(args.start_time, "start_time");
      const endSec = parseTimestampArg(args.end_time, "end_time");
      if (endSec < startSec) {
        return toolError("Invalid window: end_time must be greater than or equal to start_time.");
      }

      const bufferSeconds = parseIntArg(args.buffer_seconds, 120, 0, 1800, "buffer_seconds");
      const limit = parseIntArg(args.limit, 100, 1, 500, "limit");

      const queryStart = Math.max(0, startSec - bufferSeconds);
      const queryEnd = endSec + bufferSeconds;
      const rows = await getListensInWindow(env.DB, queryStart, queryEnd, limit);

      return toolOk({
        requested_window: {
          start_iso: formatIsoUtc(startSec),
          end_iso: formatIsoUtc(endSec),
          duration_minutes: Number(((endSec - startSec) / 60).toFixed(1)),
          buffer_seconds: bufferSeconds,
        },
        queried_window: {
          start_iso: formatIsoUtc(queryStart),
          end_iso: formatIsoUtc(queryEnd),
        },
        count: rows.length,
        tracks: rows.map((row) => formatListenItem(row, startSec)),
      });
    }

    if (name === "get_recent_listens") {
      const limit = parseIntArg(args.limit, 20, 1, 200, "limit");
      const [rows, nowPlaying] = await Promise.all([
        getRecentListens(env.DB, limit),
        getNowPlaying(env.DB),
      ]);

      return toolOk({
        now_playing: nowPlaying
          ? {
              updated_at: nowPlaying.updated_at,
              updated_at_iso: formatIsoUtc(nowPlaying.updated_at),
              artist: nowPlaying.artist_name,
              track: nowPlaying.track_name,
              ...(nowPlaying.release_name ? { album: nowPlaying.release_name } : {}),
              source:
                nowPlaying.source ??
                nowPlaying.music_service_name ??
                nowPlaying.music_service ??
                nowPlaying.media_player ??
                null,
              station: nowPlaying.station ?? null,
              show: nowPlaying.show ?? null,
              is_presenter_link: Boolean(nowPlaying.is_presenter_link),
            }
          : null,
        count: rows.length,
        tracks: rows.map((row) => formatListenItem(row)),
      });
    }

    if (name === "search_listens") {
      if (typeof args.query !== "string" || args.query.trim().length === 0 || args.query.length > 200) {
        return toolError("query must be a non-empty string up to 200 characters.");
      }
      const query = args.query.trim();
      const startSec =
        args.start_time !== undefined ? parseTimestampArg(args.start_time, "start_time") : undefined;
      const endSec =
        args.end_time !== undefined ? parseTimestampArg(args.end_time, "end_time") : undefined;
      if (startSec !== undefined && endSec !== undefined && endSec < startSec) {
        return toolError("Invalid window: end_time must be greater than or equal to start_time.");
      }
      const limit = parseIntArg(args.limit, 50, 1, 200, "limit");

      const rows = await searchListens(env.DB, query, limit, { startSec, endSec });
      return toolOk({
        query,
        count: rows.length,
        tracks: rows.map((row) => formatListenItem(row)),
      });
    }

    if (name === "get_listening_stats") {
      const startSec =
        args.start_time !== undefined ? parseTimestampArg(args.start_time, "start_time") : undefined;
      const endSec =
        args.end_time !== undefined ? parseTimestampArg(args.end_time, "end_time") : undefined;
      if (startSec !== undefined && endSec !== undefined && endSec < startSec) {
        return toolError("Invalid window: end_time must be greater than or equal to start_time.");
      }
      const topLimit = parseIntArg(args.top_limit, 10, 1, 50, "top_limit");
      const includePresenterLinks =
        typeof args.include_presenter_links === "boolean" ? args.include_presenter_links : false;

      const stats = await getListeningStats(env.DB, topLimit, {
        startSec,
        endSec,
        includePresenterLinks,
      });
      return toolOk({
        ...(startSec !== undefined || endSec !== undefined
          ? {
              window: {
                ...(startSec !== undefined ? { start_iso: formatIsoUtc(startSec) } : {}),
                ...(endSec !== undefined ? { end_iso: formatIsoUtc(endSec) } : {}),
              },
            }
          : {}),
        ...stats,
      });
    }

    return toolError(`Unknown tool: ${name}`);
  } catch (err) {
    return toolError(err instanceof Error ? err.message : "Tool execution failed.");
  }
}

function isOriginAllowed(request: Request): boolean {
  const originHeader = request.headers.get("Origin");
  if (!originHeader) {
    // Non-browser MCP clients do not send an Origin header
    return true;
  }

  try {
    const originUrl = new URL(originHeader);
    const requestUrl = new URL(request.url);
    const allowedHosts = new Set([
      "localhost",
      "127.0.0.1",
      "[::1]",
      requestUrl.hostname,
    ]);
    return allowedHosts.has(originUrl.hostname);
  } catch {
    return false;
  }
}

/**
 * Stateless MCP Streamable HTTP handler (JSON-RPC 2.0 over POST /mcp).
 */
export async function handleMcpRequest(request: Request, env: Env): Promise<Response> {
  if (!isOriginAllowed(request)) {
    return Response.json({ error: "Forbidden origin" }, { status: 403 });
  }

  // Stateless server does not open unsolicited SSE streams or maintain sessions
  if (request.method === "GET" || request.method === "DELETE") {
    return Response.json(
      {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed on stateless MCP server." },
        id: null,
      },
      { status: 405, headers: { Allow: "POST" } },
    );
  }

  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "POST" } });
  }

  let body: unknown;
  try {
    body = await readBoundedJson(request, 256 * 1024);
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }

  if (!isRecord(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return rpcError(null, -32600, "Invalid Request", 400);
  }

  const hasId = "id" in body && body.id !== undefined;
  const id: JsonRpcId =
    typeof body.id === "string" || typeof body.id === "number" || body.id === null
      ? body.id
      : null;
  const method = body.method;
  const params = isRecord(body.params) ? body.params : {};

  // JSON-RPC notifications (no id) -> 202 Accepted
  if (!hasId) {
    return new Response(null, { status: 202 });
  }

  if (method === "initialize") {
    const requestedVersion =
      typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    const negotiatedVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
      requestedVersion,
    )
      ? requestedVersion
      : DEFAULT_PROTOCOL_VERSION;

    return rpcResult(id, {
      protocolVersion: negotiatedVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: "music-scrobble-mcp",
        version: "1.0.0",
      },
    });
  }

  if (method === "ping") {
    return rpcResult(id, {});
  }

  if (method === "tools/list") {
    return rpcResult(id, { tools: MCP_TOOLS });
  }

  if (method === "tools/call") {
    const toolName = params.name;
    if (typeof toolName !== "string" || toolName.length === 0) {
      return rpcError(id, -32602, "Invalid params: missing tool name.");
    }
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};

    console.log(JSON.stringify({ event: "mcp_tool_call", tool: toolName }));
    const result = await executeTool(toolName, toolArgs, env);
    return rpcResult(id, result);
  }

  return rpcError(id, -32601, `Method not found: ${method}`);
}
