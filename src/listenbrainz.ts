import { extractAuthToken, verifySecret } from "./auth";
import {
  computeTrackSyncTiming,
  DEFAULT_BBC_FALLBACK_NUDGE_MS,
  DEFAULT_BBC_STREAM_BUFFER_MS,
  findBbcStationConfig,
  lookupBbcLiveListen,
  parseEnvOffsetMs,
  type BbcLiveMatch,
} from "./bbc-live";
import {
  deleteListen,
  getListenCount,
  getListenTimeBounds,
  getRecentListens,
  insertListens,
  resolveShowForListen,
  upsertNowPlaying,
  upsertStationShow,
  type ListenInput,
  type ListenRow,
  type NowPlayingInput,
} from "./db";
import {
  deriveListenMetadata,
  isTimestampInShowWindow,
  parsePresenterShow,
  type ParsedPresenterShow,
} from "./metadata";
import { getNowPlayingHubStub } from "./now-playing-hub";

const MAX_BODY_BYTES = 512 * 1024; // 512 KiB cap to protect Worker memory
const MAX_BATCH_SIZE = 500;

class BodyTooLargeError extends Error {}
class InvalidJsonError extends Error {}

function jsonError(code: number, error: string): Response {
  return Response.json({ code, error }, { status: code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optString(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function optNonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function extractDurationMs(info: Record<string, unknown> | null): number | null {
  if (!info) return null;
  const durationMs = optNonNegInt(info.duration_ms);
  if (durationMs !== null) return durationMs;
  if (typeof info.duration === "number" && Number.isFinite(info.duration) && info.duration >= 0) {
    return Math.round(info.duration * 1000);
  }
  return null;
}

function extractStringArray(value: unknown, maxItems: number, maxLen: number): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value.slice(0, maxItems)) {
    const s = optString(entry, maxLen);
    if (s) out.push(s);
  }
  return out.length > 0 ? out : null;
}

export async function readBoundedJson(
  request: Request,
  maxBytes = MAX_BODY_BYTES,
): Promise<unknown> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new BodyTooLargeError();
    }
  }

  const reader = request.body?.getReader();
  if (!reader) {
    throw new InvalidJsonError("Empty request body");
  }

  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder().decode(merged));
  } catch {
    throw new InvalidJsonError("Malformed JSON body");
  }
}

interface ParsedTrackMeta {
  artist_name: string;
  track_name: string;
  release_name: string | null;
  additional_info: Record<string, unknown> | null;
}

function parseTrackMetadata(raw: unknown): ParsedTrackMeta | null {
  if (!isRecord(raw)) return null;
  const artist_name = optString(raw.artist_name, 512);
  const track_name = optString(raw.track_name, 512);
  if (!artist_name || !track_name) return null;

  const release_name = optString(raw.release_name, 512);
  const additional_info = isRecord(raw.additional_info) ? raw.additional_info : null;

  return { artist_name, track_name, release_name, additional_info };
}

function toListenBrainzFormat(row: ListenRow, username: string) {
  let extraInfo: Record<string, unknown> = {};
  if (row.additional_info) {
    try {
      const parsed: unknown = JSON.parse(row.additional_info);
      if (isRecord(parsed)) {
        extraInfo = parsed;
      }
    } catch {
      extraInfo = {};
    }
  }

  return {
    listened_at: row.listened_at,
    inserted_at: row.created_at,
    user_name: username,
    recording_msid: `scrobble-${row.id}`,
    track_metadata: {
      artist_name: row.artist_name,
      track_name: row.track_name,
      ...(row.release_name ? { release_name: row.release_name } : {}),
      additional_info: {
        ...extraInfo,
        ...(row.duration_ms !== null ? { duration_ms: row.duration_ms } : {}),
        ...(row.media_player ? { media_player: row.media_player } : {}),
        ...(row.music_service ? { music_service: row.music_service } : {}),
        ...(row.music_service_name ? { music_service_name: row.music_service_name } : {}),
        ...(row.submission_client ? { submission_client: row.submission_client } : {}),
        ...(row.origin_url ? { origin_url: row.origin_url } : {}),
      },
    },
  };
}

export async function handleListenBrainzRequest(
  request: Request,
  env: Env,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const username = env.LISTENER_USERNAME || "listener";

  // 1. GET /1/validate-token (called by Pano Scrobbler when adding Custom ListenBrainz)
  if (path === "/1/validate-token" && request.method === "GET") {
    const token = extractAuthToken(request, "Token", "token");
    const valid = await verifySecret(token, env.SCROBBLE_TOKEN);

    console.log(
      JSON.stringify({
        event: "listenbrainz_validate_token",
        valid,
      }),
    );

    if (!valid) {
      return Response.json({
        code: 200,
        message: "Token invalid.",
        valid: false,
      });
    }

    return Response.json({
      code: 200,
      message: "Token valid.",
      valid: true,
      user_name: username,
    });
  }

  // 2. POST /1/submit-listens
  if (path === "/1/submit-listens" && request.method === "POST") {
    const token = extractAuthToken(request, "Token");
    const valid = await verifySecret(token, env.SCROBBLE_TOKEN);
    if (!valid) {
      console.log(JSON.stringify({ event: "listenbrainz_auth_failed", path }));
      return jsonError(401, "You need to provide an Authorization header.");
    }

    let rawBody: unknown;
    try {
      rawBody = await readBoundedJson(request);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return jsonError(413, "Payload exceeds maximum allowed size.");
      }
      return jsonError(400, err instanceof Error ? err.message : "Invalid JSON.");
    }

    if (!isRecord(rawBody)) {
      return jsonError(400, "Invalid ListenBrainz payload: expected JSON object.");
    }

    const listenType = rawBody.listen_type;
    if (listenType !== "single" && listenType !== "playing_now" && listenType !== "import") {
      return jsonError(400, "Invalid listen_type: must be 'single', 'playing_now', or 'import'.");
    }

    if (
      !Array.isArray(rawBody.payload) ||
      rawBody.payload.length === 0 ||
      rawBody.payload.length > MAX_BATCH_SIZE
    ) {
      return jsonError(
        400,
        `Invalid payload: expected array with 1 to ${MAX_BATCH_SIZE} items.`,
      );
    }

    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);

    if (listenType === "playing_now") {
      const first = rawBody.payload[0];
      if (!isRecord(first)) {
        return jsonError(400, "Invalid playing_now item.");
      }
      const meta = parseTrackMetadata(first.track_metadata);
      if (!meta) {
        return jsonError(400, "Invalid track_metadata in playing_now payload.");
      }

      const info = meta.additional_info;
      const mediaPlayer = optString(info?.media_player, 256);
      const musicService = optString(info?.music_service, 256);
      const musicServiceName = optString(info?.music_service_name, 256);
      const derived = deriveListenMetadata({
        artist_name: meta.artist_name,
        track_name: meta.track_name,
        release_name: meta.release_name,
        media_player: mediaPlayer,
        music_service: musicService,
        music_service_name: musicServiceName,
      });

      // Presenter links update the active radio show without replacing the playing song
      if (derived.is_presenter_link) {
        const parsedShow = derived.station ? parsePresenterShow(meta.artist_name) : null;
        if (derived.station && parsedShow) {
          await upsertStationShow(env.DB, derived.station, parsedShow, nowSec);
          try {
            await getNowPlayingHubStub(env).publishShowUpdated(derived.station, parsedShow.show);
          } catch (err) {
            console.error(
              JSON.stringify({
                event: "now_playing_show_broadcast_failed",
                error: err instanceof Error ? err.message : "Unknown error",
              }),
            );
          }
        }
        console.log(
          JSON.stringify({
            event: "scrobble_playing_now_presenter_link",
            station: derived.station,
            show: parsedShow?.show ?? null,
          }),
        );
        return Response.json({ status: "ok" });
      }

      const runtimeEnv = env as Env & {
        BBC_LIVE_LOOKUP?: string;
        BBC_STREAM_BUFFER_MS?: string;
        BBC_FALLBACK_NUDGE_MS?: string;
      };

      let station = derived.station;
      let activeShow = await resolveShowForListen(env.DB, station, nowSec);
      let bbcMatch: BbcLiveMatch | null = null;

      const shouldLookupBbc =
        runtimeEnv.BBC_LIVE_LOOKUP !== "false" &&
        ((!station && derived.source?.toLowerCase() === "bbc sounds") ||
          (station !== null && findBbcStationConfig(station) !== null));

      if (shouldLookupBbc) {
        try {
          bbcMatch = await lookupBbcLiveListen({
            artist_name: meta.artist_name,
            track_name: meta.track_name,
            listen_sec: nowSec,
            knownStation: station,
          });
          if (bbcMatch) {
            station = bbcMatch.station;
            activeShow = bbcMatch.show ?? activeShow;
            if (bbcMatch.parsedShow) {
              await upsertStationShow(env.DB, bbcMatch.station, bbcMatch.parsedShow, nowSec);
            }
            if (bbcMatch.isPresenterLink) {
              if (bbcMatch.show) {
                try {
                  await getNowPlayingHubStub(env).publishShowUpdated(bbcMatch.station, bbcMatch.show);
                } catch (err) {
                  console.error(
                    JSON.stringify({
                      event: "now_playing_show_broadcast_failed",
                      error: err instanceof Error ? err.message : "Unknown error",
                    }),
                  );
                }
              }
              console.log(
                JSON.stringify({
                  event: "scrobble_playing_now_bbc_presenter_link",
                  station: bbcMatch.station,
                  show: bbcMatch.show,
                }),
              );
              return Response.json({ status: "ok" });
            }
          }
        } catch (err) {
          console.error(
            JSON.stringify({
              event: "bbc_live_lookup_failed",
              error: err instanceof Error ? err.message : "Unknown error",
            }),
          );
        }
      }

      const timing = computeTrackSyncTiming({
        nowMs,
        durationMs: extractDurationMs(info),
        station,
        source: derived.source,
        bbcMatch,
        bbcStreamBufferMs: parseEnvOffsetMs(
          runtimeEnv.BBC_STREAM_BUFFER_MS,
          DEFAULT_BBC_STREAM_BUFFER_MS,
        ),
        bbcFallbackNudgeMs: parseEnvOffsetMs(
          runtimeEnv.BBC_FALLBACK_NUDGE_MS,
          DEFAULT_BBC_FALLBACK_NUDGE_MS,
        ),
      });

      const nowPlayingItem: NowPlayingInput = {
        updated_at: nowSec,
        artist_name: meta.artist_name,
        track_name: meta.track_name,
        release_name: meta.release_name,
        duration_ms: timing.duration_ms,
        media_player: mediaPlayer,
        music_service: musicService,
        music_service_name: musicServiceName,
        source: derived.source,
        station,
        show: activeShow,
        is_presenter_link: false,
      };
      await upsertNowPlaying(env.DB, nowPlayingItem);

      try {
        await getNowPlayingHubStub(env).publishNowPlaying({
          ...nowPlayingItem,
          started_at_ms: timing.started_at_ms,
          sync_source: timing.sync_source,
          sync_offset_ms: timing.sync_offset_ms,
        });
      } catch (err) {
        console.error(
          JSON.stringify({
            event: "now_playing_broadcast_failed",
            error: err instanceof Error ? err.message : "Unknown error",
          }),
        );
      }

      console.log(
        JSON.stringify({
          event: "scrobble_playing_now",
          sync_source: timing.sync_source,
          sync_offset_ms: timing.sync_offset_ms,
        }),
      );
      return Response.json({ status: "ok" });
    }

    const rows: ListenInput[] = [];
    const batchShowAnchors: Array<ParsedPresenterShow & { station: string; seenAt: number }> = [];

    for (const item of rawBody.payload) {
      if (!isRecord(item)) {
        return jsonError(400, "Each listen item must be an object.");
      }
      const meta = parseTrackMetadata(item.track_metadata);
      if (!meta) {
        return jsonError(400, "Each listen item must include artist_name and track_name.");
      }

      let listenedAt = nowSec;
      if (item.listened_at !== undefined) {
        if (
          typeof item.listened_at !== "number" ||
          !Number.isInteger(item.listened_at) ||
          item.listened_at <= 0
        ) {
          return jsonError(400, "listened_at must be a positive integer Unix timestamp.");
        }
        listenedAt = item.listened_at;
      }

      const info = meta.additional_info;
      const artistMbids = extractStringArray(info?.artist_mbids, 50, 128);
      const mediaPlayer = optString(info?.media_player, 256);
      const musicService = optString(info?.music_service, 256);
      const musicServiceName = optString(info?.music_service_name, 256);
      const derived = deriveListenMetadata({
        artist_name: meta.artist_name,
        track_name: meta.track_name,
        release_name: meta.release_name,
        media_player: mediaPlayer,
        music_service: musicService,
        music_service_name: musicServiceName,
      });

      let show: string | null = null;
      if (derived.is_presenter_link && derived.station) {
        const parsedShow = parsePresenterShow(meta.artist_name);
        if (parsedShow) {
          show = parsedShow.show;
          batchShowAnchors.push({ station: derived.station, seenAt: listenedAt, ...parsedShow });
        }
      }

      rows.push({
        listened_at: listenedAt,
        artist_name: meta.artist_name,
        track_name: meta.track_name,
        release_name: meta.release_name,
        duration_ms: extractDurationMs(info),
        media_player: mediaPlayer,
        music_service: musicService,
        music_service_name: musicServiceName,
        submission_client: optString(info?.submission_client, 256),
        origin_url: optString(info?.origin_url, 2048),
        recording_mbid: optString(info?.recording_mbid, 128),
        release_mbid: optString(info?.release_mbid, 128),
        artist_mbids: artistMbids ? JSON.stringify(artistMbids) : null,
        additional_info: info ? JSON.stringify(info) : null,
        source: derived.source,
        station: derived.station,
        show,
        is_presenter_link: derived.is_presenter_link,
      });
    }

    // Persist any presenter show anchors first, then resolve `show` for music tracks
    for (const anchor of batchShowAnchors) {
      await upsertStationShow(env.DB, anchor.station, anchor, anchor.seenAt);
    }

    const bbcLookupEnabled =
      (env as Env & { BBC_LIVE_LOOKUP?: string }).BBC_LIVE_LOOKUP !== "false";

    for (const row of rows) {
      if (
        !row.station &&
        !row.is_presenter_link &&
        row.source?.toLowerCase() === "bbc sounds" &&
        bbcLookupEnabled &&
        Math.abs(nowSec - row.listened_at) <= 20 * 60
      ) {
        try {
          const bbcMatch = await lookupBbcLiveListen({
            artist_name: row.artist_name,
            track_name: row.track_name,
            listen_sec: row.listened_at,
          });
          if (bbcMatch) {
            row.station = bbcMatch.station;
            row.show = bbcMatch.show;
            if (bbcMatch.isPresenterLink) {
              row.is_presenter_link = true;
            }
            if (bbcMatch.parsedShow) {
              await upsertStationShow(env.DB, bbcMatch.station, bbcMatch.parsedShow, row.listened_at);
            }
          }
        } catch (err) {
          console.error(
            JSON.stringify({
              event: "bbc_live_lookup_failed",
              error: err instanceof Error ? err.message : "Unknown error",
            }),
          );
        }
      }

      if (row.station && !row.show) {
        const batchMatch = batchShowAnchors.find(
          (a) =>
            a.station === row.station &&
            isTimestampInShowWindow(row.listened_at, a.seenAt, a.start_minutes, a.end_minutes),
        );
        row.show =
          batchMatch?.show ?? (await resolveShowForListen(env.DB, row.station, row.listened_at));
      }
    }

    const { inserted, duplicates } = await insertListens(env.DB, rows);

    if (inserted > 0 || batchShowAnchors.length > 0) {
      try {
        const hub = getNowPlayingHubStub(env);
        const latestAnchor = batchShowAnchors[batchShowAnchors.length - 1];
        if (latestAnchor) {
          await hub.publishShowUpdated(latestAnchor.station, latestAnchor.show);
        } else {
          await hub.publishListensUpdated();
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            event: "recent_listens_broadcast_failed",
            error: err instanceof Error ? err.message : "Unknown error",
          }),
        );
      }
    }

    console.log(
      JSON.stringify({
        event: "scrobble_submitted",
        listen_type: listenType,
        received: rows.length,
        inserted,
        duplicates,
      }),
    );

    return Response.json({ status: "ok" });
  }

  // 3. POST /1/delete-listen
  if (path === "/1/delete-listen" && request.method === "POST") {
    const token = extractAuthToken(request, "Token");
    const valid = await verifySecret(token, env.SCROBBLE_TOKEN);
    if (!valid) {
      return jsonError(401, "You need to provide an Authorization header.");
    }

    let rawBody: unknown;
    try {
      rawBody = await readBoundedJson(request);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return jsonError(413, "Payload exceeds maximum allowed size.");
      }
      return jsonError(400, "Invalid JSON.");
    }

    if (
      !isRecord(rawBody) ||
      typeof rawBody.listened_at !== "number" ||
      !Number.isInteger(rawBody.listened_at) ||
      rawBody.listened_at <= 0
    ) {
      return jsonError(400, "Invalid delete-listen payload.");
    }

    const deleted = await deleteListen(
      env.DB,
      rawBody.listened_at,
      typeof rawBody.recording_msid === "string" ? rawBody.recording_msid : undefined,
    );
    if (deleted > 0) {
      try {
        await getNowPlayingHubStub(env).publishListensUpdated();
      } catch (err) {
        console.error(
          JSON.stringify({
            event: "recent_listens_broadcast_failed",
            error: err instanceof Error ? err.message : "Unknown error",
          }),
        );
      }
    }
    console.log(JSON.stringify({ event: "scrobble_deleted", deleted }));
    return Response.json({ status: "ok" });
  }

  // 4. GET /1/user/:user/listens (auth-gated for security)
  const listensMatch = /^\/1\/user\/([^/]+)\/listens$/.exec(path);
  if (listensMatch && request.method === "GET") {
    const token = extractAuthToken(request, "Token");
    const valid = await verifySecret(token, env.SCROBBLE_TOKEN);
    if (!valid) {
      return jsonError(401, "Authorization required.");
    }

    const countParam = Number(url.searchParams.get("count") ?? "25");
    const limit = Number.isFinite(countParam)
      ? Math.min(Math.max(Math.trunc(countParam), 1), 100)
      : 25;

    const minTsParam = url.searchParams.get("min_ts");
    const maxTsParam = url.searchParams.get("max_ts");
    const minTs = minTsParam !== null && /^\d+$/.test(minTsParam) ? Number(minTsParam) : undefined;
    const maxTs = maxTsParam !== null && /^\d+$/.test(maxTsParam) ? Number(maxTsParam) : undefined;

    const [rows, bounds] = await Promise.all([
      getRecentListens(env.DB, limit, { minTs, maxTs }),
      getListenTimeBounds(env.DB),
    ]);

    return Response.json({
      payload: {
        count: rows.length,
        latest_listen_ts: bounds.latest,
        oldest_listen_ts: bounds.oldest,
        user_id: username,
        listens: rows.map((row) => toListenBrainzFormat(row, username)),
      },
    });
  }

  // 5. GET /1/user/:user/listen-count (auth-gated for security)
  const countMatch = /^\/1\/user\/([^/]+)\/listen-count$/.exec(path);
  if (countMatch && request.method === "GET") {
    const token = extractAuthToken(request, "Token");
    const valid = await verifySecret(token, env.SCROBBLE_TOKEN);
    if (!valid) {
      return jsonError(401, "Authorization required.");
    }

    const count = await getListenCount(env.DB);
    return Response.json({ payload: { count } });
  }

  return null;
}
