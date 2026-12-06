import { getDB } from "./db.js";
import {
  getSeasons, getEpisodes, getContestants, getContestant,
  getPerformances, getPerformancePhotos, getExperts, getWinners,
  getEvents, getArticles, getArticle, getArticleAttachments,
  getPolls, getSiteVersions, getSiteStatus
} from "./public.js";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: { ...JSON_HEADERS, ...headers }
  });
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = env.ALLOWED_ORIGIN || "https://nukavsevmeste.org";
  const headers = {
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "Content-Type,Authorization",
    "access-control-max-age": "86400",
    "vary": "Origin"
  };
  if (allowed === "*") headers["access-control-allow-origin"] = "*";
  else if (origin === allowed) headers["access-control-allow-origin"] = origin;
  return headers;
}

function withCors(response, request, env) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(request, env))) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status, statusText: response.statusText, headers
  });
}

function parseParticipants(row) {
  if (!row?.participants_json) return [];
  try {
    const parsed = JSON.parse(row.participants_json);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

async function getPollResults(db, pollId) {
  const rows = await db.prepare(`SELECT pvo.option_id, COUNT(*) AS votes
    FROM poll_vote_options pvo
    WHERE pvo.poll_id = ?
    GROUP BY pvo.option_id`).bind(pollId).all();
  const counts = {};
  let total = 0;
  for (const row of rows.results || []) {
    counts[row.option_id] = Number(row.votes) || 0;
    total += Number(row.votes) || 0;
  }
  return { counts, total };
}

async function route(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  }
  if (request.method !== "GET") {
    return json({ error: "Method not allowed" }, 405, { allow: "GET, OPTIONS" });
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const db = getDB(env);

  if (path === "/api/v2/health") {
    const row = await db.prepare("SELECT 1 AS ok").first();
    return json({ ok: row?.ok === 1, version: 2 });
  }
  if (path === "/api/v2/seasons") return json({ seasons: await getSeasons(db) });
  if (path === "/api/v2/episodes") {
    return json({ episodes: await getEpisodes(db, url.searchParams.get("seasonId")) });
  }
  if (path === "/api/v2/contestants") return json({ contestants: await getContestants(db) });

  const contestantMatch = path.match(/^\/api\/v2\/contestants\/([^/]+)$/);
  if (contestantMatch) {
    const contestant = await getContestant(db, decodeURIComponent(contestantMatch[1]));
    return contestant ? json({ contestant }) : json({ error: "Contestant not found" }, 404);
  }

  if (path === "/api/v2/performances") {
    const filters = {
      seasonId: url.searchParams.get("seasonId"),
      episodeId: url.searchParams.get("episodeId"),
      contestantId: url.searchParams.get("contestantId"),
      onlyHundred: url.searchParams.get("onlyHundred") === "1"
    };
    const score = url.searchParams.get("score");
    if (score !== null && score !== "") {
      const value = Number(score);
      if (!Number.isInteger(value) || value < 0 || value > 100) {
        return json({ error: "Score must be an integer from 0 to 100" }, 400);
      }
      filters.score = value;
    }
    return json({ performances: await getPerformances(db, filters) });
  }

  const photosMatch = path.match(/^\/api\/v2\/performances\/([^/]+)\/photos$/);
  if (photosMatch) {
    return json({ photos: await getPerformancePhotos(db, decodeURIComponent(photosMatch[1])) });
  }

  if (path === "/api/v2/experts") return json({ experts: await getExperts(db) });
  if (path === "/api/v2/winners") return json({ winners: await getWinners(db) });

  if (path === "/api/v2/events") {
    const rows = await getEvents(db);
    return json({ events: rows.map(row => ({ ...row, participants: parseParticipants(row) })) });
  }

  if (path === "/api/v2/articles") return json({ articles: await getArticles(db) });
  const articleMatch = path.match(/^\/api\/v2\/articles\/([a-z0-9-]{1,180})$/);
  if (articleMatch) {
    const slug = decodeURIComponent(articleMatch[1]);
    const article = await getArticle(db, slug);
    if (!article) return json({ error: "Article not found" }, 404);
    article.attachments = await getArticleAttachments(db, slug);
    return json({ article });
  }

  if (path === "/api/v2/polls") {
    const scope = url.searchParams.get("scope") || "site";
    if (!["site", "article"].includes(scope)) return json({ error: "Invalid poll scope" }, 400);
    const polls = await getPolls(db, scope, url.searchParams.get("articleSlug"));
    return json({ polls });
  }

  const pollResultsMatch = path.match(/^\/api\/v2\/polls\/([^/]+)\/results$/);
  if (pollResultsMatch) {
    const pollId = decodeURIComponent(pollResultsMatch[1]);
    const exists = await db.prepare("SELECT id FROM polls WHERE id = ?").bind(pollId).first();
    if (!exists) return json({ error: "Poll not found" }, 404);
    return json({ results: await getPollResults(db, pollId) });
  }

  if (path === "/api/v2/versions") return json({ versions: await getSiteVersions(db) });
  if (path === "/api/v2/site-status") return json(await getSiteStatus(db));

  return json({ error: "Route not found" }, 404);
}

export async function handleV2Request(request, env) {
  try {
    return withCors(await route(request, env), request, env);
  } catch (error) {
    console.error("v2 API error:", error);
    return withCors(json({ error: "Internal server error" }, 500), request, env);
  }
}

export default {
  fetch(request, env) {
    return handleV2Request(request, env);
  }
};
