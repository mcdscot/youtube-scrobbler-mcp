/**
 * Station, source, and presenter-link derivation for scrobbled listens.
 *
 * Keeps raw ListenBrainz metadata (release_name / album, media_player,
 * music_service, music_service_name) intact while deriving canonical fields:
 *   - source: app or device label ("YouTube Music", "BBC Sounds", "Sonos", …)
 *   - station: canonical radio station name (e.g. "BBC 6 Music", "BBC Radio 2")
 *   - is_presenter_link: true for radio presenter/rewind pseudo-tracks
 */

export interface StationRule {
  /** Canonical display name stored in `station` (e.g. "BBC 6 Music"). */
  canonical: string;
  /** Lowercased match prefixes (matched with or without a leading "bbc " prefix). */
  aliases: readonly string[];
}

/**
 * Extensible station normalisation table.
 * Order longer/more-specific aliases before shorter prefixes (e.g. "radio 1xtra" before "radio 1").
 */
export const STATION_RULES: readonly StationRule[] = [
  { canonical: "BBC 6 Music", aliases: ["radio 6 music", "6 music"] },
  { canonical: "BBC Radio 1Xtra", aliases: ["radio 1xtra", "1xtra"] },
  { canonical: "BBC Radio 1 Dance", aliases: ["radio 1 dance"] },
  { canonical: "BBC Radio 1 Relax", aliases: ["radio 1 relax"] },
  { canonical: "BBC Radio 1", aliases: ["radio 1"] },
  { canonical: "BBC Radio 2", aliases: ["radio 2"] },
  { canonical: "BBC Radio 3", aliases: ["radio 3"] },
  { canonical: "BBC Radio 4 Extra", aliases: ["radio 4 extra"] },
  { canonical: "BBC Radio 4", aliases: ["radio 4"] },
  { canonical: "BBC Radio 5 Sports Extra", aliases: ["radio 5 sports extra", "5 sports extra"] },
  { canonical: "BBC Radio 5 Live", aliases: ["radio 5 live", "5 live"] },
  { canonical: "BBC Radio Scotland", aliases: ["radio scotland"] },
  {
    canonical: "BBC Radio nan Gàidheal",
    aliases: ["radio nan gàidheal", "radio nan gaidheal"],
  },
  { canonical: "BBC Radio Wales", aliases: ["radio wales"] },
  { canonical: "BBC Radio Cymru", aliases: ["radio cymru"] },
  { canonical: "BBC Radio Ulster", aliases: ["radio ulster"] },
  { canonical: "BBC Radio Foyle", aliases: ["radio foyle"] },
  { canonical: "BBC Asian Network", aliases: ["asian network"] },
  { canonical: "BBC World Service", aliases: ["world service"] },
];

/**
 * Matches Sonos/TuneIn show-name suffixes appended to a station name,
 * e.g. "BBC Radio 6 Music - Lauren Laverne", "Radio 2: Breakfast", "Radio 6 Music (Live)".
 */
const STATION_SUFFIX_RE = /^(?:\s*(?:[-–—:|/]|[(]))/;

/**
 * Matches presenter show slots in the artist field, e.g.
 * "Lauren Laverne 10:00 – 13:00" or "Nick Grimshaw 07:00 - 10:00".
 */
const PRESENTER_TIME_RANGE_RE = /\b(\d{1,2})[:.](\d{2})\s*[–—-]\s*(\d{1,2})[:.](\d{2})\b/;

export interface ParsedPresenterShow {
  /** Presenter or show title without the time slot, e.g. "Lauren Laverne" */
  presenter: string;
  /** Normalised slot string, e.g. "10:00 – 13:00" */
  slot: string;
  /** Full display label, e.g. "Lauren Laverne 10:00 – 13:00" */
  show: string;
  /** Start time in minutes since midnight (Europe/London, 0–1439) */
  start_minutes: number;
  /** End time in minutes since midnight (Europe/London, 0–1439) */
  end_minutes: number;
}

const UK_TIME_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Parse a presenter + time-range string such as "Lauren Laverne 10:00 – 13:00".
 */
export function parsePresenterShow(artist: string | null | undefined): ParsedPresenterShow | null {
  const normalized = normalizeText(artist);
  if (!normalized) return null;

  const match = PRESENTER_TIME_RANGE_RE.exec(normalized);
  if (!match) return null;

  const startH = Number(match[1]);
  const startM = Number(match[2]);
  const endH = Number(match[3]);
  const endM = Number(match[4]);

  if (
    startH > 23 ||
    startM > 59 ||
    endH > 24 ||
    endM > 59 ||
    (endH === 24 && endM > 0)
  ) {
    return null;
  }

  const presenter = normalized
    .slice(0, match.index)
    .replace(/[\s–—:-]+$/, "")
    .trim();
  if (!presenter) return null;

  const slot = `${pad2(startH)}:${pad2(startM)} – ${pad2(endH)}:${pad2(endM)}`;
  const start_minutes = startH * 60 + startM;
  const end_minutes = endH === 24 ? 0 : endH * 60 + endM;

  return {
    presenter,
    slot,
    show: `${presenter} ${slot}`,
    start_minutes,
    end_minutes,
  };
}

/**
 * Return minutes since midnight in Europe/London (GMT/BST) for a Unix timestamp (seconds).
 */
export function ukMinutesOfDay(unixSeconds: number): number {
  const parts = UK_TIME_FORMATTER.formatToParts(new Date(unixSeconds * 1000));
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  return hour * 60 + minute;
}

/**
 * Check whether a listen timestamp falls within a presenter show's UK time slot
 * near when that presenter link was observed on the same station.
 */
export function isTimestampInShowWindow(
  listenSec: number,
  showSeenAtSec: number,
  startMinutes: number,
  endMinutes: number,
  graceMinutes = 5,
): boolean {
  // Must be within 5 hours of when the presenter link was actually seen (same broadcast)
  if (Math.abs(listenSec - showSeenAtSec) > 5 * 3600) {
    return false;
  }

  const mins = ukMinutesOfDay(listenSec);
  if (startMinutes < endMinutes) {
    return mins >= startMinutes - graceMinutes && mins <= endMinutes + graceMinutes;
  }

  // Overnight show (e.g. 22:00 – 01:00 or 23:00 – 00:00)
  return mins >= startMinutes - graceMinutes || mins <= endMinutes + graceMinutes;
}

/**
 * Matches BBC Sounds rewind pseudo-tracks, e.g. "« Rewound to 09:14".
 */
const REWOUND_MARKER_RE = /^«?\s*rewound\s+to\s+\d{1,2}[:.]\d{2}\b/i;

/**
 * Matches explicit non-song radio link/segment titles when playing on a known radio station.
 */
const RADIO_SEGMENT_TRACK_RE =
  /^(?:words from\b|in conversation with\b|bbc news\b|6 music news\b|newsbeat\b|weather\b|traffic\s*(?:&|and)\s*travel\b)/i;

function normalizeText(value: string | null | undefined): string {
  if (!value) return "";
  return value.trim().replace(/\s+/g, " ");
}

function cleanOptional(value: string | null | undefined): string | null {
  const normalized = normalizeText(value);
  return normalized.length > 0 ? normalized : null;
}

/**
 * Derive a canonical radio station name from a listen's album/release field.
 * Returns null if the album does not match a known station pattern.
 */
export function deriveStationFromAlbum(album: string | null | undefined): string | null {
  const normalized = normalizeText(album).toLowerCase();
  if (!normalized) return null;

  const stripped = normalized.startsWith("bbc ") ? normalized.slice(4).trim() : normalized;

  for (const rule of STATION_RULES) {
    for (const alias of rule.aliases) {
      if (stripped === alias) {
        return rule.canonical;
      }
      if (stripped.startsWith(alias)) {
        const rest = stripped.slice(alias.length);
        if (STATION_SUFFIX_RE.test(rest)) {
          return rule.canonical;
        }
      }
    }
  }

  return null;
}

/**
 * Determine whether a listen represents a radio presenter link / station bumper
 * rather than an actual music track.
 */
export function detectPresenterLink(input: {
  artist_name: string;
  track_name: string;
  station: string | null;
}): boolean {
  const artist = normalizeText(input.artist_name);
  const track = normalizeText(input.track_name);

  if (PRESENTER_TIME_RANGE_RE.test(artist)) {
    return true;
  }

  if (REWOUND_MARKER_RE.test(artist)) {
    return true;
  }

  // Station itself listed as the artist (e.g. station ID / bumper)
  if (deriveStationFromAlbum(artist) !== null) {
    return true;
  }

  if (input.station !== null && RADIO_SEGMENT_TRACK_RE.test(track)) {
    return true;
  }

  return false;
}

export interface MetadataDerivationInput {
  artist_name: string;
  track_name: string;
  release_name?: string | null;
  media_player?: string | null;
  music_service?: string | null;
  music_service_name?: string | null;
}

export interface DerivedListenMetadata {
  source: string | null;
  station: string | null;
  is_presenter_link: boolean;
}

/**
 * Derive canonical `source`, `station`, and `is_presenter_link` fields.
 *
 * Precedence:
 *  - `station` is derived from `release_name` (album) when it matches a known station.
 *  - `source` uses explicit `music_service_name` / `music_service` / `media_player` first;
 *    if none are present and a radio `station` was derived from the album, `source` defaults to `"Sonos"`.
 */
export function deriveListenMetadata(input: MetadataDerivationInput): DerivedListenMetadata {
  const station = deriveStationFromAlbum(input.release_name);
  const explicitSource =
    cleanOptional(input.music_service_name) ??
    cleanOptional(input.music_service) ??
    cleanOptional(input.media_player);

  const source = explicitSource ?? (station !== null ? "Sonos" : null);
  const is_presenter_link = detectPresenterLink({
    artist_name: input.artist_name,
    track_name: input.track_name,
    station,
  });

  return { source, station, is_presenter_link };
}
