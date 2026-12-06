import { all, first } from "./db.js";

export async function getSeasons(db) {
  return all(db, `SELECT id, number, title, description, sort_order
    FROM seasons ORDER BY sort_order, number`);
}

export async function getEpisodes(db, seasonId = null) {
  const where = seasonId ? "WHERE e.season_id = ?" : "";
  const params = seasonId ? [seasonId] : [];
  return all(db, `SELECT e.id, e.season_id, e.title, e.episode_type,
      e.episode_number, e.air_date, e.sort_order, s.number AS season_number
    FROM episodes e JOIN seasons s ON s.id = e.season_id
    ${where} ORDER BY s.number, e.sort_order, e.episode_number`, ...params);
}

export async function getContestants(db) {
  return all(db, `SELECT id, first_name, last_name, display_name,
      photo_url, bio, identity_verified
    FROM contestants ORDER BY display_name COLLATE NOCASE`);
}

export async function getContestant(db, id) {
  const contestant = await first(db, `SELECT id, first_name, last_name,
      display_name, photo_url, bio, identity_verified
    FROM contestants WHERE id = ? LIMIT 1`, id);
  if (!contestant) return null;

  const [facts, records, performances] = await Promise.all([
    all(db, `SELECT id, fact, sort_order FROM contestant_facts
      WHERE contestant_id = ? ORDER BY sort_order`, id),
    all(db, `SELECT id, record, sort_order FROM contestant_records
      WHERE contestant_id = ? ORDER BY sort_order`, id),
    all(db, `SELECT p.id, p.season_id, p.episode_id, p.song, p.score,
        p.comment, p.video_url, p.is_battle, p.passed_next_stage, p.sort_order,
        s.number AS season_number, e.title AS episode_title, e.episode_type,
        e.episode_number
      FROM performances p
      LEFT JOIN seasons s ON s.id = p.season_id
      LEFT JOIN episodes e ON e.id = p.episode_id
      WHERE p.contestant_id = ? AND p.is_hidden = 0
      ORDER BY s.number, e.sort_order, p.sort_order`, id)
  ]);

  const performanceIds = performances.map(p => p.id);
  let photos = [];
  if (performanceIds.length) {
    const placeholders = performanceIds.map(() => "?").join(",");
    photos = await all(db, `SELECT performance_id, id, image_url, sort_order
      FROM performance_photos WHERE performance_id IN (${placeholders})
      ORDER BY sort_order`, ...performanceIds);
  }
  const photosByPerformance = new Map();
  for (const photo of photos) {
    if (!photosByPerformance.has(photo.performance_id)) photosByPerformance.set(photo.performance_id, []);
    photosByPerformance.get(photo.performance_id).push({
      id: photo.id, image_url: photo.image_url, sort_order: photo.sort_order
    });
  }

  return {
    ...contestant, facts, records,
    performances: performances.map(p => ({
      ...p, photos: photosByPerformance.get(p.id) || []
    }))
  };
}

export async function getPerformances(db, filters = {}) {
  const conditions = ["p.is_hidden = 0"];
  const params = [];
  for (const [key, column] of [
    ["seasonId", "p.season_id"], ["episodeId", "p.episode_id"],
    ["contestantId", "p.contestant_id"]
  ]) {
    if (filters[key]) { conditions.push(column + " = ?"); params.push(filters[key]); }
  }
  if (filters.score !== undefined && filters.score !== null && filters.score !== "") {
    conditions.push("p.score = ?"); params.push(Number(filters.score));
  }
  if (filters.onlyHundred) conditions.push("p.score = 100");

  return all(db, `SELECT p.id, p.contestant_id, p.season_id, p.episode_id,
      p.song, p.score, p.comment, p.video_url, p.is_battle,
      p.passed_next_stage, p.sort_order, c.display_name AS contestant_name,
      c.photo_url AS contestant_photo, s.number AS season_number,
      e.title AS episode_title, e.episode_type, e.episode_number
    FROM performances p
    JOIN contestants c ON c.id = p.contestant_id
    JOIN seasons s ON s.id = p.season_id
    JOIN episodes e ON e.id = p.episode_id
    WHERE ${conditions.join(" AND ")}
    ORDER BY s.number, e.sort_order, p.sort_order`, ...params);
}

export async function getPerformancePhotos(db, performanceId) {
  const visible = await first(db,
    "SELECT id FROM performances WHERE id = ? AND is_hidden = 0", performanceId);
  if (!visible) return [];
  return all(db, `SELECT id, image_url, sort_order FROM performance_photos
    WHERE performance_id = ? ORDER BY sort_order`, performanceId);
}

export async function getExperts(db) {
  const [experts, tags] = await Promise.all([
    all(db, `SELECT id, name, photo_url, bio, is_leader, is_host, sort_order
      FROM experts ORDER BY sort_order, name`),
    all(db, `SELECT eta.expert_id, t.id, t.name FROM expert_tag_assignments eta
      JOIN expert_tags t ON t.id = eta.tag_id ORDER BY t.sort_order, t.name`)
  ]);
  const grouped = new Map();
  for (const tag of tags) {
    if (!grouped.has(tag.expert_id)) grouped.set(tag.expert_id, []);
    grouped.get(tag.expert_id).push({ id: tag.id, name: tag.name });
  }
  return experts.map(expert => ({ ...expert, tags: grouped.get(expert.id) || [] }));
}

export async function getWinners(db) {
  return all(db, `SELECT sw.id, sw.season_id, sw.contestant_id, sw.status,
      sw.notes, s.number AS season_number, s.title AS season_title,
      c.display_name AS contestant_name, c.photo_url AS contestant_photo
    FROM season_winners sw
    JOIN seasons s ON s.id = sw.season_id
    LEFT JOIN contestants c ON c.id = sw.contestant_id
    ORDER BY s.number`);
}

export async function getEvents(db, includeUnpublished = false) {
  return all(db, `SELECT e.id, e.title, e.date_time, e.description,
      e.is_published, e.sort_order,
      (SELECT json_group_array(json_object(
        'id', ep.id, 'contestant_id', ep.contestant_id,
        'display_name', COALESCE(ep.display_name, c.display_name),
        'photo_url', c.photo_url
      )) FROM event_participants ep
      LEFT JOIN contestants c ON c.id = ep.contestant_id
      WHERE ep.event_id = e.id ORDER BY ep.sort_order) AS participants_json
    FROM events e ${includeUnpublished ? "" : "WHERE e.is_published = 1"}
    ORDER BY e.sort_order, e.date_time`);
}

export async function getArticles(db, includeDrafts = false) {
  return all(db, `SELECT slug, title, summary, content, cover_image,
      status, created_at, updated_at, published_at
    FROM articles ${includeDrafts ? "" : "WHERE status = 'published'"}
    ORDER BY COALESCE(published_at, created_at) DESC`);
}

export async function getArticle(db, slug, includeDraft = false) {
  return first(db, `SELECT slug, title, summary, content, cover_image,
      status, created_at, updated_at, published_at
    FROM articles WHERE slug = ? ${includeDraft ? "" : "AND status = 'published'"} LIMIT 1`, slug);
}

export async function getArticleAttachments(db, slug) {
  return all(db, `SELECT id, attachment_type, file_url, alt_text,
      sort_order, metadata_json FROM article_attachments
    WHERE article_slug = ? ORDER BY sort_order`, slug);
}

export async function getPolls(db, scope = "site", articleSlug = null) {
  const conditions = ["p.status = 'active'", "p.scope = ?"];
  const params = [scope];
  if (scope === "article") {
    if (!articleSlug) return [];
    conditions.push("p.article_slug = ?"); params.push(articleSlug);
  }
  const polls = await all(db, `SELECT p.id, p.scope, p.article_slug, p.title,
      p.description, p.max_selections, p.season_id, p.episode_id,
      p.status, p.starts_at, p.ends_at
    FROM polls p WHERE ${conditions.join(" AND ")}
      AND (p.starts_at IS NULL OR p.starts_at <= datetime('now'))
      AND (p.ends_at IS NULL OR p.ends_at >= datetime('now'))
    ORDER BY p.created_at DESC`, ...params);
  for (const poll of polls) {
    poll.options = await all(db, `SELECT id, label, sort_order FROM poll_options
      WHERE poll_id = ? ORDER BY sort_order`, poll.id);
    poll.participants = await all(db, `SELECT pp.id, pp.contestant_id,
        COALESCE(pp.display_name, c.display_name) AS display_name,
        c.photo_url
      FROM poll_participants pp LEFT JOIN contestants c ON c.id = pp.contestant_id
      WHERE pp.poll_id = ? ORDER BY pp.sort_order`, poll.id);
  }
  return polls;
}

export async function getSiteVersions(db) {
  const versions = await all(db, `SELECT id, version, release_date, created_at
    FROM site_versions ORDER BY release_date DESC, created_at DESC`);
  for (const version of versions) {
    version.changes = await all(db, `SELECT id, category, description, sort_order
      FROM site_version_changes WHERE version_id = ? ORDER BY sort_order`, version.id);
  }
  return versions;
}

export async function getSiteStatus(db) {
  const row = await first(db, "SELECT value FROM app_settings WHERE key = 'maintenance_mode'");
  return { maintenance: row?.value === "true" || row?.value === "1" };
}
