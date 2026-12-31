import type { ParsedPresenterShow } from "./metadata";

export interface BbcStationConfig {
  serviceId: string;
  canonical: string;
}

/**
 * BBC music stations checked when a live scrobble arrives from the BBC Sounds app
 * (which does not include station/show metadata in Android's MediaSession).
 * Listed in priority order (6 Music first).
 */
export const BBC_LIVE_STATIONS: readonly BbcStationConfig[] = [
  { serviceId: "bbc_6music", canonical: "BBC 6 Music" },
  { serviceId: "bbc_radio_two", canonical: "BBC Radio 2" },
  { serviceId: "bbc_radio_one", canonical: "BBC Radio 1" },
  { serviceId: "bbc_1xtra", canonical: "BBC Radio 1Xtra" },
  { serviceId: "bbc_radio_three", canonical: "BBC Radio 3" },
  { serviceId: "bbc_radio_scotland_fm", canonical: "BBC Radio Scotland" },
];

const RMS_BASE_URL = "https://rms.api.bbc.co.uk/v2";
const RMS_USER_AGENT = "music-scrobble-mcp/1.0 (+https://mcp.scot)";
const LOOKUP_TIMEOUT_MS = 2500;
const SEGMENTS_LIMIT = 5;

const UK_HHMM_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

interface RmsSegmentItem {
  segment_type?: string;
  titles?: {
    primary?: string | null;
    secondary?: string | null;
  };
  offset?: {
    start?: number | null;
    end?: number | null;
    label?: string | null;
    now_playing?: boolean;
  };
}

interface RmsSegmentsResponse {
  data?: RmsSegmentItem[];
}

interface RmsBroadcastItem {
  start?: string;
  end?: string;
  titles?: {
    primary?: string | null;
    secondary?: string | null;
  };
}

interface RmsBroadcastsResponse {
  data?: RmsBroadcastItem[];
}

export type SyncSource = "scrobble" | "bbc_rms" | "bbc_auto_nudge";

export const DEFAULT_SCROBBLE_LATENCY_MS = 1_500;
export const DEFAULT_BBC_STREAM_BUFFER_MS = 22_000;
export const DEFAULT_BBC_FALLBACK_NUDGE_MS = 12_000;

export interface BbcLiveMatch {
  station: string;
  show: string | null;
  parsedShow: ParsedPresenterShow | null;
  isPresenterLink: boolean;
  /** Exact UTC epoch ms when BBC studio started airing the track (broadcast.start + offset.start * 1000). */
  segmentStartMs?: number | null;
  /** Track duration in ms derived from (offset.end - offset.start) * 1000 when available. */
  segmentDurationMs?: number | null;
  /** Whether BBC RMS marks this segment as currently playing live. */
  segmentNowPlaying?: boolean;
}

export interface TrackSyncTiming {
  started_at_ms: number;
  sync_source: SyncSource;
  sync_offset_ms: number;
  duration_ms: number | null;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export function findBbcStationConfig(
  canonicalStation: string | null | undefined,
): BbcStationConfig | null {
  if (!canonicalStation) return null;
  const target = canonicalStation.trim().toLowerCase();
  return BBC_LIVE_STATIONS.find((s) => s.canonical.toLowerCase() === target) ?? null;
}

export function isBbcRadioTrack(
  station: string | null | undefined,
  source: string | null | undefined,
): boolean {
  if (station && station.trim().toLowerCase().startsWith("bbc ")) {
    return true;
  }
  if (source && source.trim().toLowerCase() === "bbc sounds") {
    return true;
  }
  return false;
}

export function parseEnvOffsetMs(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 120_000) {
    return fallbackMs;
  }
  return Math.round(parsed);
}

/**
 * Compute playback start timestamp and sync metadata for a newly received playing_now scrobble.
 *
 * - Tier 1 ("bbc_rms"): Uses BBC RMS broadcast.start + segment.offset.start + stream buffer delay
 *   when live BBC segment timing is available and within the live playback window.
 * - Tier 2 ("bbc_auto_nudge"): Applies a deterministic metadata-delay nudge for BBC Radio tracks
 *   when exact RMS segment timing is unavailable or out-of-window (e.g. catch-up / missing offset).
 * - Default ("scrobble"): Applies small client dispatch latency compensation for on-demand players.
 */
export function computeTrackSyncTiming(input: {
  nowMs: number;
  durationMs: number | null;
  station: string | null;
  source: string | null;
  bbcMatch?: BbcLiveMatch | null;
  bbcStreamBufferMs?: number;
  bbcFallbackNudgeMs?: number;
}): TrackSyncTiming {
  const bbcStreamBufferMs = input.bbcStreamBufferMs ?? DEFAULT_BBC_STREAM_BUFFER_MS;
  const bbcFallbackNudgeMs = input.bbcFallbackNudgeMs ?? DEFAULT_BBC_FALLBACK_NUDGE_MS;
  const effectiveDurationMs = input.durationMs ?? input.bbcMatch?.segmentDurationMs ?? null;

  const segStartMs = input.bbcMatch?.segmentStartMs;
  if (
    typeof segStartMs === "number" &&
    Number.isFinite(segStartMs) &&
    input.bbcMatch?.segmentNowPlaying !== false
  ) {
    const anchoredStartMs = segStartMs + bbcStreamBufferMs;
    const elapsedMs = input.nowMs - anchoredStartMs;
    const maxLiveWindowMs =
      effectiveDurationMs !== null && effectiveDurationMs > 0
        ? effectiveDurationMs + 30_000
        : 10 * 60_000;

    if (elapsedMs >= -10_000 && elapsedMs <= maxLiveWindowMs) {
      return {
        started_at_ms: anchoredStartMs,
        sync_source: "bbc_rms",
        sync_offset_ms: Math.round(elapsedMs),
        duration_ms: effectiveDurationMs,
      };
    }
  }

  if (isBbcRadioTrack(input.station, input.source)) {
    return {
      started_at_ms: input.nowMs - bbcFallbackNudgeMs,
      sync_source: "bbc_auto_nudge",
      sync_offset_ms: bbcFallbackNudgeMs,
      duration_ms: effectiveDurationMs,
    };
  }

  return {
    started_at_ms: input.nowMs - DEFAULT_SCROBBLE_LATENCY_MS,
    sync_source: "scrobble",
    sync_offset_ms: DEFAULT_SCROBBLE_LATENCY_MS,
    duration_ms: effectiveDurationMs,
  };
}

function normalizeForMatch(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘`´]/g, "'")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function looseTextMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4) {
    return a.includes(b) || b.includes(a);
  }
  return false;
}

function formatUkTimeParts(isoDate: string): { hhmm: string; minutes: number } | null {
  const ms = Date.parse(isoDate);
  if (Number.isNaN(ms)) return null;
  const parts = UK_HHMM_FORMATTER.formatToParts(new Date(ms));
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  return {
    hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    minutes: hour * 60 + minute,
  };
}

function buildParsedBroadcastShow(broadcast: RmsBroadcastItem | undefined): ParsedPresenterShow | null {
  const presenter = broadcast?.titles?.primary?.trim();
  if (!presenter) return null;

  const startParts = broadcast?.start ? formatUkTimeParts(broadcast.start) : null;
  const endParts = broadcast?.end ? formatUkTimeParts(broadcast.end) : null;

  if (startParts && endParts) {
    const slot = `${startParts.hhmm} – ${endParts.hhmm}`;
    return {
      presenter,
      slot,
      show: `${presenter} ${slot}`,
      start_minutes: startParts.minutes,
      end_minutes: endParts.minutes,
    };
  }

  return null;
}

async function fetchJsonWithCache<T>(
  url: string,
  cacheTtlSeconds: number,
  fetcher: FetchLike,
): Promise<T | null> {
  const init: RequestInit & { cf?: { cacheTtl: number; cacheEverything: boolean } } = {
    method: "GET",
    headers: {
      Accept: "application/json",
      "User-Agent": RMS_USER_AGENT,
    },
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    cf: { cacheTtl: cacheTtlSeconds, cacheEverything: true },
  };
  const res = await fetcher(url, init);
  if (!res.ok) {
    console.warn(JSON.stringify({ event: "bbc_rms_http_error", url, status: res.status }));
    return null;
  }
  return (await res.json()) as T;
}

/**
 * Look up which BBC live station, show, and broadcast segment timing is currently airing a track
 * scrobbled from BBC Sounds or Sonos. When `knownStation` is supplied, only that station is queried.
 */
export async function lookupBbcLiveListen(
  input: {
    artist_name: string;
    track_name: string;
    listen_sec: number;
    knownStation?: string | null;
  },
  fetcher: FetchLike = fetch,
): Promise<BbcLiveMatch | null> {
  const normArtist = normalizeForMatch(input.artist_name);
  const normTrack = normalizeForMatch(input.track_name);
  if (!normArtist || !normTrack) return null;

  const knownConfig = input.knownStation ? findBbcStationConfig(input.knownStation) : null;
  if (input.knownStation && !knownConfig) {
    return null;
  }
  const candidateStations: readonly BbcStationConfig[] = knownConfig
    ? [knownConfig]
    : BBC_LIVE_STATIONS;

  const segmentResults = await Promise.allSettled(
    candidateStations.map(async (station) => {
      const url = `${RMS_BASE_URL}/services/${station.serviceId}/segments/latest?limit=${SEGMENTS_LIMIT}`;
      const json = await fetchJsonWithCache<RmsSegmentsResponse>(url, 15, fetcher);
      const items = json?.data ?? [];
      const matchedItem = items.find((item) => {
        if (item.segment_type && item.segment_type !== "music") return false;
        const primary = normalizeForMatch(item.titles?.primary);
        const secondary = normalizeForMatch(item.titles?.secondary);
        return looseTextMatch(normArtist, primary) && looseTextMatch(normTrack, secondary);
      });
      return matchedItem ? { station, segment: matchedItem } : null;
    }),
  );

  let matched: { station: BbcStationConfig; segment: RmsSegmentItem } | null = null;
  for (const result of segmentResults) {
    if (result.status === "fulfilled" && result.value) {
      matched = result.value;
      break;
    }
  }

  if (!matched) {
    if (knownConfig) {
      return null;
    }

    // Check if the BBC Sounds payload is a presenter/show bumper where
    // track_name === broadcast.titles.primary (e.g. "Craig Charles") and
    // artist_name === broadcast.titles.secondary (e.g. "An uplifting mix of music...")
    const broadcastResults = await Promise.allSettled(
      candidateStations.map(async (station) => {
        const broadcastUrl = `${RMS_BASE_URL}/broadcasts/poll/${station.serviceId}`;
        const broadcastJson = await fetchJsonWithCache<RmsBroadcastsResponse>(
          broadcastUrl,
          300,
          fetcher,
        );
        const broadcasts = broadcastJson?.data ?? [];
        const listenMs = input.listen_sec * 1000;
        const activeBroadcast =
          broadcasts.find((b) => {
            const startMs = b.start ? Date.parse(b.start) : NaN;
            const endMs = b.end ? Date.parse(b.end) : NaN;
            return (
              !Number.isNaN(startMs) &&
              !Number.isNaN(endMs) &&
              listenMs >= startMs &&
              listenMs <= endMs
            );
          }) ?? broadcasts[0];

        const primary = normalizeForMatch(activeBroadcast?.titles?.primary);
        const secondary = normalizeForMatch(activeBroadcast?.titles?.secondary);
        if (!primary) return null;

        const matchesPresenterBumper =
          (normTrack === primary && (!secondary || looseTextMatch(normArtist, secondary))) ||
          (normArtist === primary && (!secondary || looseTextMatch(normTrack, secondary)));

        if (!matchesPresenterBumper) return null;

        const parsedShow = buildParsedBroadcastShow(activeBroadcast);
        const fallbackPresenter = activeBroadcast?.titles?.primary?.trim() || null;
        return {
          station: station.canonical,
          show: parsedShow?.show ?? fallbackPresenter,
          parsedShow,
          isPresenterLink: true,
        } satisfies BbcLiveMatch;
      }),
    );

    for (const result of broadcastResults) {
      if (result.status === "fulfilled" && result.value) {
        return result.value;
      }
    }

    return null;
  }

  const matchedStation = matched.station;
  const segOffset = matched.segment.offset;
  const offsetStart =
    typeof segOffset?.start === "number" && Number.isFinite(segOffset.start) && segOffset.start >= 0
      ? segOffset.start
      : null;
  const offsetEnd =
    typeof segOffset?.end === "number" && Number.isFinite(segOffset.end) && segOffset.end > 0
      ? segOffset.end
      : null;
  const segmentDurationMs =
    offsetStart !== null && offsetEnd !== null && offsetEnd > offsetStart
      ? Math.round((offsetEnd - offsetStart) * 1000)
      : null;
  const segmentNowPlaying =
    typeof segOffset?.now_playing === "boolean" ? segOffset.now_playing : undefined;

  try {
    const broadcastUrl = `${RMS_BASE_URL}/broadcasts/poll/${matchedStation.serviceId}`;
    const broadcastJson = await fetchJsonWithCache<RmsBroadcastsResponse>(
      broadcastUrl,
      300,
      fetcher,
    );
    const broadcasts = broadcastJson?.data ?? [];
    const listenMs = input.listen_sec * 1000;

    const activeBroadcast =
      broadcasts.find((b) => {
        const startMs = b.start ? Date.parse(b.start) : NaN;
        const endMs = b.end ? Date.parse(b.end) : NaN;
        return !Number.isNaN(startMs) && !Number.isNaN(endMs) && listenMs >= startMs && listenMs <= endMs;
      }) ?? broadcasts[0];

    const parsedShow = buildParsedBroadcastShow(activeBroadcast);
    const fallbackPresenter = activeBroadcast?.titles?.primary?.trim() || null;

    const broadcastStartMs = activeBroadcast?.start ? Date.parse(activeBroadcast.start) : NaN;
    const segmentStartMs =
      !Number.isNaN(broadcastStartMs) && offsetStart !== null
        ? broadcastStartMs + Math.round(offsetStart * 1000)
        : null;

    return {
      station: matchedStation.canonical,
      show: parsedShow?.show ?? fallbackPresenter,
      parsedShow,
      isPresenterLink: false,
      segmentStartMs,
      segmentDurationMs,
      segmentNowPlaying,
    };
  } catch {
    return {
      station: matchedStation.canonical,
      show: null,
      parsedShow: null,
      isPresenterLink: false,
      segmentStartMs: null,
      segmentDurationMs,
      segmentNowPlaying,
    };
  }
}
