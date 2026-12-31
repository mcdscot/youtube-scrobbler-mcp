/**
 * Zero-dependency LRCLIB lyrics resolver and LRC parser.
 *
 * Uses LRCLIB's free public API (https://lrclib.net) with an explicit User-Agent,
 * two-step lookup (/api/get with fallback to /api/search + candidate scoring),
 * and strict bounding on line count / payload size.
 */

export type LyricsStatus = "synced" | "plain" | "instrumental" | "not_found";

export interface LyricLine {
  time_ms: number;
  text: string;
}

export interface TrackLyrics {
  status: LyricsStatus;
  source: "lrclib";
  track_key: string;
  duration_ms: number | null;
  lines: LyricLine[];
  plain_lines: string[];
  fetched_at: number;
}

export interface LyricsLookupInput {
  artist_name: string;
  track_name: string;
  release_name?: string | null;
  duration_ms?: number | null;
  station?: string | null;
}

export type LyricsFetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface LrclibRecord {
  id?: number;
  trackName?: string | null;
  name?: string | null;
  artistName?: string | null;
  albumName?: string | null;
  duration?: number | null;
  instrumental?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
}

const LRCLIB_BASE_URL = "https://lrclib.net/api";
const LRCLIB_USER_AGENT = "music-scrobble-mcp/1.0 (+https://mcp.scot)";
const LRCLIB_TIMEOUT_MS = 4000;
const MAX_LYRIC_LINES = 500;
const MAX_LYRICS_CHARS = 64 * 1024;

const LRC_TIMESTAMP_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const LRC_OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
const LRC_METADATA_TAG_RE = /^\[[a-z]{2,10}:[^\]]*\]$/i;
const ENHANCED_WORD_TAG_RE = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g;

const TITLE_NOISE_BRACKETS_RE =
  /\s*[\[(](?:official\s+(?:music\s+|lyric\s+|audio\s+)?(?:video|audio|visualizer)|lyric\s+video|audio|video|visualizer|hd|hq|4k|explicit|clean|radio\s+edit|single\s+version|album\s+version|live(?:\s+at\b[^\])]*)?|(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?)|deluxe(?:\s+edition)?|bonus\s+track|feat\.?\s+[^\])]+|ft\.?\s+[^\])]+)[\])]/gi;

const TITLE_NOISE_DASH_RE =
  /\s+[-–—]\s+(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|radio\s+edit|single\s+version|album\s+version|official\s+(?:music\s+)?(?:video|audio)|explicit|clean|mono|stereo)\s*$/i;

const ARTIST_TOPIC_RE = /\s*-\s*topic\s*$/i;
const ARTIST_FEAT_RE = /\s+(?:feat\.?|ft\.?|featuring)\s+.+$/i;

export function normalizeLyricsText(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘`´]/g, "'")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function buildLyricsTrackKey(artistName: string, trackName: string): string {
  const artist = normalizeLyricsText(cleanArtistName(artistName));
  const track = normalizeLyricsText(trackName);
  return `${artist}::${track}`;
}

export function cleanArtistName(artist: string): string {
  return artist.replace(ARTIST_TOPIC_RE, "").trim().replace(/\s+/g, " ");
}

export function cleanTrackTitle(title: string): string {
  let cleaned = title.trim();
  let previous = "";
  while (cleaned !== previous) {
    previous = cleaned;
    cleaned = cleaned.replace(TITLE_NOISE_BRACKETS_RE, "").replace(TITLE_NOISE_DASH_RE, "").trim();
  }
  return cleaned.replace(/\s+/g, " ") || title.trim();
}

function parseFractionalMs(frac: string | undefined): number {
  if (!frac) return 0;
  if (frac.length === 1) return Number(frac) * 100;
  if (frac.length === 2) return Number(frac) * 10;
  return Number(frac.slice(0, 3));
}

/**
 * Parse standard LRC synced lyrics into chronologically sorted LyricLine cues.
 * Supports multi-timestamp lines, [offset:...] shifts, enhanced-LRC inline word tags,
 * and preserves single empty cues as instrumental break markers.
 */
export function parseLrc(raw: string): LyricLine[] {
  if (!raw || raw.trim().length === 0) return [];

  const bounded = raw.length > MAX_LYRICS_CHARS ? raw.slice(0, MAX_LYRICS_CHARS) : raw;
  const rawLines = bounded.split(/\r?\n/);

  let offsetMs = 0;
  const cues: Array<{ time_ms: number; text: string; order: number }> = [];
  let order = 0;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const offsetMatch = LRC_OFFSET_RE.exec(trimmed);
    if (offsetMatch) {
      const parsed = Number(offsetMatch[1]);
      if (Number.isFinite(parsed)) {
        offsetMs = parsed;
      }
      continue;
    }

    LRC_TIMESTAMP_RE.lastIndex = 0;
    const timestamps: number[] = [];
    let lastMatchEnd = 0;
    let match: RegExpExecArray | null;

    while ((match = LRC_TIMESTAMP_RE.exec(trimmed)) !== null) {
      // Only treat leading/contiguous timestamps as line cues
      const gap = trimmed.slice(lastMatchEnd, match.index).trim();
      if (timestamps.length > 0 && gap.length > 0) {
        break;
      }
      const mins = Number(match[1]);
      const secs = Number(match[2]);
      const ms = parseFractionalMs(match[3]);
      if (Number.isFinite(mins) && Number.isFinite(secs) && secs < 60) {
        timestamps.push(mins * 60_000 + secs * 1000 + ms);
      }
      lastMatchEnd = match.index + match[0].length;
    }

    if (timestamps.length === 0) {
      if (LRC_METADATA_TAG_RE.test(trimmed)) continue;
      continue;
    }

    const text = trimmed
      .slice(lastMatchEnd)
      .replace(ENHANCED_WORD_TAG_RE, "")
      .replace(/\s+/g, " ")
      .trim();

    for (const ts of timestamps) {
      const shifted = Math.max(0, Math.round(ts - offsetMs));
      cues.push({ time_ms: shifted, text, order: order++ });
    }
  }

  cues.sort((a, b) => a.time_ms - b.time_ms || a.order - b.order);

  const result: LyricLine[] = [];
  for (const cue of cues) {
    if (result.length >= MAX_LYRIC_LINES) break;
    // Skip leading empty instrumental markers or consecutive duplicate empties
    const prev = result[result.length - 1];
    if (cue.text === "" && (!prev || prev.text === "")) {
      continue;
    }
    result.push({ time_ms: cue.time_ms, text: cue.text });
  }

  // Drop trailing empty marker if there's nothing meaningful at all
  if (result.every((line) => line.text === "")) {
    return [];
  }

  return result;
}

export function parsePlainLyrics(raw: string): string[] {
  if (!raw || raw.trim().length === 0) return [];
  const bounded = raw.length > MAX_LYRICS_CHARS ? raw.slice(0, MAX_LYRICS_CHARS) : raw;
  const rawLines = bounded.split(/\r?\n/);

  const out: string[] = [];
  let consecutiveBlanks = 0;

  for (const line of rawLines) {
    if (out.length >= MAX_LYRIC_LINES) break;
    const trimmed = line.trim();
    if (trimmed === "") {
      if (out.length === 0) continue;
      consecutiveBlanks += 1;
      if (consecutiveBlanks > 1) continue;
      out.push("");
    } else {
      consecutiveBlanks = 0;
      out.push(trimmed);
    }
  }

  while (out.length > 0 && out[out.length - 1] === "") {
    out.pop();
  }

  return out;
}

function recordToTrackLyrics(
  record: LrclibRecord,
  trackKey: string,
  nowSec: number,
): TrackLyrics | null {
  const durationMs =
    typeof record.duration === "number" && Number.isFinite(record.duration) && record.duration > 0
      ? Math.round(record.duration * 1000)
      : null;

  if (record.instrumental === true) {
    return {
      status: "instrumental",
      source: "lrclib",
      track_key: trackKey,
      duration_ms: durationMs,
      lines: [],
      plain_lines: [],
      fetched_at: nowSec,
    };
  }

  const syncedLines = typeof record.syncedLyrics === "string" ? parseLrc(record.syncedLyrics) : [];
  const plainLines =
    typeof record.plainLyrics === "string" ? parsePlainLyrics(record.plainLyrics) : [];

  if (syncedLines.length > 0) {
    return {
      status: "synced",
      source: "lrclib",
      track_key: trackKey,
      duration_ms: durationMs,
      lines: syncedLines,
      plain_lines: plainLines,
      fetched_at: nowSec,
    };
  }

  if (plainLines.length > 0) {
    return {
      status: "plain",
      source: "lrclib",
      track_key: trackKey,
      duration_ms: durationMs,
      lines: [],
      plain_lines: plainLines,
      fetched_at: nowSec,
    };
  }

  return null;
}

function textMatchScore(target: string, candidate: string): number {
  if (!target || !candidate) return 0;
  if (target === candidate) return 100;
  if (target.length >= 3 && candidate.length >= 3) {
    if (target.includes(candidate) || candidate.includes(target)) {
      const ratio =
        Math.min(target.length, candidate.length) / Math.max(target.length, candidate.length);
      return Math.round(65 + ratio * 25);
    }
  }

  // Token overlap fallback for artist collaborations / minor punctuation differences
  const targetTokens = new Set(target.split(" ").filter((t) => t.length > 1));
  const candTokens = new Set(candidate.split(" ").filter((t) => t.length > 1));
  if (targetTokens.size === 0 || candTokens.size === 0) return 0;

  let shared = 0;
  for (const tok of targetTokens) {
    if (candTokens.has(tok)) shared += 1;
  }
  const overlap = shared / Math.max(targetTokens.size, candTokens.size);
  return overlap >= 0.6 ? Math.round(overlap * 70) : 0;
}

function pickBestSearchCandidate(
  records: LrclibRecord[],
  targetArtist: string,
  targetTrack: string,
  targetDurationMs: number | null,
): LrclibRecord | null {
  const normArtist = normalizeLyricsText(targetArtist);
  const normTrack = normalizeLyricsText(targetTrack);
  if (!normArtist || !normTrack) return null;

  let best: LrclibRecord | null = null;
  let bestScore = -Infinity;

  for (const rec of records) {
    const recArtist = normalizeLyricsText(rec.artistName);
    const recTrack = normalizeLyricsText(cleanTrackTitle(rec.trackName ?? rec.name ?? ""));
    if (!recArtist || !recTrack) continue;

    const artistScore = textMatchScore(normArtist, recArtist);
    const trackScore = textMatchScore(normTrack, recTrack);
    if (artistScore < 55 || trackScore < 55) continue;

    const hasSynced = typeof rec.syncedLyrics === "string" && rec.syncedLyrics.trim().length > 0;
    const hasPlain = typeof rec.plainLyrics === "string" && rec.plainLyrics.trim().length > 0;
    const isInstrumental = rec.instrumental === true;
    if (!hasSynced && !hasPlain && !isInstrumental) continue;

    let score = artistScore + trackScore;
    if (hasSynced) {
      score += 60;
    } else if (hasPlain) {
      score += 20;
    } else if (isInstrumental) {
      score += 10;
    }

    if (
      targetDurationMs !== null &&
      targetDurationMs > 0 &&
      typeof rec.duration === "number" &&
      Number.isFinite(rec.duration) &&
      rec.duration > 0
    ) {
      const diffSec = Math.abs(rec.duration - targetDurationMs / 1000);
      if (diffSec <= 2) {
        score += 35;
      } else if (diffSec <= 6) {
        score += 20;
      } else if (diffSec <= 15) {
        score += 5;
      } else if (diffSec > 45) {
        score -= 40;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      best = rec;
    }
  }

  return best;
}

async function fetchLrclibJson(
  url: string,
  fetcher: LyricsFetchLike,
): Promise<{ status: number; data: unknown }> {
  const res = await fetcher(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "User-Agent": LRCLIB_USER_AGENT,
    },
    signal: AbortSignal.timeout(LRCLIB_TIMEOUT_MS),
  });

  if (!res.ok) {
    return { status: res.status, data: null };
  }

  const contentType = res.headers.get("Content-Type") ?? "";
  if (!contentType.includes("json")) {
    return { status: res.status, data: null };
  }

  return { status: res.status, data: await res.json() };
}

/**
 * Look up synced or plain lyrics for a track from LRCLIB.
 *
 * Returns:
 *  - `TrackLyrics` on hit (`synced`, `plain`, `instrumental`) or confirmed miss (`not_found`)
 *  - `null` on transient errors (429, 5xx, timeout, network failure) so callers avoid negative caching
 */
export async function lookupLyricsFromLrclib(
  input: LyricsLookupInput,
  fetcher: LyricsFetchLike = fetch,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<TrackLyrics | null> {
  const artist = cleanArtistName(input.artist_name);
  const track = input.track_name.trim();
  if (!artist || !track) return null;

  const trackKey = buildLyricsTrackKey(artist, track);
  const durationSec =
    input.duration_ms !== null &&
    input.duration_ms !== undefined &&
    input.duration_ms >= 1000 &&
    input.duration_ms <= 3_600_000
      ? Math.round(input.duration_ms / 1000)
      : null;

  // Step 1: Exact signature lookup (/api/get)
  try {
    const getParams = new URLSearchParams({
      artist_name: artist,
      track_name: track,
    });
    // Never pass radio station names (e.g. "BBC 6 Music") as an album name
    if (!input.station && input.release_name && input.release_name.trim().length > 0) {
      getParams.set("album_name", input.release_name.trim());
    }
    if (durationSec !== null) {
      getParams.set("duration", String(durationSec));
    }

    const getRes = await fetchLrclibJson(`${LRCLIB_BASE_URL}/get?${getParams.toString()}`, fetcher);
    if (getRes.status === 429 || getRes.status >= 500) {
      return null;
    }
    if (getRes.status === 200 && getRes.data && typeof getRes.data === "object") {
      const parsed = recordToTrackLyrics(getRes.data as LrclibRecord, trackKey, nowSec);
      if (parsed && (parsed.status === "synced" || parsed.status === "instrumental")) {
        return parsed;
      }
      // If /api/get only returned plain lyrics, still try /api/search for a synced copy
      const fallback = await searchLrclibFallback(
        artist,
        track,
        input.duration_ms ?? null,
        trackKey,
        fetcher,
        nowSec,
      );
      if (fallback && fallback.status === "synced") {
        return fallback;
      }
      if (parsed) return parsed;
      return fallback;
    }
  } catch {
    return null;
  }

  // Step 2: Fuzzy fallback via /api/search using cleaned artist/track
  try {
    return await searchLrclibFallback(
      artist,
      track,
      input.duration_ms ?? null,
      trackKey,
      fetcher,
      nowSec,
    );
  } catch {
    return null;
  }
}

async function searchLrclibFallback(
  artist: string,
  track: string,
  durationMs: number | null,
  trackKey: string,
  fetcher: LyricsFetchLike,
  nowSec: number,
): Promise<TrackLyrics | null> {
  const cleanedTrack = cleanTrackTitle(track);
  const cleanedArtist = artist.replace(ARTIST_FEAT_RE, "").trim() || artist;

  const searchParams = new URLSearchParams({
    track_name: cleanedTrack,
    artist_name: cleanedArtist,
  });

  const searchRes = await fetchLrclibJson(
    `${LRCLIB_BASE_URL}/search?${searchParams.toString()}`,
    fetcher,
  );
  if (searchRes.status === 429 || searchRes.status >= 500) {
    return null;
  }

  if (searchRes.status === 200 && Array.isArray(searchRes.data)) {
    const best = pickBestSearchCandidate(
      searchRes.data as LrclibRecord[],
      cleanedArtist,
      cleanedTrack,
      durationMs,
    );
    if (best) {
      const parsed = recordToTrackLyrics(best, trackKey, nowSec);
      if (parsed) return parsed;
    }
  }

  return {
    status: "not_found",
    source: "lrclib",
    track_key: trackKey,
    duration_ms: null,
    lines: [],
    plain_lines: [],
    fetched_at: nowSec,
  };
}
