import { DurableObject } from "cloudflare:workers";
import {
  getNowPlaying,
  getRecentListens,
  type ListenRow,
  type NowPlayingInput,
  type NowPlayingRow,
} from "./db";
import { deriveListenMetadata } from "./metadata";
import { formatIsoUtc } from "./time";

const DEFAULT_NOW_PLAYING_TTL_SEC = 600; // 10 minutes
const MIN_NOW_PLAYING_TTL_SEC = 120; // 2 minutes
const MAX_NOW_PLAYING_TTL_SEC = 900; // 15 minutes
const RECENT_LISTENS_LIMIT = 10;
const STATE_SCHEMA_VERSION = 3;

export interface LiveTrack {
  artist_name: string;
  track_name: string;
  release_name: string | null;
  duration_ms: number | null;
  media_player: string | null;
  music_service: string | null;
  music_service_name: string | null;
  source: string | null;
  station: string | null;
  show: string | null;
  is_presenter_link: boolean;
}

export interface LiveNowPlaying extends LiveTrack {
  updated_at: number;
  updated_at_iso: string;
}

export interface LiveRecentListen extends LiveTrack {
  listened_at: number;
  listened_at_iso: string;
}

export interface NowPlayingSnapshot {
  type: "snapshot" | "update";
  is_playing: boolean;
  now_playing: LiveNowPlaying | null;
  recent_listens: LiveRecentListen[];
  viewers: number;
  server_time: number;
}

interface StoredLiveState {
  version?: number;
  hydrated: boolean;
  now_playing: LiveNowPlaying | null;
  expires_at: number | null;
  recent_listens: LiveRecentListen[];
}

function toLiveNowPlaying(row: NowPlayingInput | NowPlayingRow): LiveNowPlaying {
  const derived = deriveListenMetadata(row);
  const source = row.source !== undefined ? row.source : derived.source;
  const station = row.station !== undefined ? row.station : derived.station;
  const isPresenterLink =
    row.is_presenter_link !== undefined
      ? Boolean(row.is_presenter_link)
      : derived.is_presenter_link;

  return {
    artist_name: row.artist_name,
    track_name: row.track_name,
    release_name: row.release_name,
    duration_ms: row.duration_ms,
    media_player: row.media_player,
    music_service: row.music_service,
    music_service_name: row.music_service_name,
    source,
    station,
    show: row.show ?? null,
    is_presenter_link: isPresenterLink,
    updated_at: row.updated_at,
    updated_at_iso: formatIsoUtc(row.updated_at),
  };
}

function toLiveRecentListen(row: ListenRow): LiveRecentListen {
  const derived = deriveListenMetadata(row);
  return {
    artist_name: row.artist_name,
    track_name: row.track_name,
    release_name: row.release_name,
    duration_ms: row.duration_ms,
    media_player: row.media_player,
    music_service: row.music_service,
    music_service_name: row.music_service_name,
    source: row.source ?? derived.source,
    station: row.station ?? derived.station,
    show: row.show ?? null,
    is_presenter_link:
      row.is_presenter_link !== undefined
        ? Boolean(row.is_presenter_link)
        : derived.is_presenter_link,
    listened_at: row.listened_at,
    listened_at_iso: formatIsoUtc(row.listened_at),
  };
}

function computeExpirySec(updatedAtSec: number, durationMs: number | null): number {
  if (durationMs !== null && durationMs > 0) {
    const ttl = Math.min(
      Math.max(Math.ceil(durationMs / 1000) + 90, MIN_NOW_PLAYING_TTL_SEC),
      MAX_NOW_PLAYING_TTL_SEC,
    );
    return updatedAtSec + ttl;
  }
  return updatedAtSec + DEFAULT_NOW_PLAYING_TTL_SEC;
}

export class NowPlayingHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // Handle lightweight keepalive pings at the edge without waking the Durable Object
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS live_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          payload TEXT NOT NULL
        )
      `);
    });
  }

  private readStoredState(): StoredLiveState | null {
    const rows = this.ctx.storage.sql
      .exec<{ payload: string }>("SELECT payload FROM live_state WHERE id = 1")
      .toArray();
    const first = rows[0];
    if (!first) return null;
    try {
      return JSON.parse(first.payload) as StoredLiveState;
    } catch {
      return null;
    }
  }

  private writeStoredState(state: StoredLiveState): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO live_state (id, payload) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`,
      JSON.stringify(state),
    );
  }

  private pruneExpired(state: StoredLiveState, nowSec: number): boolean {
    if (state.now_playing && state.expires_at !== null && nowSec >= state.expires_at) {
      state.now_playing = null;
      state.expires_at = null;
      return true;
    }
    return false;
  }

  private async ensureHydrated(): Promise<StoredLiveState> {
    const nowSec = Math.floor(Date.now() / 1000);
    const existing = this.readStoredState();
    if (existing?.hydrated && existing.version === STATE_SCHEMA_VERSION) {
      if (this.pruneExpired(existing, nowSec)) {
        this.writeStoredState(existing);
      }
      return existing;
    }

    const [nowPlayingRow, recentRows] = await Promise.all([
      getNowPlaying(this.env.DB, DEFAULT_NOW_PLAYING_TTL_SEC),
      getRecentListens(this.env.DB, RECENT_LISTENS_LIMIT, { excludePresenterLinks: true }),
    ]);

    const nowPlaying =
      nowPlayingRow && !nowPlayingRow.is_presenter_link ? toLiveNowPlaying(nowPlayingRow) : null;
    const expiresAt = nowPlaying
      ? computeExpirySec(nowPlaying.updated_at, nowPlaying.duration_ms)
      : null;

    const state: StoredLiveState = {
      version: STATE_SCHEMA_VERSION,
      hydrated: true,
      now_playing: nowPlaying && expiresAt !== null && nowSec < expiresAt ? nowPlaying : null,
      expires_at: nowPlaying && expiresAt !== null && nowSec < expiresAt ? expiresAt : null,
      recent_listens: recentRows.map(toLiveRecentListen),
    };

    this.writeStoredState(state);
    if (state.expires_at !== null) {
      await this.ctx.storage.setAlarm(state.expires_at * 1000);
    }
    return state;
  }

  private buildSnapshot(
    state: StoredLiveState,
    type: "snapshot" | "update",
    viewersOverride?: number,
  ): NowPlayingSnapshot {
    const nowSec = Math.floor(Date.now() / 1000);
    const active =
      state.now_playing !== null && (state.expires_at === null || nowSec < state.expires_at);

    return {
      type,
      is_playing: active,
      now_playing: active ? state.now_playing : null,
      recent_listens: state.recent_listens,
      viewers: viewersOverride ?? this.ctx.getWebSockets().length,
      server_time: nowSec,
    };
  }

  private broadcastMessage(payload: string, exclude?: WebSocket): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      try {
        ws.send(payload);
      } catch {
        try {
          ws.close(1011, "Send failed");
        } catch {
          // Ignore already-closed sockets
        }
      }
    }
  }

  private broadcastViewers(exclude?: WebSocket, countOverride?: number): void {
    const sockets = this.ctx.getWebSockets();
    const viewers = countOverride ?? sockets.length;
    if (sockets.length === 0 || (sockets.length === 1 && sockets[0] === exclude)) {
      return;
    }
    this.broadcastMessage(JSON.stringify({ type: "viewers", viewers }), exclude);
  }

  async getSnapshot(): Promise<NowPlayingSnapshot> {
    const state = await this.ensureHydrated();
    return this.buildSnapshot(state, "snapshot");
  }

  async publishNowPlaying(input: NowPlayingInput): Promise<void> {
    const state = await this.ensureHydrated();
    const live = toLiveNowPlaying(input);
    const expiresAt = computeExpirySec(live.updated_at, live.duration_ms);

    state.now_playing = live;
    state.expires_at = expiresAt;
    this.writeStoredState(state);

    await this.ctx.storage.setAlarm(expiresAt * 1000);

    const message = JSON.stringify(this.buildSnapshot(state, "update"));
    this.broadcastMessage(message);
  }

  async publishListensUpdated(): Promise<void> {
    const [state, recentRows] = await Promise.all([
      this.ensureHydrated(),
      getRecentListens(this.env.DB, RECENT_LISTENS_LIMIT, { excludePresenterLinks: true }),
    ]);

    const nowSec = Math.floor(Date.now() / 1000);
    this.pruneExpired(state, nowSec);
    state.recent_listens = recentRows.map(toLiveRecentListen);
    this.writeStoredState(state);

    const message = JSON.stringify(this.buildSnapshot(state, "update"));
    this.broadcastMessage(message);
  }

  async publishShowUpdated(station: string, show: string): Promise<void> {
    const [state, recentRows] = await Promise.all([
      this.ensureHydrated(),
      getRecentListens(this.env.DB, RECENT_LISTENS_LIMIT, { excludePresenterLinks: true }),
    ]);

    const nowSec = Math.floor(Date.now() / 1000);
    this.pruneExpired(state, nowSec);
    if (state.now_playing && state.now_playing.station === station) {
      state.now_playing.show = show;
    }
    state.recent_listens = recentRows.map(toLiveRecentListen);
    this.writeStoredState(state);

    const message = JSON.stringify(this.buildSnapshot(state, "update"));
    this.broadcastMessage(message);
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      if (request.method !== "GET") {
        return new Response("Method Not Allowed", { status: 405 });
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      this.ctx.acceptWebSocket(server);

      const state = await this.ensureHydrated();
      const snapshot = this.buildSnapshot(state, "snapshot");
      server.send(JSON.stringify(snapshot));
      this.broadcastViewers(server, snapshot.viewers);

      return new Response(null, {
        status: 101,
        webSocket: client,
      });
    }

    if (request.method === "GET") {
      const snapshot = await this.getSnapshot();
      return Response.json(snapshot);
    }

    return Response.json({ error: "Method Not Allowed" }, { status: 405 });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    const trimmed = message.trim();
    if (trimmed === "refresh" || trimmed === '{"type":"refresh"}') {
      const snapshot = await this.getSnapshot();
      ws.send(JSON.stringify(snapshot));
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
    const remaining = Math.max(0, this.ctx.getWebSockets().length - 1);
    this.broadcastViewers(ws, remaining);
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Ignore already-closed sockets
    }
    const remaining = Math.max(0, this.ctx.getWebSockets().length - 1);
    this.broadcastViewers(ws, remaining);
  }

  override async alarm(): Promise<void> {
    const state = this.readStoredState();
    if (!state || !state.now_playing || state.expires_at === null) {
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec < state.expires_at) {
      await this.ctx.storage.setAlarm(state.expires_at * 1000);
      return;
    }

    state.now_playing = null;
    state.expires_at = null;
    this.writeStoredState(state);

    const message = JSON.stringify(this.buildSnapshot(state, "update"));
    this.broadcastMessage(message);
  }
}

export function getNowPlayingHubStub(env: Env): DurableObjectStub<NowPlayingHub> {
  return env.NOW_PLAYING_HUB.getByName("main");
}
