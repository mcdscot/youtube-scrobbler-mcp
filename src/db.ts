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
}

export interface NowPlayingRow extends NowPlayingInput {
  id: number;
}

export interface RankedItem {
  name: string;
  artist_name?: string;
  play_count: number;
}

export interface ListeningStats {
  total_listens: number;
  unique_artists: number;
  unique_tracks: number;
  top_artists: Array<{ artist_name: string; play_count: number }>;
  top_tracks: Array<{ artist_name: string; track_name: string; play_count: number }>;
  by_service: Array<{ service: string; play_count: number }>;
}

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
  additional_info
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

export async function insertListens(
  db: D1Database,
  items: ListenInput[],
): Promise<{ inserted: number; duplicates: number }> {
  if (items.length === 0) {
    return { inserted: 0, duplicates: 0 };
  }

  const stmt = db.prepare(INSERT_LISTEN_SQL);
  const statements = items.map((item) =>
    stmt.bind(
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
    ),
  );

  const results = await db.batch(statements);
  let inserted = 0;
  for (const res of results) {
    inserted += res.meta?.changes ?? 0;
  }

  return { inserted, duplicates: items.length - inserted };
}

export async function upsertNowPlaying(
  db: D1Database,
  item: NowPlayingInput,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO now_playing (
         id, updated_at, artist_name, track_name, release_name,
         duration_ms, media_player, music_service, music_service_name
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         updated_at = excluded.updated_at,
         artist_name = excluded.artist_name,
         track_name = excluded.track_name,
         release_name = excluded.release_name,
         duration_ms = excluded.duration_ms,
         media_player = excluded.media_player,
         music_service = excluded.music_service,
         music_service_name = excluded.music_service_name`,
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
    )
    .run();
}

export async function getNowPlaying(
  db: D1Database,
  maxAgeSeconds = 600,
): Promise<NowPlayingRow | null> {
  const cutoff = Math.floor(Date.now() / 1000) - maxAgeSeconds;
  const row = await db
    .prepare(
      `SELECT id, updated_at, artist_name, track_name, release_name,
              duration_ms, media_player, music_service, music_service_name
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
      `SELECT id, listened_at, artist_name, track_name, release_name,
              duration_ms, media_player, music_service, music_service_name,
              submission_client, origin_url, recording_mbid, release_mbid,
              artist_mbids, additional_info, created_at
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
  options?: { minTs?: number; maxTs?: number },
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

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  params.push(limit);

  const { results } = await db
    .prepare(
      `SELECT id, listened_at, artist_name, track_name, release_name,
              duration_ms, media_player, music_service, music_service_name,
              submission_client, origin_url, recording_mbid, release_mbid,
              artist_mbids, additional_info, created_at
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
    "(artist_name LIKE ? ESCAPE '\\' OR track_name LIKE ? ESCAPE '\\' OR COALESCE(release_name, '') LIKE ? ESCAPE '\\')",
  ];
  const params: Array<string | number> = [like, like, like];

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
      `SELECT id, listened_at, artist_name, track_name, release_name,
              duration_ms, media_player, music_service, music_service_name,
              submission_client, origin_url, recording_mbid, release_mbid,
              artist_mbids, additional_info, created_at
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
  options?: { startSec?: number; endSec?: number },
): Promise<ListeningStats> {
  const conditions: string[] = [];
  const params: Array<number> = [];

  if (options?.startSec !== undefined) {
    conditions.push("listened_at >= ?");
    params.push(options.startSec);
  }
  if (options?.endSec !== undefined) {
    conditions.push("listened_at <= ?");
    params.push(options.endSec);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const [totals, topArtists, topTracks, byService] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS total_listens,
                COUNT(DISTINCT LOWER(artist_name)) AS unique_artists,
                COUNT(DISTINCT LOWER(artist_name) || '::' || LOWER(track_name)) AS unique_tracks
         FROM listens ${where}`,
      )
      .bind(...params)
      .first<{ total_listens: number; unique_artists: number; unique_tracks: number }>(),

    db
      .prepare(
        `SELECT artist_name, COUNT(*) AS play_count
         FROM listens ${where}
         GROUP BY LOWER(artist_name)
         ORDER BY play_count DESC, MAX(listened_at) DESC
         LIMIT ?`,
      )
      .bind(...params, topLimit)
      .all<{ artist_name: string; play_count: number }>(),

    db
      .prepare(
        `SELECT artist_name, track_name, COUNT(*) AS play_count
         FROM listens ${where}
         GROUP BY LOWER(artist_name), LOWER(track_name)
         ORDER BY play_count DESC, MAX(listened_at) DESC
         LIMIT ?`,
      )
      .bind(...params, topLimit)
      .all<{ artist_name: string; track_name: string; play_count: number }>(),

    db
      .prepare(
        `SELECT COALESCE(NULLIF(music_service_name, ''), NULLIF(music_service, ''), NULLIF(media_player, ''), 'Unknown') AS service,
                COUNT(*) AS play_count
         FROM listens ${where}
         GROUP BY service
         ORDER BY play_count DESC
         LIMIT ?`,
      )
      .bind(...params, topLimit)
      .all<{ service: string; play_count: number }>(),
  ]);

  return {
    total_listens: totals?.total_listens ?? 0,
    unique_artists: totals?.unique_artists ?? 0,
    unique_tracks: totals?.unique_tracks ?? 0,
    top_artists: topArtists.results,
    top_tracks: topTracks.results,
    by_service: byService.results,
  };
}
