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

export interface BbcLiveMatch {
  station: string;
  show: string | null;
  parsedShow: ParsedPresenterShow | null;
  isPresenterLink: boolean;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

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
 * Look up which BBC live station and show is currently airing a track
 * scrobbled from the BBC Sounds app. Returns null if no live station matches
 * (e.g. on-demand / catch-up listening) or if BBC RMS is unavailable.
 */
export async function lookupBbcLiveListen(
  input: {
    artist_name: string;
    track_name: string;
    listen_sec: number;
  },
  fetcher: FetchLike = fetch,
): Promise<BbcLiveMatch | null> {
  const normArtist = normalizeForMatch(input.artist_name);
  const normTrack = normalizeForMatch(input.track_name);
  if (!normArtist || !normTrack) return null;

  const segmentResults = await Promise.allSettled(
    BBC_LIVE_STATIONS.map(async (station) => {
      const url = `${RMS_BASE_URL}/services/${station.serviceId}/segments/latest?limit=${SEGMENTS_LIMIT}`;
      const json = await fetchJsonWithCache<RmsSegmentsResponse>(url, 15, fetcher);
      const items = json?.data ?? [];
      const matched = items.some((item) => {
        if (item.segment_type && item.segment_type !== "music") return false;
        const primary = normalizeForMatch(item.titles?.primary);
        const secondary = normalizeForMatch(item.titles?.secondary);
        return looseTextMatch(normArtist, primary) && looseTextMatch(normTrack, secondary);
      });
      return matched ? station : null;
    }),
  );

  let matchedStation: BbcStationConfig | null = null;
  for (const result of segmentResults) {
    if (result.status === "fulfilled" && result.value) {
      matchedStation = result.value;
      break;
    }
  }

  if (!matchedStation) {
    // Check if the BBC Sounds payload is a presenter/show bumper where
    // track_name === broadcast.titles.primary (e.g. "Craig Charles") and
    // artist_name === broadcast.titles.secondary (e.g. "An uplifting mix of music...")
    const broadcastResults = await Promise.allSettled(
      BBC_LIVE_STATIONS.map(async (station) => {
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

    return {
      station: matchedStation.canonical,
      show: parsedShow?.show ?? fallbackPresenter,
      parsedShow,
      isPresenterLink: false,
    };
  } catch {
    return {
      station: matchedStation.canonical,
      show: null,
      parsedShow: null,
      isPresenterLink: false,
    };
  }
}
