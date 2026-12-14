import {
  deriveListenMetadata,
  isTimestampInShowWindow,
  parsePresenterShow,
  type ParsedPresenterShow,
} from "./metadata";

export interface ListenInput {
  listened_at: number;
  artist_name: string;
  track_name: string;
  release_name: string | null;
  duration_ms: number | null;
  media_player: string | null;
  music_service: string | null;
  music_service_name: string | null;
  submission_client: string | null;
  origin_url: string | null;
  recording_mbid: string | null;
  release_mbid: string | null;
  artist_mbids: string | null;
  additional_info: string | null;
  source?: string | null;
  station?: string | null;
  show?: string | null;
  is_presenter_link?: boolean;
}

export interface ListenRow {
  id: number;
  listened_at: number;
  artist_name: string;
  track_name: string;
  release_name: string | null;
  duration_ms: number | null;
  media_player: string | null;
  music_service: string | null;
  music_service_name: string | null;
  submission_client: string | null;
  origin_url: string | null;
  recording_mbid: string | null;
  release_mbid: string | null;
  artist_mbids: string | null;
  additional_info: string | null;
  source: string | null;
  station: string | null;
  show: string | null;
  is_presenter_link: number;
  created_at: number;
}

export interface NowPlayingInput {
  updated_at: number;
  artist_name: string;
  track_name: string;
  release_name: string | null;
  duration_ms: number | null;
  media_player: string | null;
  music_service: string | null;
  music_service_name: string | null;
  source?: string | null;
  station?: string | null;
  show?: string | null;
  is_presenter_link?: boolean;
}

export interface NowPlayingRow {
  id: number;
  updated_at: number;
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
  is_presenter_link: number;
}

export interface StationShowRow {
  station: string;
  show: string;
  presenter: string;
  slot: string;
  start_minutes: number;
  end_minutes: number;
  updated_at: number;
}

export interface RankedItem {
  name: string;
  artist_name?: string;
  play_count: number;
}

export interface ListeningStats {
  total_listens: number;
  music_listens: number;
  presenter_links: number;
  unique_artists: number;
  unique_tracks: number;
  top_artists: Array<{ artist_name: string; play_count: number }>;
  top_tracks: Array<{ artist_name: string; track_name: string; play_count: number }>;
  by_service: Array<{ service: string; play_count: number }>;
  by_station: Array<{ station: string; play_count: number }>;
}

export interface BackfillResult {
  scanned_listens: number;
  updated_listens: number;
  updated_now_playing: number;
}

const LISTEN_SELECT_COLUMNS = `
  id, listened_at, artist_name, track_name, release_name,
  duration_ms, media_player, music_service, music_service_name,
  submission_client, origin_url, recording_mbid, release_mbid,
  artist_mbids, additional_info, source, station, show, is_presenter_link, created_at
`;

const INSERT_LISTEN_SQL = `
INSERT OR IGNORE INTO listens (
  listened_at,
  artist_name,
  track_name,
  release_name,
  duration_ms,
  media_player,
  music_service,
  music_service_name,
  submission_client,
  origin_url,
  recording_mbid,
  release_mbid,
  artist_mbids,
  additional_info,
  source,
  station,
  show,
  is_presenter_link
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const RADIO_HANDOFF_DEDUP_SEC = 300; // 5 minutes for live radio / unknown-duration tracks

function computeHandoffDedupWindowSec(durationMs: number | null): number {
  if (durationMs !== null && durationMs > 0) {
    // Allow genuine full replays while still catching mid-track device handoffs
    return Math.min(Math.max(Math.floor((durationMs / 1000) * 0.75), 60), 300);
  }
  return RADIO_HANDOFF_DEDUP_SEC;
}

export async function insertListens(
  db: D1Database,
  items: ListenInput[],
): Promise<{ inserted: number; duplicates: number }> {
  if (items.length === 0) {
    return { inserted: 0, duplicates: 0 };
  }

  const insertStmt = db.prepare(INSERT_LISTEN_SQL);
  const findNearDupStmt = db.prepare(
    `SELECT id, listened_at, release_name, source, station, show
     FROM listens
     WHERE artist_name = ? COLLATE NOCASE
       AND track_name = ? COLLATE NOCASE
       AND listened_at >= ? AND listened_at <= ?
     ORDER BY ABS(listened_at - ?) ASC
     LIMIT 1`,
  );
  const enrichDupStmt = db.prepare(
    `UPDATE listens
     SET release_name = COALESCE(release_name, ?),
         source = COALESCE(source, ?),
         station = COALESCE(station, ?),
         show = COALESCE(show, ?)
     WHERE id = ?`,
  );

  let inserted = 0;

  for (const item of items) {
    const derived = deriveListenMetadata(item);
    const source = item.source !== undefined ? item.source : derived.source;
    const station = item.station !== undefined ? item.station : derived.station;
    const isPresenterLink =
      item.is_presenter_link !== undefined ? item.is_presenter_link : derived.is_presenter_link;
    const show =
      item.show !== undefined
        ? item.show
        : isPresenterLink
          ? parsePresenterShow(item.artist_name)?.show ?? null
          : null;

    // Suppress near-duplicate music scrobbles caused by mid-track source handoffs (e.g. BBC Sounds -> Sonos)
    if (!isPresenterLink) {
      const windowSec = computeHandoffDedupWindowSec(item.duration_ms);
      const existing = await findNearDupStmt
        .bind(
          item.artist_name,
          item.track_name,
          item.listened_at - windowSec,
          item.listened_at + windowSec,
          item.listened_at,
        )
        .first<{
          id: number;
          listened_at: number;
          release_name: string | null;
          source: string | null;
          station: string | null;
          show: string | null;
        }>();

      if (existing) {
        const needsEnrich =
          (!existing.release_name && item.release_name) ||
          (!existing.source && source) ||
          (!existing.station && station) ||
          (!existing.show && show);
        if (needsEnrich) {
          await enrichDupStmt
            .bind(item.release_name, source, station, show, existing.id)
            .run();
        }
        continue;
      }
    }

    const res = await insertStmt
      .bind(
        item.listened_at,
        item.artist_name,
        item.track_name,
        item.release_name,
        item.duration_ms,
        item.media_player,
        item.music_service,
        item.music_service_name,
        item.submission_client,
        item.origin_url,
        item.recording_mbid,
        item.release_mbid,
        item.artist_mbids,
        item.additional_info,
        source,
        station,
        show,
        isPresenterLink ? 1 : 0,
      )
      .run();

    inserted += res.meta?.changes ?? 0;
  }

  return { inserted, duplicates: items.length - inserted };
}

export async function upsertNowPlaying(
  db: D1Database,
  item: NowPlayingInput,
): Promise<void> {
  const derived = deriveListenMetadata(item);
  const source = item.source !== undefined ? item.source : derived.source;
  const station = item.station !== undefined ? item.station : derived.station;
  const isPresenterLink =
    item.is_presenter_link !== undefined ? item.is_presenter_link : derived.is_presenter_link;
  const show = item.show !== undefined ? item.show : null;

  await db
    .prepare(
      `INSERT INTO now_playing (
         id, updated_at, artist_name, track_name, release_name,
         duration_ms, media_player, music_service, music_service_name,
         source, station, show, is_presenter_link
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         updated_at = excluded.updated_at,
         artist_name = excluded.artist_name,
         track_name = excluded.track_name,
         release_name = excluded.release_name,
         duration_ms = excluded.duration_ms,
         media_player = excluded.media_player,
         music_service = excluded.music_service,
         music_service_name = excluded.music_service_name,
         source = excluded.source,
         station = excluded.station,
         show = excluded.show,
         is_presenter_link = excluded.is_presenter_link`,
    )
    .bind(
      item.updated_at,
      item.artist_name,
      item.track_name,
      item.release_name,
      item.duration_ms,
      item.media_player,
      item.music_service,
      item.music_service_name,
      source,
      station,
      show,
      isPresenterLink ? 1 : 0,
    )
    .run();
}

export async function upsertStationShow(
  db: D1Database,
  station: string,
  parsed: ParsedPresenterShow,
  updatedAtSec: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO station_shows (
         station, show, presenter, slot, start_minutes, end_minutes, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(station) DO UPDATE SET
         show = excluded.show,
         presenter = excluded.presenter,
         slot = excluded.slot,
         start_minutes = excluded.start_minutes,
         end_minutes = excluded.end_minutes,
         updated_at = excluded.updated_at
       WHERE excluded.updated_at >= station_shows.updated_at`,
    )
    .bind(
      station,
      parsed.show,
      parsed.presenter,
      parsed.slot,
      parsed.start_minutes,
      parsed.end_minutes,
      updatedAtSec,
    )
    .run();

  // Retroactively tag recent untagged listens on the same station within this show window
  const windowStart = Math.max(0, updatedAtSec - 4 * 3600);
  const windowEnd = updatedAtSec + 3600;
  const { results: recent } = await db
    .prepare(
      `SELECT id, listened_at FROM listens
       WHERE station = ? AND show IS NULL
         AND listened_at >= ? AND listened_at <= ?`,
    )
    .bind(station, windowStart, windowEnd)
    .all<{ id: number; listened_at: number }>();

  const toUpdate = recent.filter((r) =>
    isTimestampInShowWindow(r.listened_at, updatedAtSec, parsed.start_minutes, parsed.end_minutes),
  );
  if (toUpdate.length > 0) {
    const stmt = db.prepare(`UPDATE listens SET show = ? WHERE id = ?`);
    await db.batch(toUpdate.map((r) => stmt.bind(parsed.show, r.id)));
  }

  // Also tag active now_playing row if it is on the same station within this show window
  const np = await db
    .prepare(`SELECT updated_at, station, show FROM now_playing WHERE id = 1`)
    .first<{ updated_at: number; station: string | null; show: string | null }>();
  if (
    np &&
    np.station === station &&
    np.show !== parsed.show &&
    isTimestampInShowWindow(np.updated_at, updatedAtSec, parsed.start_minutes, parsed.end_minutes)
  ) {
    await db
      .prepare(`UPDATE now_playing SET show = ? WHERE id = 1`)
      .bind(parsed.show)
      .run();
  }
}

export async function resolveShowForListen(
  db: D1Database,
  station: string | null,
  listenSec: number,
): Promise<string | null> {
  if (!station) return null;
  const row = await db
    .prepare(
      `SELECT station, show, presenter, slot, start_minutes, end_minutes, updated_at
       FROM station_shows WHERE station = ?`,
    )
    .bind(station)
    .first<StationShowRow>();
  if (!row) return null;
  return isTimestampInShowWindow(listenSec, row.updated_at, row.start_minutes, row.end_minutes)
    ? row.show
    : null;
}

export async function getNowPlaying(
  db: D1Database,
  maxAgeSeconds = 600,
): Promise<NowPlayingRow | null> {
  const cutoff = Math.floor(Date.now() / 1000) - maxAgeSeconds;
  const row = await db
    .prepare(
      `SELECT id, updated_at, artist_name, track_name, release_name,
              duration_ms, media_player, music_service, music_service_name,
              source, station, show, is_presenter_link
       FROM now_playing
       WHERE id = 1 AND updated_at >= ?`,
    )
    .bind(cutoff)
    .first<NowPlayingRow>();
  return row ?? null;
}

export async function deleteListen(
  db: D1Database,
  listenedAt: number,
  recordingMsid?: string,
): Promise<number> {
  void recordingMsid;
  const res = await db
    .prepare(`DELETE FROM listens WHERE listened_at = ?`)
    .bind(listenedAt)
    .run();
  return res.meta?.changes ?? 0;
}

export async function getListensInWindow(
  db: D1Database,
  startSec: number,
  endSec: number,
  limit: number,
): Promise<ListenRow[]> {
  const { results } = await db
    .prepare(
      `SELECT ${LISTEN_SELECT_COLUMNS}
       FROM listens
       WHERE listened_at >= ? AND listened_at <= ?
       ORDER BY listened_at ASC, id ASC
       LIMIT ?`,
    )
    .bind(startSec, endSec, limit)
    .all<ListenRow>();
  return results;
}

export async function getRecentListens(
  db: D1Database,
  limit: number,
  options?: { minTs?: number; maxTs?: number; excludePresenterLinks?: boolean },
): Promise<ListenRow[]> {
  const conditions: string[] = [];
  const params: Array<number> = [];

  if (options?.minTs !== undefined) {
    conditions.push("listened_at > ?");
    params.push(options.minTs);
  }
  if (options?.maxTs !== undefined) {
    conditions.push("listened_at < ?");
    params.push(options.maxTs);
  }
  if (options?.excludePresenterLinks) {
    conditions.push("COALESCE(is_presenter_link, 0) = 0");
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  params.push(limit);

  const { results } = await db
    .prepare(
      `SELECT ${LISTEN_SELECT_COLUMNS}
       FROM listens
       ${where}
       ORDER BY listened_at DESC, id DESC
       LIMIT ?`,
    )
    .bind(...params)
    .all<ListenRow>();

  return results;
}

export async function getListenCount(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS count FROM listens`)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

export async function getListenTimeBounds(
  db: D1Database,
): Promise<{ oldest: number; latest: number }> {
  const row = await db
    .prepare(
      `SELECT COALESCE(MIN(listened_at), 0) AS oldest,
              COALESCE(MAX(listened_at), 0) AS latest
       FROM listens`,
    )
    .first<{ oldest: number; latest: number }>();
  return { oldest: row?.oldest ?? 0, latest: row?.latest ?? 0 };
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export async function searchListens(
  db: D1Database,
  query: string,
  limit: number,
  options?: { startSec?: number; endSec?: number },
): Promise<ListenRow[]> {
  const like = `%${escapeLikePattern(query)}%`;
  const conditions = [
    "(artist_name LIKE ? ESCAPE '\\' OR track_name LIKE ? ESCAPE '\\' OR COALESCE(release_name, '') LIKE ? ESCAPE '\\' OR COALESCE(station, '') LIKE ? ESCAPE '\\' OR COALESCE(show, '') LIKE ? ESCAPE '\\')",
  ];
  const params: Array<string | number> = [like, like, like, like, like];

  if (options?.startSec !== undefined) {
    conditions.push("listened_at >= ?");
    params.push(options.startSec);
  }
  if (options?.endSec !== undefined) {
    conditions.push("listened_at <= ?");
    params.push(options.endSec);
  }
  params.push(limit);

  const { results } = await db
    .prepare(
      `SELECT ${LISTEN_SELECT_COLUMNS}
       FROM listens
       WHERE ${conditions.join(" AND ")}
       ORDER BY listened_at DESC, id DESC
       LIMIT ?`,
    )
    .bind(...params)
    .all<ListenRow>();

  return results;
}

export async function getListeningStats(
  db: D1Database,
  topLimit: number,
  options?: { startSec?: number; endSec?: number; includePresenterLinks?: boolean },
): Promise<ListeningStats> {
  const baseConditions: string[] = [];
  const params: Array<number> = [];

  if (options?.startSec !== undefined) {
    baseConditions.push("listened_at >= ?");
    params.push(options.startSec);
  }
  if (options?.endSec !== undefined) {
    baseConditions.push("listened_at <= ?");
    params.push(options.endSec);
  }

  const baseWhere = baseConditions.length > 0 ? `WHERE ${baseConditions.join(" AND ")}` : "";

  const musicConditions = options?.includePresenterLinks
    ? [...baseConditions]
    : [...baseConditions, "COALESCE(is_presenter_link, 0) = 0"];
  const musicWhere =
    musicConditions.length > 0 ? `WHERE ${musicConditions.join(" AND ")}` : "";

  const stationConditions = [...baseConditions, "station IS NOT NULL", "station != ''"];
  const stationWhere = `WHERE ${stationConditions.join(" AND ")}`;

  const [totals, musicTotals, topArtists, topTracks, byService, byStation] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS total_listens,
                SUM(CASE WHEN COALESCE(is_presenter_link, 0) = 1 THEN 1 ELSE 0 END) AS presenter_links
         FROM listens ${baseWhere}`,
      )
      .bind(...params)
      .first<{ total_listens: number; presenter_links: number | null }>(),

    db
      .prepare(
        `SELECT COUNT(*) AS music_listens,
                COUNT(DISTINCT LOWER(artist_name)) AS unique_artists,
                COUNT(DISTINCT LOWER(artist_name) || '::' || LOWER(track_name)) AS unique_tracks
         FROM listens ${musicWhere}`,
      )
      .bind(...params)
      .first<{ music_listens: number; unique_artists: number; unique_tracks: number }>(),

    db
      .prepare(
        `SELECT artist_name, COUNT(*) AS play_count
         FROM listens ${musicWhere}
         GROUP BY LOWER(artist_name)
         ORDER BY play_count DESC, MAX(listened_at) DESC
         LIMIT ?`,
      )
      .bind(...params, topLimit)
      .all<{ artist_name: string; play_count: number }>(),

    db
      .prepare(
        `SELECT artist_name, track_name, COUNT(*) AS play_count
         FROM listens ${musicWhere}
         GROUP BY LOWER(artist_name), LOWER(track_name)
         ORDER BY play_count DESC, MAX(listened_at) DESC
         LIMIT ?`,
      )
      .bind(...params, topLimit)
      .all<{ artist_name: string; track_name: string; play_count: number }>(),

    db
      .prepare(
        `SELECT COALESCE(NULLIF(source, ''), NULLIF(music_service_name, ''), NULLIF(music_service, ''), NULLIF(media_player, ''), 'Unknown') AS service,
                COUNT(*) AS play_count
         FROM listens ${baseWhere}
         GROUP BY service
         ORDER BY play_count DESC
         LIMIT ?`,
      )
      .bind(...params, topLimit)
      .all<{ service: string; play_count: number }>(),

    db
      .prepare(
        `SELECT station, COUNT(*) AS play_count
         FROM listens ${stationWhere}
         GROUP BY station
         ORDER BY play_count DESC
         LIMIT ?`,
      )
      .bind(...params, topLimit)
      .all<{ station: string; play_count: number }>(),
  ]);

  return {
    total_listens: totals?.total_listens ?? 0,
    music_listens: musicTotals?.music_listens ?? 0,
    presenter_links: totals?.presenter_links ?? 0,
    unique_artists: musicTotals?.unique_artists ?? 0,
    unique_tracks: musicTotals?.unique_tracks ?? 0,
    top_artists: topArtists.results,
    top_tracks: topTracks.results,
    by_service: byService.results,
    by_station: byStation.results,
  };
}

interface ShowAnchor extends ParsedPresenterShow {
  station: string;
  seen_at: number;
}

function findBestShowMatch(
  anchors: ShowAnchor[],
  station: string | null,
  listenSec: number,
): string | null {
  if (!station) return null;
  let best: ShowAnchor | null = null;
  let bestDist = Infinity;

  for (const anchor of anchors) {
    if (anchor.station !== station) continue;
    if (
      isTimestampInShowWindow(
        listenSec,
        anchor.seen_at,
        anchor.start_minutes,
        anchor.end_minutes,
      )
    ) {
      const dist = Math.abs(listenSec - anchor.seen_at);
      if (dist < bestDist) {
        best = anchor;
        bestDist = dist;
      }
    }
  }
  return best?.show ?? null;
}

/**
 * Idempotently re-derive `source`, `station`, `show`, and `is_presenter_link` for all
 * stored listens, `station_shows`, and `now_playing`. Only updates rows whose derived
 * values differ, so running this multiple times makes zero writes on subsequent runs.
 */
export async function backfillDerivedMetadata(db: D1Database): Promise<BackfillResult> {
  const { results: listens } = await db
    .prepare(
      `SELECT id, listened_at, artist_name, track_name, release_name,
              media_player, music_service, music_service_name,
              source, station, show, is_presenter_link
       FROM listens`,
    )
    .all<{
      id: number;
      listened_at: number;
      artist_name: string;
      track_name: string;
      release_name: string | null;
      media_player: string | null;
      music_service: string | null;
      music_service_name: string | null;
      source: string | null;
      station: string | null;
      show: string | null;
      is_presenter_link: number;
    }>();

  // First pass: derive metadata and collect presenter-link show anchors per station
  const derivedRows = listens.map((row) => ({
    row,
    derived: deriveListenMetadata(row),
  }));

  const anchors: ShowAnchor[] = [];
  const latestByStation = new Map<string, ShowAnchor>();

  for (const { row, derived } of derivedRows) {
    if (derived.station && derived.is_presenter_link) {
      const parsed = parsePresenterShow(row.artist_name);
      if (parsed) {
        const anchor: ShowAnchor = {
          station: derived.station,
          seen_at: row.listened_at,
          ...parsed,
        };
        anchors.push(anchor);
        const existingLatest = latestByStation.get(derived.station);
        if (!existingLatest || anchor.seen_at > existingLatest.seen_at) {
          latestByStation.set(derived.station, anchor);
        }
      }
    }
  }

  for (const anchor of latestByStation.values()) {
    await db
      .prepare(
        `INSERT INTO station_shows (
           station, show, presenter, slot, start_minutes, end_minutes, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(station) DO UPDATE SET
           show = excluded.show,
           presenter = excluded.presenter,
           slot = excluded.slot,
           start_minutes = excluded.start_minutes,
           end_minutes = excluded.end_minutes,
           updated_at = excluded.updated_at
         WHERE excluded.updated_at > station_shows.updated_at`,
      )
      .bind(
        anchor.station,
        anchor.show,
        anchor.presenter,
        anchor.slot,
        anchor.start_minutes,
        anchor.end_minutes,
        anchor.seen_at,
      )
      .run();
  }

  const updateListenStmt = db.prepare(
    `UPDATE listens SET source = ?, station = ?, show = ?, is_presenter_link = ? WHERE id = ?`,
  );

  const pendingUpdates: D1PreparedStatement[] = [];
  for (const { row, derived } of derivedRows) {
    const derivedPresenterInt = derived.is_presenter_link ? 1 : 0;
    const derivedShow = derived.is_presenter_link
      ? parsePresenterShow(row.artist_name)?.show ??
        findBestShowMatch(anchors, derived.station, row.listened_at)
      : findBestShowMatch(anchors, derived.station, row.listened_at);

    if (
      (row.source ?? null) !== derived.source ||
      (row.station ?? null) !== derived.station ||
      (row.show ?? null) !== derivedShow ||
      (row.is_presenter_link ?? 0) !== derivedPresenterInt
    ) {
      pendingUpdates.push(
        updateListenStmt.bind(
          derived.source,
          derived.station,
          derivedShow,
          derivedPresenterInt,
          row.id,
        ),
      );
    }
  }

  const BATCH_SIZE = 100;
  for (let i = 0; i < pendingUpdates.length; i += BATCH_SIZE) {
    await db.batch(pendingUpdates.slice(i, i + BATCH_SIZE));
  }

  let updatedNowPlaying = 0;
  const np = await db
    .prepare(
      `SELECT id, updated_at, artist_name, track_name, release_name,
              media_player, music_service, music_service_name,
              source, station, show, is_presenter_link
       FROM now_playing WHERE id = 1`,
    )
    .first<{
      id: number;
      updated_at: number;
      artist_name: string;
      track_name: string;
      release_name: string | null;
      media_player: string | null;
      music_service: string | null;
      music_service_name: string | null;
      source: string | null;
      station: string | null;
      show: string | null;
      is_presenter_link: number;
    }>();

  if (np) {
    const derived = deriveListenMetadata(np);
    const derivedPresenterInt = derived.is_presenter_link ? 1 : 0;
    const derivedShow =
      findBestShowMatch(anchors, derived.station, np.updated_at) ??
      (await resolveShowForListen(db, derived.station, np.updated_at));

    if (
      (np.source ?? null) !== derived.source ||
      (np.station ?? null) !== derived.station ||
      (np.show ?? null) !== derivedShow ||
      (np.is_presenter_link ?? 0) !== derivedPresenterInt
    ) {
      await db
        .prepare(
          `UPDATE now_playing SET source = ?, station = ?, show = ?, is_presenter_link = ? WHERE id = 1`,
        )
        .bind(derived.source, derived.station, derivedShow, derivedPresenterInt)
        .run();
      updatedNowPlaying = 1;
    }
  }

  return {
    scanned_listens: listens.length,
    updated_listens: pendingUpdates.length,
    updated_now_playing: updatedNowPlaying,
  };
}
