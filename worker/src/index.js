const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const d1SetupByBinding = new WeakMap();

async function ensureD1Tables(env, setupKey, statements) {
  const db = env?.DB;
  if (!db || (typeof db !== "object" && typeof db !== "function")) {
    throw new Error("D1 binding is not configured");
  }

  let setups = d1SetupByBinding.get(db);
  if (!setups) {
    setups = new Map();
    d1SetupByBinding.set(db, setups);
  }

  let setup = setups.get(setupKey);
  if (!setup) {
    setup = (async () => {
      for (const statement of statements) {
        await db.prepare(statement).run();
      }
    })().catch(error => {
      setups.delete(setupKey);
      throw error;
    });
    setups.set(setupKey, setup);
  }

  await setup;
}

const TOKEN_TTL_SECONDS = 12 * 60 * 60;
const MAX_ARCHIVE_BYTES = 1_800_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const configured = String(env.ALLOWED_ORIGIN || "");
  const allowedOrigins = new Set([
    ...configured.split(",").map(value => value.trim()).filter(Boolean),
    "https://admin.nukavsevmeste.org"
  ]);
  const headers = {
    "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
    "access-control-allow-headers": "Content-Type,Authorization",
    "access-control-max-age": "86400",
    "vary": "Origin"
  };
  if (origin && allowedOrigins.has(origin)) headers["access-control-allow-credentials"] = "true";
  if (configured === "*") headers["access-control-allow-origin"] = "*";
  else if (origin && allowedOrigins.has(origin)) headers["access-control-allow-origin"] = origin;
  return headers;
}

function withCors(response, request, env) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(request, env))) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function fromBase64url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function importSigningKey(secret) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function issueToken(secret) {
  const payload = base64url(new TextEncoder().encode(JSON.stringify({ role: "admin", exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS })));
  const key = await importSigningKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return payload + "." + base64url(new Uint8Array(signature));
}


const USER_TTL = 30 * 24 * 60 * 60;
const USER_COOKIE = "nuka_user_session";
// Cloudflare Workers caps PBKDF2 at 100,000 iterations.
const PASSWORD_ITERATIONS = 100000;

const userTagSchemaSetup = new WeakMap();
async function ensureUserTables(env) {
  await ensureD1Tables(env, "site-users", [
    "CREATE TABLE IF NOT EXISTS site_users (id TEXT PRIMARY KEY, username TEXT NOT NULL, username_normalized TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, password_salt TEXT NOT NULL, created_at TEXT NOT NULL, last_login_at TEXT)",
    "CREATE TABLE IF NOT EXISTS user_auth_attempts (bucket TEXT PRIMARY KEY, started_at TEXT NOT NULL, attempts INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS user_profile_tags (user_id TEXT PRIMARY KEY REFERENCES site_users(id) ON DELETE CASCADE, tag_text TEXT NOT NULL, tag_color TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS user_profiles (user_id TEXT PRIMARY KEY REFERENCES site_users(id) ON DELETE CASCADE, description TEXT NOT NULL DEFAULT '', favorite_participant TEXT NOT NULL DEFAULT '', favorite_performance_id TEXT NOT NULL DEFAULT '', favorite_episode_season TEXT NOT NULL DEFAULT '', favorite_episode TEXT NOT NULL DEFAULT '', favorite_star_guest TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)"
  ]);
  let setup = userTagSchemaSetup.get(env.DB);
  if (!setup) {
    setup = (async () => {
      for (const sql of ["ALTER TABLE user_profile_tags ADD COLUMN tag_color_end TEXT NOT NULL DEFAULT ''", "ALTER TABLE user_profile_tags ADD COLUMN tag_gradient INTEGER NOT NULL DEFAULT 0"]) {
        try { await env.DB.prepare(sql).run(); } catch (error) { if (!/duplicate column/i.test(String(error?.message || error))) throw error; }
      }
    })().catch(error => { userTagSchemaSetup.delete(env.DB); throw error; });
    userTagSchemaSetup.set(env.DB, setup);
  }
  await setup;
}
function cookieValue(request) {
  const raw = request.headers.get("Cookie") || "";
  const found = raw.split(";").map(x => x.trim()).find(x => x.startsWith(USER_COOKIE + "="));
  return found ? found.slice(USER_COOKIE.length + 1) : "";
}
function sessionCookie(token, age) {
  return USER_COOKIE + "=" + token + "; Path=/; Domain=.nukavsevmeste.org; HttpOnly; Secure; SameSite=Lax; Max-Age=" + age;
}
function trustedOrigin(request) {
  const origin = request.headers.get("Origin") || "";
  return origin === "https://nukavsevmeste.org" || origin === "https://www.nukavsevmeste.org";
}
async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({name:"PBKDF2",salt,iterations:PASSWORD_ITERATIONS,hash:"SHA-256"}, key, 256);
  return new Uint8Array(bits);
}
function safeEqual(a,b) {
  if (a.length !== b.length) return false;
  let diff=0; for(let i=0;i<a.length;i++) diff |= a[i]^b[i];
  return diff===0;
}
async function makeUserToken(user, secret) {
  const payload=base64url(new TextEncoder().encode(JSON.stringify({role:"user",sub:user.id,username:user.username,exp:Math.floor(Date.now()/1000)+USER_TTL})));
  const key=await importSigningKey(secret);
  const sig=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(payload));
  return payload+"."+base64url(new Uint8Array(sig));
}
async function currentUser(request,env) {
  if(!env.SESSION_SECRET) return null;
  const parts=cookieValue(request).split(".");
  if(parts.length!==2) return null;
  try {
    const key=await importSigningKey(env.SESSION_SECRET);
    if(!await crypto.subtle.verify("HMAC",key,fromBase64url(parts[1]),new TextEncoder().encode(parts[0]))) return null;
    const p=JSON.parse(new TextDecoder().decode(fromBase64url(parts[0])));
    if(p.role!=="user"||!p.sub||Number(p.exp)<=Math.floor(Date.now()/1000)) return null;
    await ensureUserTables(env);
    const u=await env.DB.prepare("SELECT u.id,u.username,u.created_at,t.tag_text,t.tag_color,t.tag_color_end,t.tag_gradient,p.description,p.favorite_participant,p.favorite_performance_id,p.favorite_episode_season,p.favorite_episode,p.favorite_star_guest FROM site_users u LEFT JOIN user_profile_tags t ON t.user_id=u.id LEFT JOIN user_profiles p ON p.user_id=u.id WHERE u.id=?").bind(p.sub).first();
    return u?{id:u.id,username:u.username,createdAt:u.created_at,profileTag:u.tag_text?{text:u.tag_text,color:u.tag_color,colorEnd:u.tag_color_end||u.tag_color,gradient:Number(u.tag_gradient)===1}:null,profile:{description:u.description||"",favoriteParticipant:u.favorite_participant||"",favoritePerformanceId:u.favorite_performance_id||"",favoriteEpisodeSeason:u.favorite_episode_season||"",favoriteEpisode:u.favorite_episode||"",favoriteStarGuest:u.favorite_star_guest||""}}:null;
  } catch { return null; }
}
async function authRateLimit(env,bucket,max) {
  const now=Date.now(),cutoff=new Date(now-15*60*1000).toISOString(),stamp=new Date(now).toISOString();
  const row=await env.DB.prepare("SELECT started_at,attempts FROM user_auth_attempts WHERE bucket=?").bind(bucket).first();
  if(row&&row.started_at>cutoff&&Number(row.attempts)>=max) return false;
  if(row&&row.started_at>cutoff) await env.DB.prepare("UPDATE user_auth_attempts SET attempts=attempts+1 WHERE bucket=?").bind(bucket).run();
  else await env.DB.prepare("INSERT INTO user_auth_attempts(bucket,started_at,attempts) VALUES(?,?,1) ON CONFLICT(bucket) DO UPDATE SET started_at=excluded.started_at,attempts=1").bind(bucket,stamp).run();
  return true;
}
async function authBucket(value) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))));
}

async function triggerSeoGeneration(env, participantCount) {
  const token = env.GITHUB_TOKEN;
  if (!token) return { queued: false, reason: "not_configured" };
  const repository = String(env.GITHUB_REPOSITORY || "Narek7445/nukavsevmeste");
  const response = await fetch("https://api.github.com/repos/" + repository + "/dispatches", {
    method: "POST",
    headers: {
      "Accept": "application/vnd.github+json",
      "User-Agent": "nukavsevmeste-seo-worker",
      "Authorization": "Bearer " + token,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      event_type: "participants-updated",
      client_payload: { participantCount, updatedAt: new Date().toISOString() }
    })
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error("SEO dispatch failed:", response.status, detail.slice(0, 500));
    return { queued: false, reason: "dispatch_failed", status: response.status, detail: detail.slice(0, 300) };
  }
  return { queued: true };
}

async function isAdmin(request, env) {
  if (!env.SESSION_SECRET) return false;
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  try {
    const key = await importSigningKey(env.SESSION_SECRET);
    const valid = await crypto.subtle.verify("HMAC", key, fromBase64url(parts[1]), new TextEncoder().encode(parts[0]));
    if (!valid) return false;
    const payload = JSON.parse(new TextDecoder().decode(fromBase64url(parts[0])));
    return payload.role === "admin" && Number(payload.exp) > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}




let accessKeysCache = null;
let accessKeysCacheUntil = 0;

async function isAccessAuthorized(request) {
  const token = request.headers.get("Cf-Access-Jwt-Assertion") || "";
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const header = JSON.parse(new TextDecoder().decode(fromBase64url(parts[0])));
    const claims = JSON.parse(new TextDecoder().decode(fromBase64url(parts[1])));
    if (header.alg !== "RS256" || !header.kid) return false;
    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== "https://rough-frost-5683.cloudflareaccess.com" ||
        !(Array.isArray(claims.aud) ? claims.aud.includes("111f98c0822ad827260310216a61678b52912ec249a4cb61f0ca8cccd8002441") : claims.aud === "111f98c0822ad827260310216a61678b52912ec249a4cb61f0ca8cccd8002441") ||
        Number(claims.exp) <= now || claims.email !== "narekivanyan050@gmail.com") return false;

    if (!accessKeysCache || accessKeysCacheUntil < Date.now()) {
      const response = await fetch("https://rough-frost-5683.cloudflareaccess.com/cdn-cgi/access/certs", {
        headers: { "Accept": "application/json" },
        cf: { cacheTtl: 600, cacheEverything: true }
      });
      if (!response.ok) return false;
      accessKeysCache = await response.json();
      accessKeysCacheUntil = Date.now() + 10 * 60 * 1000;
    }
    const jwk = (accessKeysCache.keys || []).find(key => key.kid === header.kid);
    if (!jwk) return false;
    const publicKey = await crypto.subtle.importKey(
      "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
    );
    return await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", publicKey, fromBase64url(parts[2]),
      new TextEncoder().encode(parts[0] + "." + parts[1])
    );
  } catch {
    return false;
  }
}

async function ensureArticlesTable(env) {
  await ensureD1Tables(env, "articles", [
    "CREATE TABLE IF NOT EXISTS articles (slug TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', content TEXT NOT NULL, cover_image TEXT, attachments_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL CHECK(status IN ('draft','published')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, published_at TEXT)",
    "CREATE TABLE IF NOT EXISTS article_reactions (article_slug TEXT NOT NULL, voter_id TEXT NOT NULL, reaction TEXT NOT NULL CHECK(reaction IN ('❤️','👍','😂','😮','😢')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(article_slug, voter_id))",
    "CREATE INDEX IF NOT EXISTS idx_article_reactions_slug ON article_reactions(article_slug)",
    "CREATE TABLE IF NOT EXISTS article_polls (article_slug TEXT PRIMARY KEY, poll_json TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS article_poll_votes (article_slug TEXT NOT NULL, voter_id TEXT NOT NULL, option_ids_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(article_slug,voter_id))"
  ]);
}
function parseArticleRow(row) {
  if (!row) return null;
  let attachments=[];try{attachments=JSON.parse(row.attachments_json||"[]")}catch{}
  return {slug:row.slug,title:row.title,summary:row.summary||"",content:row.content||"",coverImage:row.cover_image||"",attachments:Array.isArray(attachments)?attachments:[],status:row.status,createdAt:row.created_at,updatedAt:row.updated_at,publishedAt:row.published_at||null};
}


async function getArticlePoll(env, slug, voterId = "") {
  const row = await env.DB.prepare("SELECT poll_json FROM article_polls WHERE article_slug = ?").bind(slug).first();
  if (!row) return null;
  let poll; try { poll = JSON.parse(row.poll_json); } catch { return null; }
  const rows = await env.DB.prepare("SELECT option_ids_json FROM article_poll_votes WHERE article_slug = ?").bind(slug).all();
  const counts = {}; let total = 0; let selected = [];
  for (const vote of rows.results || []) {
    let ids = []; try { ids = JSON.parse(vote.option_ids_json || "[]"); } catch {}
    if (!Array.isArray(ids)) continue;
    total++;
    for (const id of ids) counts[id] = (counts[id] || 0) + 1;
  }
  if (voterId) {
    const mine = await env.DB.prepare("SELECT option_ids_json FROM article_poll_votes WHERE article_slug = ? AND voter_id = ?").bind(slug, voterId).first();
    if (mine) { try { selected = JSON.parse(mine.option_ids_json || "[]"); } catch {} }
  }
  return { ...poll, results: { counts, total }, alreadyVoted: selected.length > 0, selected };
}

async function readArchive(env) {
  const row = await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind("participants").first();
  if (!row) return [];
  try {
    const value = JSON.parse(row.value);
    return Array.isArray(value) ? value : [];
  } catch {
    throw new Error("Archive data in D1 is invalid JSON");
  }
}

function isHiddenPerformance(item) {
  return item?.hidden === true || item?.hidden === 1 ||
    ["true", "1"].includes(String(item?.hidden ?? "").trim().toLowerCase());
}

function publicArchive(participants) {
  const hiddenPhotoUrls = new Set();
  for (const item of participants) {
    if (!isHiddenPerformance(item)) continue;
    for (const src of [...(Array.isArray(item.photos) ? item.photos : []), item.photo || ""]) {
      if (typeof src === "string" && src) hiddenPhotoUrls.add(src);
    }
  }
  return participants.map(item => {
    if (isHiddenPerformance(item)) return item;
    const photos = (Array.isArray(item.photos) ? item.photos : []).filter(src =>
      typeof src === "string" && src && !hiddenPhotoUrls.has(src)
    );
    const photo = item.photo && !hiddenPhotoUrls.has(item.photo) ? item.photo : (photos[0] || "");
    const primaryPhoto = item.primaryPhoto && !hiddenPhotoUrls.has(item.primaryPhoto) &&
      (photos.includes(item.primaryPhoto) || item.primaryPhoto === photo) ? item.primaryPhoto : "";
    return { ...item, photos, photo, primaryPhoto };
  });
}

function validateArchive(value) {
  if (!Array.isArray(value)) return "Ожидается массив выступлений.";
  if (value.length > 5000) return "В архиве слишком много записей (максимум 5000).";
  const seenPerformances = new Set();
  const normalizePart = value => String(value ?? "").normalize("NFKC").toLocaleLowerCase("ru").replace(/ё/g, "е").replace(/[«»"\u0027“”‘’]/g, "").replace(/[‐‑‒–—]/g, "-").replace(/\s+/g, " ").trim();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return "Каждая запись должна быть объектом.";
    if (!String(item.firstName || "").trim() || !String(item.song || "").trim()) {
      return "У каждой записи должны быть имя и название песни.";
    }
    const duplicateKey = JSON.stringify([
      normalizePart(item.firstName), normalizePart(item.lastName),
      normalizePart(item.season), normalizePart(item.episode), normalizePart(item.song)
    ]);
    if (seenPerformances.has(duplicateKey)) {
      return "В архиве обнаружено повторное выступление: один участник не может иметь одинаковую песню в том же сезоне и выпуске.";
    }
    seenPerformances.add(duplicateKey);
    if (item.videoUrl) { try { const videoUrl = new URL(String(item.videoUrl)); if (videoUrl.protocol !== "https:" || !["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "www.youtube-nocookie.com"].includes(videoUrl.hostname) || String(item.videoUrl).length > 500) return "Ссылка на выступление должна вести на YouTube и использовать HTTPS."; } catch { return "Укажите корректную ссылку на видео выступления."; } }
    if (item.starGuests !== undefined && (!Array.isArray(item.starGuests) || item.starGuests.length > 20 || item.starGuests.some(g => !g || typeof g.name !== "string" || !g.name.trim() || g.name.length > 100 || typeof g.photo !== "string" || !/^https:\/\//.test(g.photo)))) return "Список звёздных гостей некорректен (максимум 20, нужны имя и HTTPS-фото).";
    if (typeof item.photo === "string" && item.photo.startsWith("data:")) return "Фотографии нужно загрузить в хранилище R2, а не сохранять в JSON.";
    if (Array.isArray(item.photos) && item.photos.some(photo => typeof photo === "string" && photo.startsWith("data:"))) {
      return "Фотографии нужно загрузить в хранилище R2, а не сохранять в JSON.";
    }
  }
  return null;
}

async function ensureVoteTable(env) {
  await ensureD1Tables(env, "performance_votes", [
    "CREATE TABLE IF NOT EXISTS performance_votes (performance_id TEXT NOT NULL, voter_id TEXT NOT NULL, choice TEXT NOT NULL CHECK(choice IN ('yes','no')), created_at TEXT NOT NULL, PRIMARY KEY(performance_id, voter_id))"
  ]);
}

async function readPolls(env, ids) {
  await ensureVoteTable(env);
  const result = ids.length
    ? await env.DB.prepare("SELECT performance_id, choice, COUNT(*) AS count FROM performance_votes WHERE performance_id IN (" + ids.map(() => "?").join(",") + ") GROUP BY performance_id, choice").bind(...ids).all()
    : await env.DB.prepare("SELECT performance_id, choice, COUNT(*) AS count FROM performance_votes GROUP BY performance_id, choice").all();
  const polls = {};
  for (const id of ids) polls[id] = { yes: 0, no: 0 };
  for (const row of result.results || []) {
    if (!polls[row.performance_id]) polls[row.performance_id] = { yes: 0, no: 0 };
    polls[row.performance_id][row.choice] = Number(row.count) || 0;
  }
  return polls;
}



async function ensureSitePollVoteTable(env) {
  await ensureD1Tables(env, "site_poll_votes", [
    "CREATE TABLE IF NOT EXISTS site_poll_votes (poll_id TEXT NOT NULL, voter_id TEXT NOT NULL, option_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(poll_id,voter_id))"
  ]);
}
async function ensureSitePollMultiVoteTable(env) {
  await ensureD1Tables(env, "site_poll_multi_votes", [
    "CREATE TABLE IF NOT EXISTS site_poll_multi_votes (poll_id TEXT NOT NULL, voter_id TEXT NOT NULL, option_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(poll_id,voter_id,option_id))"
  ]);
}
async function getSitePolls(env){const row=await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind("site_polls").first();let polls=[];try{polls=row?JSON.parse(row.value):[]}catch{}return Array.isArray(polls)?polls:[]}
async function getSitePollResults(env,pollId){await ensureSitePollVoteTable(env);await ensureSitePollMultiVoteTable(env);const [legacy,multi]=await Promise.all([env.DB.prepare("SELECT option_id,COUNT(*) AS count FROM site_poll_votes WHERE poll_id=? GROUP BY option_id").bind(pollId).all(),env.DB.prepare("SELECT option_id,COUNT(*) AS count FROM site_poll_multi_votes WHERE poll_id=? GROUP BY option_id").bind(pollId).all()]);const counts={};let total=0;for(const r of [...(legacy.results||[]),...(multi.results||[])]){counts[r.option_id]=(counts[r.option_id]||0)+(Number(r.count)||0);total+=Number(r.count)||0}return {counts,total}}


async function cachedSitePollResults(request, env, pollId, refresh = false) {
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = "/api/site-polls/results";
  cacheUrl.search = "";
  cacheUrl.searchParams.set("id", pollId);
  const cacheRequest = new Request(cacheUrl.toString(), { method: "GET" });

  if (!refresh) {
    try {
      const cached = await caches.default.match(cacheRequest);
      if (cached) return await cached.json();
    } catch {}
  }

  const result = await getSitePollResults(env, pollId);
  try {
    await caches.default.put(
      cacheRequest,
      json(result, 200, { "cache-control": "public, max-age=10" })
    );
  } catch {}
  return result;
}

async function ensureCommunityTables(env) {
  await ensureD1Tables(env, "community", [
    "CREATE TABLE IF NOT EXISTS site_visits (id INTEGER PRIMARY KEY AUTOINCREMENT, visitor_id TEXT NOT NULL, country TEXT NOT NULL, page TEXT NOT NULL, created_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS site_feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT '', message TEXT NOT NULL, created_at TEXT NOT NULL)"
  ]);
}

async function cachedJsonResponse(request, ttlSeconds, createResponse) {
  const cache = caches.default;
  const cacheRequest = new Request(request.url, { method: "GET" });
  try {
    const cached = await cache.match(cacheRequest);
    if (cached) return cached;
  } catch {}

  const response = await createResponse();
  if (!response.ok) return response;

  const headers = new Headers(response.headers);
  headers.set("cache-control", "public, max-age=" + ttlSeconds);
  const cacheable = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
  try { await cache.put(cacheRequest, cacheable.clone()); } catch {}
  return cacheable;
}

async function invalidatePublicCache(request, path, env) {
  try {
    // Public GET responses are cached under the public API hostname, while
    // admin mutations arrive through admin.nukavsevmeste.org/api/*.
    const publicOrigin = env.PUBLIC_API_ORIGIN || new URL(request.url).origin;
    const cacheRequest = new Request(new URL(path, publicOrigin).toString(), { method: "GET" });
    await caches.default.delete(cacheRequest);
  } catch {}
}

async function handleApi(request, env, url) {
  const path = url.pathname;




  if (path === "/api/auth/me" && request.method === "GET") {
    try { const user=await currentUser(request,env); return json({authenticated:!!user,user},200,{"cache-control":"no-store"}); }
    catch { return json({error:"Не удалось проверить сессию."},500,{"cache-control":"no-store"}); }
  }
  if (path === "/api/auth/profile" && request.method === "PUT") {
    if (!trustedOrigin(request)) return json({error:"Недопустимый источник запроса."},403);
    const user = await currentUser(request, env);
    if (!user) return json({error:"Требуется вход в аккаунт."},401);
    let body; try { body = await request.json(); } catch { return json({error:"Некорректный JSON."},400); }
    const fields = {
      description: typeof body?.description === "string" ? body.description.trim() : "",
      favoriteParticipant: typeof body?.favoriteParticipant === "string" ? body.favoriteParticipant.trim() : "",
      favoritePerformanceId: typeof body?.favoritePerformanceId === "string" ? body.favoritePerformanceId.trim() : "",
      favoriteEpisodeSeason: typeof body?.favoriteEpisodeSeason === "string" ? body.favoriteEpisodeSeason.trim() : "",
      favoriteEpisode: typeof body?.favoriteEpisode === "string" ? body.favoriteEpisode.trim() : "",
      favoriteStarGuest: typeof body?.favoriteStarGuest === "string" ? body.favoriteStarGuest.trim() : ""
    };
    if (fields.description.length > 500 || Object.entries(fields).some(([key,value]) => key !== "description" && value.length > 180)) return json({error:"Превышена допустимая длина одного из полей."},400);
    try {
      await ensureUserTables(env);
      const row = await env.DB.prepare("SELECT value FROM app_state WHERE key=?").bind("participants").first();
      let data=[]; try { data=JSON.parse(row?.value || "[]"); } catch {}
      const visible=(Array.isArray(data)?data:[]).filter(item=>item && ![true,1,"true","1"].includes(typeof item.hidden==="string"?item.hidden.toLowerCase():item.hidden));
      const personName=item=>(String(item.firstName||item.first_name||"")+" "+String(item.lastName||item.last_name||"")).trim() || String(item.fullName||item.name||"").trim();
      if(fields.favoriteParticipant && !visible.some(item=>personName(item)===fields.favoriteParticipant)) return json({error:"Участник не найден в архиве."},400);
      if(fields.favoritePerformanceId && !visible.some(item=>String(item.id)===fields.favoritePerformanceId)) return json({error:"Выступление не найдено в архиве."},400);
      if((fields.favoriteEpisodeSeason || fields.favoriteEpisode) && !visible.some(item=>String(item.season||"")===fields.favoriteEpisodeSeason && String(item.episode||"")===fields.favoriteEpisode)) return json({error:"Выпуск не найден в архиве."},400);
      if(fields.favoriteStarGuest && !visible.some(item=>Array.isArray(item.starGuests) && item.starGuests.some(g=>g && String(g.name||"").trim()===fields.favoriteStarGuest))) return json({error:"Звёздный гость не найден в архиве."},400);
      await env.DB.prepare("INSERT INTO user_profiles(user_id,description,favorite_participant,favorite_performance_id,favorite_episode_season,favorite_episode,favorite_star_guest,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET description=excluded.description,favorite_participant=excluded.favorite_participant,favorite_performance_id=excluded.favorite_performance_id,favorite_episode_season=excluded.favorite_episode_season,favorite_episode=excluded.favorite_episode,favorite_star_guest=excluded.favorite_star_guest,updated_at=excluded.updated_at").bind(user.id,fields.description,fields.favoriteParticipant,fields.favoritePerformanceId,fields.favoriteEpisodeSeason,fields.favoriteEpisode,fields.favoriteStarGuest,new Date().toISOString()).run();
      return json({ok:true,profile:fields},200,{"cache-control":"no-store"});
    } catch(error) { console.error("Profile update failed:",error); return json({error:"Не удалось сохранить профиль."},500,{"cache-control":"no-store"}); }
  }

  if (request.method === "GET" && path.startsWith("/api/members/")) {
    let username; try { username=decodeURIComponent(path.slice("/api/members/".length)); } catch { return json({error:"Некорректная ссылка."},400); }
    if (!username || username.length>24) return json({error:"Пользователь не найден."},404);
    try {
      await ensureUserTables(env);
      const row=await env.DB.prepare("SELECT u.username,u.created_at,t.tag_text,t.tag_color,t.tag_color_end,t.tag_gradient,p.description,p.favorite_participant,p.favorite_performance_id,p.favorite_episode_season,p.favorite_episode,p.favorite_star_guest FROM site_users u LEFT JOIN user_profile_tags t ON t.user_id=u.id LEFT JOIN user_profiles p ON p.user_id=u.id WHERE u.username_normalized=?").bind(username.toLocaleLowerCase("ru-RU")).first();
      if (!row) return json({error:"Пользователь не найден."},404,{"cache-control":"no-store"});
      const profile={description:row.description||"",favoriteParticipant:row.favorite_participant||"",favoritePerformanceId:row.favorite_performance_id||"",favoriteEpisodeSeason:row.favorite_episode_season||"",favoriteEpisode:row.favorite_episode||"",favoriteStarGuest:row.favorite_star_guest||""};
      const archiveRow=await env.DB.prepare("SELECT value FROM app_state WHERE key=?").bind("participants").first();
      let archive=[]; try { archive=JSON.parse(archiveRow?.value||"[]"); } catch {}
      const visible=(Array.isArray(archive)?archive:[]).filter(item=>item && ![true,1,"true","1"].includes(typeof item.hidden==="string"?item.hidden.toLowerCase():item.hidden));
      const personName=item=>(String(item.firstName||item.first_name||"")+" "+String(item.lastName||item.last_name||"")).trim() || String(item.fullName||item.name||"").trim();
      const photo=value=>{try{const u=new URL(String(value||""));return u.protocol==="https:"?u.toString():"";}catch{return "";}};
      const participant=visible.find(item=>personName(item)===profile.favoriteParticipant);
      const performance=visible.find(item=>String(item.id)===profile.favoritePerformanceId);
      const episode=visible.find(item=>String(item.season||"")===profile.favoriteEpisodeSeason && String(item.episode||"")===profile.favoriteEpisode);
      const guestItem=visible.find(item=>Array.isArray(item.starGuests) && item.starGuests.some(g=>g && String(g.name||"").trim()===profile.favoriteStarGuest));
      const guest=guestItem?.starGuests?.find(g=>g && String(g.name||"").trim()===profile.favoriteStarGuest);
      const imageOf=item=>photo(item?.primaryPhoto || item?.photo || (Array.isArray(item?.photos)?item.photos[0]:""));
      const performancePhotosOf=item=>[...new Set([item?.primaryPhoto,item?.photo,...(Array.isArray(item?.photos)?item.photos:[])].map(photo).filter(Boolean))];
      const performanceImageOf=item=>{const candidates=performancePhotosOf(item);const primary=photo(item?.primaryPhoto);return candidates.find(src=>src!==primary)||candidates[0]||"";};
      const performancePhotos=performance?performancePhotosOf(performance):[];
      return json({user:{username:row.username,createdAt:row.created_at,profileTag:row.tag_text?{text:row.tag_text,color:row.tag_color}:null},profile,favorites:{participant:participant?{name:profile.favoriteParticipant,photo:imageOf(participant)}:null,performance:performance?{id:profile.favoritePerformanceId,name:personName(performance),song:String(performance.song||""),season:String(performance.season||""),episode:String(performance.episode||""),photo:performanceImageOf(performance),photos:performancePhotos}:null,episode:episode?{season:profile.favoriteEpisodeSeason,episode:profile.favoriteEpisode}:null,starGuest:guest?{name:profile.favoriteStarGuest,photo:photo(guest.photo)}:null}},200,{"cache-control":"public, max-age=30, s-maxage=60","x-content-type-options":"nosniff"});
    } catch(error) { console.error("Public member profile failed:",error); return json({error:"Не удалось загрузить профиль."},500,{"cache-control":"no-store"}); }
  }
  if (path === "/api/auth/register" && request.method === "POST") {
    if(!trustedOrigin(request)) return json({error:"Недопустимый источник запроса."},403);
    let body; try{body=await request.json()}catch{return json({error:"Некорректный JSON."},400)}
    const username=typeof body?.username==="string"?body.username.trim():"";
    const password=typeof body?.password==="string"?body.password:"";
    const normalized=username.toLocaleLowerCase("ru-RU");
    if(!/^[\p{L}\p{N}_.-]{3,24}$/u.test(username)) return json({error:"Имя пользователя: 3–24 символа, буквы, цифры, точка, дефис или подчёркивание."},400);
    if(password.length<10||password.length>128) return json({error:"Пароль должен содержать от 10 до 128 символов."},400);
    if(!env.SESSION_SECRET) return json({error:"Авторизация пока не настроена."},503);
    let registrationStage="prepare";
    try {
      await ensureUserTables(env);
      registrationStage="rate_limit";
      const ip=request.headers.get("CF-Connecting-IP")||"unknown";
      if(!await authRateLimit(env,"register:"+await authBucket(ip),5)) return json({error:"Слишком много попыток. Повторите через 15 минут."},429);
      registrationStage="password_hash";
      const salt=crypto.getRandomValues(new Uint8Array(16));
      const hash=await passwordHash(password,salt);
      const user={id:crypto.randomUUID(),username,createdAt:new Date().toISOString()};
      registrationStage="database_insert";
      try {
        await env.DB.prepare("INSERT INTO site_users(id,username,username_normalized,password_hash,password_salt,created_at) VALUES(?,?,?,?,?,?)")
          .bind(user.id,username,normalized,base64url(hash),base64url(salt),user.createdAt).run();
      } catch(error) {
        if(String(error.message||"").toLowerCase().includes("unique")) return json({error:"Это имя пользователя уже занято."},409);
        throw error;
      }
      registrationStage="session_token";
      const token=await makeUserToken(user,env.SESSION_SECRET);
      return json({ok:true,user},201,{"set-cookie":sessionCookie(token,USER_TTL),"cache-control":"no-store"});
    } catch(error) {
      console.error("Registration error:",{stage:registrationStage,name:error?.name||"Error",message:String(error?.message||error).slice(0,300)});
      return json({error:"Не удалось создать аккаунт.",stage:registrationStage},500);
    }
  }
  if (path === "/api/auth/login" && request.method === "POST") {
    if(!trustedOrigin(request)) return json({error:"Недопустимый источник запроса."},403);
    let body; try{body=await request.json()}catch{return json({error:"Некорректный JSON."},400)}
    const username=typeof body?.username==="string"?body.username.trim():"";
    const password=typeof body?.password==="string"?body.password:"";
    if(!username||username.length>24||!password||password.length>128) return json({error:"Проверьте имя пользователя и пароль."},400);
    if(!env.SESSION_SECRET) return json({error:"Авторизация пока не настроена."},503);
    try {
      await ensureUserTables(env);
      const ip=request.headers.get("CF-Connecting-IP")||"unknown";
      const bucket="login:"+await authBucket(ip+"|"+username.toLocaleLowerCase("ru-RU"));
      if(!await authRateLimit(env,bucket,8)) return json({error:"Слишком много попыток входа. Повторите через 15 минут."},429);
      const row=await env.DB.prepare("SELECT id,username,password_hash,password_salt,created_at FROM site_users WHERE username_normalized=?").bind(username.toLocaleLowerCase("ru-RU")).first();
      let valid=false;
      if(row){const candidate=await passwordHash(password,fromBase64url(row.password_salt));valid=safeEqual(candidate,fromBase64url(row.password_hash))}
      if(!valid) return json({error:"Неверное имя пользователя или пароль."},401);
      await env.DB.prepare("DELETE FROM user_auth_attempts WHERE bucket=?").bind(bucket).run();
      await env.DB.prepare("UPDATE site_users SET last_login_at=? WHERE id=?").bind(new Date().toISOString(),row.id).run();
      const user={id:row.id,username:row.username,createdAt:row.created_at};
      const token=await makeUserToken(user,env.SESSION_SECRET);
      return json({ok:true,user},200,{"set-cookie":sessionCookie(token,USER_TTL),"cache-control":"no-store"});
    } catch(error) { console.error("Login error:",error); return json({error:"Не удалось выполнить вход."},500); }
  }
  if (path === "/api/auth/logout" && request.method === "POST") {
    if(!trustedOrigin(request)) return json({error:"Недопустимый источник запроса."},403);
    return json({ok:true},200,{"set-cookie":sessionCookie("",0),"cache-control":"no-store"});
  }

  // Legacy compatibility: analytics are no longer written to D1.
  if (request.method === "POST" && path === "/api/analytics/view") {
    return json({ ok: true, disabled: true }, 200, { "cache-control": "no-store" });
  }

  if (request.method === "POST" && path === "/api/feedback") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "Некорректный JSON." }, 400); }
    const name = String(body?.name || "").trim().slice(0, 80);
    const message = String(body?.message || "").trim();
    if (String(body?.website || "").trim()) return json({ ok: true });
    if (message.length < 5 || message.length > 2000) return json({ error: "Отзыв должен содержать от 5 до 2000 символов." }, 400);
    try {
      await ensureCommunityTables(env);
      await env.DB.prepare("INSERT INTO site_feedback (name, message, created_at) VALUES (?, ?, ?)")
        .bind(name, message, new Date().toISOString()).run();
      return json({ ok: true });
    } catch (error) { return json({ error: "Не удалось отправить отзыв.", detail: error.message }, 500); }
  }


  if (request.method === "POST" && path === "/api/articles/reaction") {
    let body;try{body=await request.json()}catch{return json({error:"Некорректный JSON."},400)}
    const slug=String(body?.slug||"").trim(),voterId=String(body?.voterId||""),reaction=String(body?.reaction||"");
    const allowed=new Set(["❤️","👍","😂","😮","😢"]);
    if(!/^[a-z0-9-]{1,180}$/.test(slug)||!/^[a-zA-Z0-9_-]{16,80}$/.test(voterId)||(reaction&&!allowed.has(reaction)))return json({error:"Некорректные данные реакции."},400);
    try{
      await ensureArticlesTable(env);
      const exists=await env.DB.prepare("SELECT slug FROM articles WHERE slug = ? AND status = 'published'").bind(slug).first();
      if(!exists)return json({error:"Статья не найдена."},404);
      const now=new Date().toISOString();
      if(!reaction)await env.DB.prepare("DELETE FROM article_reactions WHERE article_slug = ? AND voter_id = ?").bind(slug,voterId).run();
      else await env.DB.prepare("INSERT INTO article_reactions (article_slug,voter_id,reaction,created_at,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(article_slug,voter_id) DO UPDATE SET reaction=excluded.reaction,updated_at=excluded.updated_at").bind(slug,voterId,reaction,now,now).run();
      const rows=await env.DB.prepare("SELECT reaction,COUNT(*) AS count FROM article_reactions WHERE article_slug = ? GROUP BY reaction").bind(slug).all();
      const reactionCounts={};for(const row of rows.results||[])reactionCounts[row.reaction]=Number(row.count)||0;
      return json({ok:true,reactionCounts,myReaction:reaction||null},200,{"cache-control":"no-store"});
    }catch(error){return json({error:"Не удалось сохранить реакцию."},500);}
  }


  if (request.method === "POST" && path === "/api/article-polls/vote") {
    let body; try { body = await request.json(); } catch { return json({error:"Некорректный JSON."},400); }
    const slug=String(body?.slug||""),voterId=String(body?.voterId||""),optionIds=Array.isArray(body?.optionIds)?[...new Set(body.optionIds.map(String))]:[];
    if(!/^[a-z0-9-]{1,180}$/.test(slug)||!/^[a-zA-Z0-9_-]{16,80}$/.test(voterId)||!optionIds.length||optionIds.length>3)return json({error:"Проверьте выбранные варианты."},400);
    try{
      await ensureArticlesTable(env);
      const article=await env.DB.prepare("SELECT slug FROM articles WHERE slug=? AND status='published'").bind(slug).first();
      if(!article)return json({error:"Статья не найдена."},404);
      const poll=await env.DB.prepare("SELECT poll_json FROM article_polls WHERE article_slug=?").bind(slug).first();
      if(!poll)return json({error:"Опрос недоступен."},404);
      const config=JSON.parse(poll.poll_json),valid=new Set((config.options||[]).map(o=>o.id));
      if(optionIds.length>Number(config.maxSelections||1)||optionIds.some(id=>!valid.has(id)))return json({error:"Выберите допустимое количество вариантов."},400);
      const inserted=await env.DB.prepare("INSERT OR IGNORE INTO article_poll_votes (article_slug,voter_id,option_ids_json,created_at) VALUES (?,?,?,?)").bind(slug,voterId,JSON.stringify(optionIds),new Date().toISOString()).run();
      if(!(inserted.meta?.changes>0))return json({error:"Вы уже голосовали в этом опросе."},409);
      return json({ok:true,poll:await getArticlePoll(env,slug,voterId)},200,{"cache-control":"no-store"});
    }catch(error){return json({error:"Не удалось сохранить голос.",detail:error.message},500)}
  }

  if (request.method === "GET" && path === "/api/articles") {
    try {
      await ensureArticlesTable(env);
      const voterId=String(url.searchParams.get("voterId")||"");
      if(voterId&&!/^[a-zA-Z0-9_-]{16,80}$/.test(voterId))return json({error:"Некорректный идентификатор посетителя."},400);
      const slug=String(url.searchParams.get("id")||"").trim();
      if(slug){
        if(!/^[a-z0-9-]{1,180}$/.test(slug))return json({error:"Некорректная ссылка на статью."},400);
        const row=await env.DB.prepare("SELECT * FROM articles WHERE slug = ? AND status = 'published'").bind(slug).first();
        if(!row)return json({error:"Статья не найдена."},404,{"cache-control":"no-store"});
        const stats=await env.DB.prepare("SELECT reaction,COUNT(*) AS count FROM article_reactions WHERE article_slug = ? GROUP BY reaction").bind(slug).all();
        const reactionCounts={};for(const item of stats.results||[])reactionCounts[item.reaction]=Number(item.count)||0;
        const mine=voterId?await env.DB.prepare("SELECT reaction FROM article_reactions WHERE article_slug = ? AND voter_id = ?").bind(slug,voterId).first():null;
        const articlePoll=await getArticlePoll(env,slug,voterId);return json({article:{...parseArticleRow(row),reactionCounts,myReaction:mine?.reaction||null,poll:articlePoll}},200,{"cache-control":"no-store"});
      }
      const result=await env.DB.prepare("SELECT * FROM articles WHERE status = 'published' ORDER BY published_at DESC, created_at DESC LIMIT 100").all();
      const articles=(result.results||[]).map(parseArticleRow);
      const stats=await env.DB.prepare("SELECT article_slug,reaction,COUNT(*) AS count FROM article_reactions GROUP BY article_slug,reaction").all();
      const mine=voterId?await env.DB.prepare("SELECT article_slug,reaction FROM article_reactions WHERE voter_id = ?").bind(voterId).all():{results:[]};
      const countsBySlug={},mineBySlug={};
      for(const item of stats.results||[]){(countsBySlug[item.article_slug]??={})[item.reaction]=Number(item.count)||0}
      for(const item of mine.results||[])mineBySlug[item.article_slug]=item.reaction;
      return json({articles:articles.map(item=>({...item,reactionCounts:countsBySlug[item.slug]||{},myReaction:mineBySlug[item.slug]||null}))},200,{"cache-control":"no-store"});
    }catch(error){return json({error:"Не удалось загрузить статьи."},500);}
  }

  if (request.method === "GET" && path === "/api/site-status") {
    return cachedJsonResponse(request, 15, async () => {
      try {
        const row = await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind("maintenance_mode").first();
        let enabled = false;
        try { enabled = !!JSON.parse(row?.value || "false"); } catch {}
        return json({ maintenance: enabled });
      } catch (error) {
        return json({ maintenance: false, error: "status_unavailable" });
      }
    });
  }
  if (request.method === "GET" && path === "/api/events") {
    return cachedJsonResponse(request, 15, async () => {
      try {
        const row = await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind("events").first();
        let events = [];
        try { events = row ? JSON.parse(row.value) : []; } catch { events = []; }
        const now = Date.now();
        events = (Array.isArray(events) ? events : []).filter(event => event && typeof event.title === "string" && Number.isFinite(Date.parse(event.dateTime)) && Date.parse(event.dateTime) > now)
          .sort((a, b) => Date.parse(a.dateTime) - Date.parse(b.dateTime));
        return json({ events });
      } catch (error) { return json({ error: "Не удалось загрузить события.", detail: error.message }, 500); }
    });
  }

  if (request.method === "GET" && path === "/api/experts") {
    return cachedJsonResponse(request, 60, async () => {
      try {
        const row = await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind("experts").first();
        let experts = [];
        try { experts = row ? JSON.parse(row.value) : []; } catch { experts = []; }
        return json({ experts: Array.isArray(experts) ? experts : [] });
      } catch (error) { return json({ error: "Не удалось загрузить экспертов.", detail: error.message }, 500); }
    });
  }

  if (request.method === "GET" && path === "/api/participants") {
    return cachedJsonResponse(request, 60, async () => {
      try {
        const row = await env.DB.prepare("SELECT value, updated_at FROM app_state WHERE key = ?").bind("participants").first();
        let stored = [];
        try { stored = row ? JSON.parse(row.value) : []; } catch { throw new Error("Archive data in D1 is invalid JSON"); }
        const participants = publicArchive(Array.isArray(stored) ? stored : []);
        return json({ participants, updatedAt: row?.updated_at || null });
      } catch (error) {
        return json({ error: "Не удалось прочитать архив.", detail: error.message }, 500);
      }
    });
  }

  if (request.method === "GET" && path === "/api/site-polls") {
    return cachedJsonResponse(request, 15, async () => {
      try {
        const now = Date.now();
        const polls = (await getSitePolls(env)).filter(p => p && p.active !== false && (!p.endAt || Date.parse(p.endAt) > now));
        return json({ polls });
      } catch (error) { return json({ error: "Не удалось загрузить опросы.", detail: error.message }, 500); }
    });
  }
  if (request.method === "POST" && path === "/api/site-polls/vote") {let body;try{body=await request.json()}catch{return json({error:"Некорректный JSON."},400)}const pollId=String(body?.pollId||""),voterId=String(body?.voterId||""),optionIds=Array.isArray(body?.optionIds)?[...new Set(body.optionIds.map(x=>String(x)))]:[String(body?.optionId||"")];if(!/^[a-zA-Z0-9_-]{1,100}$/.test(pollId)||!/^[a-zA-Z0-9_-]{16,100}$/.test(voterId)||!optionIds.length||optionIds.length>3||optionIds.some(id=>!/^[a-zA-Z0-9_-]{1,100}$/.test(id)))return json({error:"Проверьте выбранные варианты ответа."},400);try{const poll=(await getSitePolls(env)).find(p=>p.id===pollId);if(!poll||poll.active===false)return json({error:"Опрос больше недоступен."},404);if(poll.endAt&&Date.parse(poll.endAt)<=Date.now())return json({error:"Время голосования завершилось."},410);const limit=Math.max(1,Math.min(3,Number(poll.maxSelections)||1));if(optionIds.length>limit)return json({error:"В этом опросе можно выбрать не более "+limit+" вариантов."},400);if(!Array.isArray(poll.options)||optionIds.some(id=>!poll.options.some(o=>o.id===id)))return json({error:"Такого варианта ответа нет."},400);await ensureSitePollVoteTable(env);await ensureSitePollMultiVoteTable(env);const existing=await env.DB.prepare("SELECT 1 AS voted FROM site_poll_votes WHERE poll_id=? AND voter_id=? UNION ALL SELECT 1 AS voted FROM site_poll_multi_votes WHERE poll_id=? AND voter_id=? LIMIT 1").bind(pollId,voterId,pollId,voterId).first();if(existing)return json({error:"Вы уже голосовали в этом опросе."},409);const now=new Date().toISOString();await env.DB.batch(optionIds.map(id=>env.DB.prepare("INSERT OR IGNORE INTO site_poll_multi_votes (poll_id,voter_id,option_id,created_at) VALUES (?,?,?,?)").bind(pollId,voterId,id,now)));const result=await cachedSitePollResults(request,env,pollId,true);return json({ok:true,...result},200,{"cache-control":"no-store"})}catch(error){return json({error:"Не удалось сохранить голос.",detail:error.message},500)}}
  if (request.method === "GET" && path === "/api/site-polls/results") {const pollId=String(url.searchParams.get("id")||""),voterId=String(url.searchParams.get("voterId")||"");if(!/^[a-zA-Z0-9_-]{1,100}$/.test(pollId)|| (voterId&&!/^[a-zA-Z0-9_-]{16,100}$/.test(voterId)))return json({error:"Некорректный опрос."},400);try{const result=await cachedSitePollResults(request,env,pollId);let optionIds=[];if(voterId){await ensureSitePollVoteTable(env);await ensureSitePollMultiVoteTable(env);const mine=await env.DB.prepare("SELECT option_id FROM site_poll_votes WHERE poll_id=? AND voter_id=? UNION SELECT option_id FROM site_poll_multi_votes WHERE poll_id=? AND voter_id=?").bind(pollId,voterId,pollId,voterId).all();optionIds=[...new Set((mine.results||[]).map(row=>String(row.option_id||"")))];}const alreadyVoted=optionIds.length>0;return json({...result,alreadyVoted,optionIds},200,{"cache-control":"no-store"})}catch(error){return json({error:"Не удалось загрузить результаты.",detail:error.message},500)}}
  if (request.method === "GET" && path === "/api/polls") {
    const ids = [...new Set((url.searchParams.get("ids") || "").split(",").map(x => x.trim()).filter(x => /^[a-zA-Z0-9._-]{1,100}$/.test(x)))].slice(0, 100);
    try {
      // Votes change frequently: never serve poll totals from the edge cache.
      return json({ polls: await readPolls(env, ids) }, 200, { "cache-control": "no-store, max-age=0" });
    } catch (error) {
      return json({ error: "Не удалось загрузить результаты опроса.", detail: error.message }, 500, { "cache-control": "no-store" });
    }
  }

  if (request.method === "POST" && path === "/api/polls/vote") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "Некорректный JSON." }, 400); }
    const performanceId = String(body?.performanceId || "");
    const voterId = String(body?.voterId || "");
    const choice = String(body?.choice || "");
    if (!/^[a-zA-Z0-9._-]{1,100}$/.test(performanceId) || !/^[a-zA-Z0-9._-]{16,100}$/.test(voterId) || !["yes", "no"].includes(choice)) {
      return json({ error: "Проверьте данные голоса." }, 400);
    }
    try {
      await ensureVoteTable(env);
      const inserted = await env.DB.prepare("INSERT OR IGNORE INTO performance_votes (performance_id, voter_id, choice, created_at) VALUES (?, ?, ?, ?)")
        .bind(performanceId, voterId, choice, new Date().toISOString()).run();
      const polls = await readPolls(env, [performanceId]);
      return json({ ok: true, alreadyVoted: !(inserted.meta?.changes > 0), poll: polls[performanceId] }, 200, { "cache-control": "no-store" });
    } catch (error) {
      return json({ error: "Не удалось сохранить голос.", detail: error.message }, 500);
    }
  }

  if (request.method === "POST" && path === "/api/login") {
    const accessJwt = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!accessJwt) return json({ error: "Worker не получил JWT от Cloudflare Access. Проверьте защиту маршрута admin.nukavsevmeste.org/api/*." }, 403);
    if (!(await isAccessAuthorized(request))) return json({ error: "JWT Cloudflare Access получен, но не прошёл проверку подписи или параметров доступа." }, 403);
    if (!env.SESSION_SECRET) return json({ error: "Сервер ещё не настроен: отсутствует SESSION_SECRET." }, 503);
    return json({ token: await issueToken(env.SESSION_SECRET), expiresIn: TOKEN_TTL_SECONDS }, 200, { "cache-control": "no-store" });
  }

  if (path.startsWith("/api/admin/")) {
    if (!(await isAdmin(request, env))) return json({ error: "Требуется авторизация администратора." }, 401);



    if (request.method === "GET" && path === "/api/admin/users") {
      try {
        await ensureUserTables(env);
        const result = await env.DB.prepare("SELECT u.id,u.username,u.created_at,u.last_login_at,t.tag_text,t.tag_color,t.tag_color_end,t.tag_gradient FROM site_users u LEFT JOIN user_profile_tags t ON t.user_id=u.id ORDER BY u.created_at DESC").all();
        const users = (result.results || []).map(row => ({id:row.id,username:row.username,createdAt:row.created_at,lastLoginAt:row.last_login_at,tag:row.tag_text?{text:row.tag_text,color:row.tag_color,colorEnd:row.tag_color_end||row.tag_color,gradient:Number(row.tag_gradient)===1}:null}));
        return json({users},200,{"cache-control":"no-store"});
      } catch(error) { return json({error:"Не удалось загрузить пользователей."},500); }
    }
    if (request.method === "PUT" && path.startsWith("/api/admin/users/") && path.endsWith("/tag")) {
      let userId;
      try { userId = decodeURIComponent(path.slice("/api/admin/users/".length, -"/tag".length)); } catch { return json({error:"Некорректный идентификатор пользователя."},400); }
      if (!userId || userId.length > 80) return json({error:"Некорректный идентификатор пользователя."},400);
      let body; try { body = await request.json(); } catch { return json({error:"Некорректный JSON."},400); }
      const tagText = typeof body?.text === "string" ? body.text.trim() : "";
      const tagColor = typeof body?.color === "string" ? body.color : "";
      const tagColorEnd = typeof body?.colorEnd === "string" ? body.colorEnd : tagColor;
      const tagGradient = body?.gradient === true;
      if (tagText.length > 32 || tagText.split("").some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) return json({error:"Текст тега должен содержать не более 32 символов."},400);
      if (tagText && (!/^#[0-9a-fA-F]{6}$/.test(tagColor) || (tagGradient && !/^#[0-9a-fA-F]{6}$/.test(tagColorEnd)))) return json({error:"Выберите корректные цвета тега."},400);
      try {
        await ensureUserTables(env);
        const user = await env.DB.prepare("SELECT id FROM site_users WHERE id=?").bind(userId).first();
        if (!user) return json({error:"Пользователь не найден."},404);
        if (!tagText) { await env.DB.prepare("DELETE FROM user_profile_tags WHERE user_id=?").bind(userId).run(); return json({ok:true,tag:null}); }
        await env.DB.prepare("INSERT INTO user_profile_tags(user_id,tag_text,tag_color,tag_color_end,tag_gradient,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET tag_text=excluded.tag_text,tag_color=excluded.tag_color,tag_color_end=excluded.tag_color_end,tag_gradient=excluded.tag_gradient,updated_at=excluded.updated_at").bind(userId,tagText,tagColor.toLowerCase(),(tagGradient?tagColorEnd:tagColor).toLowerCase(),tagGradient?1:0,new Date().toISOString()).run();
        return json({ok:true,tag:{text:tagText,color:tagColor.toLowerCase(),colorEnd:(tagGradient?tagColorEnd:tagColor).toLowerCase(),gradient:tagGradient}});
      } catch(error) { return json({error:"Не удалось сохранить тег пользователя."},500); }
    }
    if (request.method === "GET" && path === "/api/admin/articles") {
      try { await ensureArticlesTable(env);const result=await env.DB.prepare("SELECT * FROM articles ORDER BY updated_at DESC").all();const articles=[];for(const row of result.results||[]){const article=parseArticleRow(row);article.poll=await getArticlePoll(env,row.slug);articles.push(article)}return json({articles},200,{ "cache-control":"no-store" }); }
      catch(error){return json({error:"Не удалось загрузить статьи.",detail:error.message},500);}
    }
    if (request.method === "PUT" && path === "/api/admin/articles") {
      let body;try{body=await request.json()}catch{return json({error:"Некорректный JSON."},400)}
      const a=body?.article;if(!a||typeof a!=="object"||Array.isArray(a))return json({error:"Некорректная статья."},400);
      const slug=String(a.slug||"").trim(),title=String(a.title||"").trim(),summary=String(a.summary||""),content=String(a.content||""),coverImage=String(a.coverImage||""),status=String(a.status||"draft"),attachments=a.attachments;const poll=a.poll&&typeof a.poll==="object"?a.poll:null;
      if(!/^[a-z0-9-]{1,180}$/.test(slug))return json({error:"Некорректный уникальный адрес статьи."},400);
      if(!title||title.length>160)return json({error:"Заголовок обязателен и не должен превышать 160 символов."},400);
      if(summary.length>400||!content.trim()||content.length>150000)return json({error:"Проверьте описание и текст статьи."},400);
      if(coverImage&&(!coverImage.startsWith("https://")||coverImage.length>2048))return json({error:"Некорректная обложка статьи."},400);
      if(!["draft","published"].includes(status))return json({error:"Некорректный статус статьи."},400);
      if(!Array.isArray(attachments)||attachments.length>50)return json({error:"Допускается не более 50 вложений."},400);
      const allowedTypes=new Set(["image","file","profile","performance","episode","event","starGuest"]);
      for(const item of attachments){if(!item||!allowedTypes.has(item.type)||typeof item.name!=="string"||!item.name.trim()||item.name.length>300)return json({error:"Проверьте список вложений."},400);if(["image","file"].includes(item.type)&&(!String(item.url||"").startsWith("https://")||String(item.url).length>2048))return json({error:"Некорректная ссылка вложения."},400);if(item.href&&(!String(item.href).startsWith("/")||String(item.href).startsWith("//")))return json({error:"Некорректная ссылка на материал архива."},400)}
      const serialized=JSON.stringify(attachments);if(new TextEncoder().encode(serialized).length>100000)return json({error:"Вложения слишком велики."},413);
      try{
        await ensureArticlesTable(env);
        const existing=await env.DB.prepare("SELECT created_at,published_at FROM articles WHERE slug = ?").bind(slug).first();
        const now=new Date().toISOString(),publishedAt=status==="published"?(existing?.published_at||now):null;
        await env.DB.prepare("INSERT INTO articles (slug,title,summary,content,cover_image,attachments_json,status,created_at,updated_at,published_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(slug) DO UPDATE SET title=excluded.title,summary=excluded.summary,content=excluded.content,cover_image=excluded.cover_image,attachments_json=excluded.attachments_json,status=excluded.status,updated_at=excluded.updated_at,published_at=excluded.published_at")
          .bind(slug,title,summary,content,coverImage,serialized,status,existing?.created_at||now,now,publishedAt).run();
        const row=await env.DB.prepare("SELECT * FROM articles WHERE slug = ?").bind(slug).first();
        if(poll){
          const question=String(poll.question||"").trim(),options=Array.isArray(poll.options)?poll.options:[];
          if(!question||question.length>240||options.length<2||options.length>8||options.some(o=>!o||typeof o.id!=="string"||!/^[a-zA-Z0-9_-]{1,80}$/.test(o.id)||typeof o.label!=="string"||!o.label.trim()||o.label.length>120)||new Set(options.map(o=>o.id)).size!==options.length)return json({error:"Проверьте вопрос и варианты опроса (от 2 до 8)."},400);
          const maxSelections=Number(poll.maxSelections)||1;if(!Number.isInteger(maxSelections)||maxSelections<1||maxSelections>3)return json({error:"Можно разрешить от 1 до 3 вариантов."},400);
          const pollJson=JSON.stringify({question,options,maxSelections});const oldPoll=await env.DB.prepare("SELECT poll_json FROM article_polls WHERE article_slug = ?").bind(slug).first();if(oldPoll&&oldPoll.poll_json!==pollJson)await env.DB.prepare("DELETE FROM article_poll_votes WHERE article_slug = ?").bind(slug).run();await env.DB.prepare("INSERT INTO article_polls (article_slug,poll_json,updated_at) VALUES (?,?,?) ON CONFLICT(article_slug) DO UPDATE SET poll_json=excluded.poll_json,updated_at=excluded.updated_at").bind(slug,pollJson,now).run();
        } else { await env.DB.prepare("DELETE FROM article_poll_votes WHERE article_slug = ?").bind(slug).run();await env.DB.prepare("DELETE FROM article_polls WHERE article_slug = ?").bind(slug).run(); }
        const savedPoll=await getArticlePoll(env,slug);
        return json({ok:true,article:{...parseArticleRow(row),poll:savedPoll}},200,{ "cache-control":"no-store" });
      }catch(error){return json({error:"Не удалось сохранить статью.",detail:error.message},500)}
    }
    if(request.method==="DELETE"&&path.startsWith("/api/admin/articles/")){
      let slug;try{slug=decodeURIComponent(path.slice("/api/admin/articles/".length))}catch{return json({error:"Некорректный адрес статьи."},400)}
      if(!/^[a-z0-9-]{1,180}$/.test(slug))return json({error:"Некорректный адрес статьи."},400);
      try{await ensureArticlesTable(env);await env.DB.prepare("DELETE FROM article_poll_votes WHERE article_slug = ?").bind(slug).run();await env.DB.prepare("DELETE FROM article_polls WHERE article_slug = ?").bind(slug).run();const result=await env.DB.prepare("DELETE FROM articles WHERE slug = ?").bind(slug).run();if(!(result.meta?.changes>0))return json({error:"Статья не найдена."},404);return json({ok:true})}catch(error){return json({error:"Не удалось удалить статью.",detail:error.message},500)}
    }
    if(request.method==="POST"&&path==="/api/admin/article-upload"){
      if(!env.IMAGES)return json({error:"Хранилище R2 ещё не подключено."},503);
      let form;try{form=await request.formData()}catch{return json({error:"Не удалось прочитать файл."},400)}
      const file=form.get("file");if(!file||typeof file.arrayBuffer!=="function")return json({error:"Файл не выбран."},400);
      if(file.size>25*1024*1024)return json({error:"Размер файла не должен превышать 25 МБ."},413);
      const allowed=new Map([["image/jpeg","jpg"],["image/png","png"],["image/webp","webp"],["image/avif","avif"],["image/gif","gif"],["application/pdf","pdf"],["text/plain","txt"],["application/zip","zip"],["application/x-zip-compressed","zip"],["application/vnd.openxmlformats-officedocument.wordprocessingml.document","docx"],["application/msword","doc"],["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet","xlsx"],["application/vnd.ms-excel","xls"],["application/vnd.openxmlformats-officedocument.presentationml.presentation","pptx"],["application/vnd.ms-powerpoint","ppt"]]);
      const extension=allowed.get(file.type);if(!extension)return json({error:"Формат файла не поддерживается. Разрешены изображения, PDF, Office, TXT и ZIP."},415);
      const key="articles/"+crypto.randomUUID()+"."+extension;
      try{await env.IMAGES.put(key,await file.arrayBuffer(),{httpMetadata:{contentType:file.type,cacheControl:"public, max-age=31536000, immutable"}});return json({url:new URL("/files/"+key,env.PUBLIC_API_ORIGIN || url.origin).toString(),key,name:String(file.name||"").slice(0,240),mime:file.type,size:file.size})}
      catch(error){return json({error:"Не удалось загрузить файл в R2.",detail:error.message},500)}
    }

    if (request.method === "GET" && path === "/api/admin/site-status") {
      try { const row=await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind("maintenance_mode").first(); let enabled=false; try{enabled=!!JSON.parse(row?.value||"false")}catch{} return json({maintenance:enabled},200,{"cache-control":"no-store"}); }
      catch(error){return json({error:"Не удалось получить статус сайта."},500);}
    }
    if (request.method === "PUT" && path === "/api/admin/site-status") {
      let body; try{body=await request.json()}catch{return json({error:"Некорректный JSON."},400)}
      if(typeof body?.maintenance!=="boolean")return json({error:"Укажите состояние сайта."},400);
      try{await env.DB.prepare("INSERT INTO app_state (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").bind("maintenance_mode",JSON.stringify(body.maintenance),new Date().toISOString()).run();await invalidatePublicCache(request,"/api/site-status",env);return json({ok:true,maintenance:body.maintenance},200,{"cache-control":"no-store"})}
      catch(error){return json({error:"Не удалось изменить режим сайта.",detail:error.message},500);}
    }
    if (request.method === "GET" && path === "/api/admin/versions") {
      try {
        const row = await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind("site_versions").first();
        let versions = [];
        try { versions = row ? JSON.parse(row.value) : []; } catch { versions = []; }
        if (!row) {
          versions = [{
            id: "release-1-0-0",
            version: "1.0.0",
            date: "2026-11-21T10:00:00+04:00",
            changes: [
              "Добавлен раздел «Версии сайта» в панели администратора.",
              "Создан общий журнал обновлений с сохранением записей в Cloudflare D1."
            ]
          }];
          await env.DB.prepare("INSERT INTO app_state (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
            .bind("site_versions", JSON.stringify(versions), new Date().toISOString()).run();
        }
        return json({ versions: Array.isArray(versions) ? versions : [] }, 200, { "cache-control": "no-store" });
      } catch (error) { return json({ error: "Не удалось загрузить историю версий.", detail: error.message }, 500); }
    }

    if (request.method === "POST" && path === "/api/admin/versions") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Некорректный JSON." }, 400); }
      const version = String(body?.version || "").trim();
      const changes = body?.changes;
      if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:[+-][A-Za-z0-9.-]+)?$/.test(version) || version.length > 32)
        return json({ error: "Укажите версию в формате 1.2.3." }, 400);
      if (!Array.isArray(changes) || changes.length < 1 || changes.length > 30 || changes.some(change => typeof change !== "string" || !change.trim() || change.length > 400))
        return json({ error: "Добавьте от 1 до 30 корректных пунктов изменений (до 400 символов каждый)." }, 400);
      try {
        const row = await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind("site_versions").first();
        let versions = [];
        try { versions = row ? JSON.parse(row.value) : []; } catch { versions = []; }
        if (!Array.isArray(versions)) versions = [];
        if (versions.some(entry => entry.version === version)) return json({ error: "Эта версия уже есть в журнале." }, 409);
        const entry = { id: "release-" + crypto.randomUUID(), version, date: new Date().toISOString(), changes: changes.map(change => change.trim()) };
        versions.unshift(entry);
        if (versions.length > 200) versions = versions.slice(0, 200);
        const serialized = JSON.stringify(versions);
        if (new TextEncoder().encode(serialized).length > 100_000) return json({ error: "История версий слишком большая." }, 413);
        await env.DB.prepare("INSERT INTO app_state (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
          .bind("site_versions", serialized, new Date().toISOString()).run();
        return json({ ok: true, versions }, 201, { "cache-control": "no-store" });
      } catch (error) { return json({ error: "Не удалось сохранить версию.", detail: error.message }, 500); }
    }

    if (request.method === "GET" && path === "/api/admin/analytics") {
      try {
        await ensureCommunityTables(env);
        const [summary, countries, pages, recent] = await Promise.all([
          env.DB.prepare("SELECT COUNT(*) AS views, COUNT(DISTINCT visitor_id) AS visitors FROM site_visits").first(),
          env.DB.prepare("SELECT country, COUNT(*) AS views, COUNT(DISTINCT visitor_id) AS visitors FROM site_visits GROUP BY country ORDER BY views DESC LIMIT 30").all(),
          env.DB.prepare("SELECT page, COUNT(*) AS views FROM site_visits GROUP BY page ORDER BY views DESC LIMIT 10").all(),
          env.DB.prepare("SELECT COUNT(*) AS views FROM site_visits WHERE created_at >= ?").bind(new Date(Date.now()-30*86400000).toISOString()).first()
        ]);
        return json({ summary, countries: countries.results || [], pages: pages.results || [], last30Days: Number(recent?.views || 0) }, 200, { "cache-control": "no-store" });
      } catch (error) { return json({ error: "Не удалось загрузить аналитику.", detail: error.message }, 500); }
    }

    if (request.method === "DELETE" && path.startsWith("/api/admin/feedback/")) {
      const idText = path.slice("/api/admin/feedback/".length);
      if (!/^\d{1,12}$/.test(idText) || Number(idText) < 1) return json({ error: "Некорректный ID отзыва." }, 400);
      try {
        await ensureCommunityTables(env);
        const result = await env.DB.prepare("DELETE FROM site_feedback WHERE id = ?").bind(Number(idText)).run();
        if (!(result.meta?.changes > 0)) return json({ error: "Отзыв уже удалён или не найден." }, 404);
        return json({ ok: true, deletedId: Number(idText) }, 200, { "cache-control": "no-store" });
      } catch (error) { return json({ error: "Не удалось удалить отзыв.", detail: error.message }, 500); }
    }

    if (request.method === "GET" && path === "/api/admin/feedback") {
      try {
        await ensureCommunityTables(env);
        const result = await env.DB.prepare("SELECT id, name, message, created_at FROM site_feedback ORDER BY id DESC LIMIT 300").all();
        return json({ feedback: result.results || [] }, 200, { "cache-control": "no-store" });
      } catch (error) { return json({ error: "Не удалось загрузить отзывы.", detail: error.message }, 500); }
    }

    if (request.method === "GET" && path === "/api/admin/site-polls") {try{return json({polls:await getSitePolls(env)},200,{"cache-control":"no-store"})}catch(error){return json({error:"Не удалось загрузить опросы.",detail:error.message},500)}}
    if (request.method === "PUT" && path === "/api/admin/site-polls") {let body;try{body=await request.json()}catch{return json({error:"Некорректный JSON."},400)}const polls=body?.polls;if(!Array.isArray(polls)||polls.length>100)return json({error:"Допускается не более 100 опросов."},400);const ids=new Set();for(const p of polls){if(!p||typeof p!=="object"||Array.isArray(p))return json({error:"Некорректный опрос."},400);const id=String(p.id||""),title=String(p.title||"").trim();if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id)||ids.has(id))return json({error:"У опросов должны быть уникальные ID."},400);if(!title||title.length>140)return json({error:"Название опроса обязательно (до 140 символов)."},400);if(!Array.isArray(p.options)||p.options.length<2||p.options.some(o=>!o||typeof o.id!=="string"||!/^[a-zA-Z0-9_-]{1,100}$/.test(o.id)||typeof o.label!=="string"||!o.label.trim()||o.label.length>120))return json({error:"Укажите минимум два корректных варианта ответа."},400);if(p.maxSelections!==undefined&&(!Number.isInteger(Number(p.maxSelections))||Number(p.maxSelections)<1||Number(p.maxSelections)>3))return json({error:"Максимум выбранных ответов должен быть от 1 до 3."},400);if(p.endAt!==null&&p.endAt!==undefined&&(!Number.isFinite(Date.parse(p.endAt))))return json({error:"Некорректная дата окончания."},400);if(p.participants!==undefined&&(!Array.isArray(p.participants)||p.participants.length>100||p.participants.some(n=>typeof n!=="string"||n.length>250)))return json({error:"Некорректный список участников выпуска."},400);ids.add(id)}const value=JSON.stringify(polls);if(new TextEncoder().encode(value).length>150000)return json({error:"Список опросов слишком большой."},413);try{await env.DB.prepare("INSERT INTO app_state (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").bind("site_polls",value,new Date().toISOString()).run();await invalidatePublicCache(request,"/api/site-polls",env);return json({ok:true,count:polls.length})}catch(error){return json({error:"Не удалось сохранить опросы.",detail:error.message},500)}}
    if (request.method === "GET" && path === "/api/admin/events") {
      try {
        const row = await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind("events").first();
        let events = [];
        try { events = row ? JSON.parse(row.value) : []; } catch { events = []; }
        return json({ events: Array.isArray(events) ? events : [] }, 200, { "cache-control": "no-store" });
      } catch (error) { return json({ error: "Не удалось загрузить события.", detail: error.message }, 500); }
    }

    if (request.method === "PUT" && path === "/api/admin/events") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Некорректный JSON." }, 400); }
      const events = body?.events;
      if (!Array.isArray(events) || events.length > 100) return json({ error: "Ожидается список событий (максимум 100)." }, 400);
      const ids = new Set();
      for (const event of events) {
        if (!event || typeof event !== "object" || Array.isArray(event)) return json({ error: "Некорректная запись события." }, 400);
        const id = String(event.id || "");
        const title = String(event.title || "").trim();
        const dateTime = String(event.dateTime || "");
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || ids.has(id)) return json({ error: "У каждого события должен быть уникальный корректный ID." }, 400);
        if (!title || title.length > 120) return json({ error: "Название события обязательно и должно быть не длиннее 120 символов." }, 400);
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\+04:00$/.test(dateTime) || !Number.isFinite(Date.parse(dateTime))) return json({ error: "Укажите корректные дату и время по Еревану." }, 400);
        if (event.profiles !== undefined && (!Array.isArray(event.profiles) || event.profiles.length > 60 || event.profiles.some(profile => typeof profile !== "string" || !profile.trim() || profile.length > 250))) return json({ error: "Список профилей события некорректен (максимум 60)." }, 400);
        ids.add(id);
      }
      const serialized = JSON.stringify(events);
      if (new TextEncoder().encode(serialized).length > 100_000) return json({ error: "Список событий слишком большой." }, 413);
      const updatedAt = new Date().toISOString();
      try {
        await env.DB.prepare("INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
          .bind("events", serialized, updatedAt).run();
        await invalidatePublicCache(request, "/api/events", env);
        return json({ ok: true, count: events.length, updatedAt });
      } catch (error) { return json({ error: "Не удалось сохранить события.", detail: error.message }, 500); }
    }

    if (request.method === "GET" && path === "/api/admin/expert-tags") {
      try { const row=await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind("expert_tags").first();let tags=[];try{tags=row?JSON.parse(row.value):[]}catch{}return json({tags:Array.isArray(tags)?tags:[]},200,{"cache-control":"no-store"}); }
      catch(error){return json({error:"Не удалось загрузить теги.",detail:error.message},500);}
    }
    if (request.method === "PUT" && path === "/api/admin/expert-tags") {
      let body;try{body=await request.json()}catch{return json({error:"Некорректный JSON."},400)}
      const tags=body?.tags;if(!Array.isArray(tags)||tags.length>200)return json({error:"Допускается не более 200 тегов."},400);
      const clean=[],seen=new Set();
      for(const value of tags){if(typeof value!=="string")return json({error:"Каждый тег должен быть текстом."},400);const tag=value.trim().replace(/\\s+/g," "),key=tag.toLocaleLowerCase("ru");if(!tag||tag.length>32||seen.has(key))return json({error:"Теги должны быть уникальными и содержать от 1 до 32 символов."},400);seen.add(key);clean.push(tag)}
      try{await env.DB.prepare("INSERT INTO app_state (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").bind("expert_tags",JSON.stringify(clean),new Date().toISOString()).run();return json({ok:true,tags:clean})}
      catch(error){return json({error:"Не удалось сохранить теги.",detail:error.message},500)}
    }

    if (request.method === "GET" && path === "/api/admin/experts") {
      try {
        const row = await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind("experts").first();
        let experts = [];
        try { experts = row ? JSON.parse(row.value) : []; } catch { experts = []; }
        return json({ experts: Array.isArray(experts) ? experts : [] }, 200, { "cache-control": "no-store" });
      } catch (error) { return json({ error: "Не удалось загрузить экспертов.", detail: error.message }, 500); }
    }

    if (request.method === "PUT" && path === "/api/admin/experts") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Некорректный JSON." }, 400); }
      const experts = body?.experts;
      if (!Array.isArray(experts) || experts.length > 300) return json({ error: "Ожидается список экспертов (максимум 300)." }, 400);
      const ids = new Set();
      for (const expert of experts) {
        if (!expert || typeof expert !== "object" || Array.isArray(expert)) return json({ error: "Некорректная запись эксперта." }, 400);
        const id = String(expert.id || ""), name = String(expert.name || "").trim(), photo = String(expert.photo || "");
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || ids.has(id)) return json({ error: "У каждого эксперта должен быть уникальный корректный ID." }, 400);
        if (!name || name.length > 120) return json({ error: "Имя эксперта обязательно и не должно превышать 120 символов." }, 400);
        if (!/^https:\/\//i.test(photo) || photo.length > 2048) return json({ error: "Добавьте фотографию эксперта через загрузку изображения." }, 400);
        if (typeof expert.bio !== "undefined" && (typeof expert.bio !== "string" || expert.bio.length > 3000)) return json({ error: "Комментарий эксперта не должен превышать 3000 символов." }, 400);
        if (typeof expert.leader !== "undefined" && typeof expert.leader !== "boolean") return json({ error: "Некорректная отметка лидера." }, 400);
        if (typeof expert.host !== "undefined" && typeof expert.host !== "boolean") return json({ error: "Некорректная отметка ведущего." }, 400);
        if (typeof expert.tags !== "undefined" && (!Array.isArray(expert.tags) || expert.tags.length > 30 || expert.tags.some(tag => typeof tag !== "string" || !tag.trim() || tag.length > 32))) return json({ error: "Некорректный список тегов эксперта." }, 400);
        ids.add(id);
      }
      if (experts.filter(expert => expert.leader === true).length > 1) return json({ error: "Лидером сотни может быть отмечен только один эксперт." }, 400);
      if (experts.filter(expert => expert.host === true).length > 1) return json({ error: "Ведущим шоу может быть отмечен только один эксперт." }, 400);
      const serialized = JSON.stringify(experts);
      if (new TextEncoder().encode(serialized).length > 150_000) return json({ error: "Список экспертов слишком большой." }, 413);
      const updatedAt = new Date().toISOString();
      try {
        await env.DB.prepare("INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
          .bind("experts", serialized, updatedAt).run();
        await invalidatePublicCache(request, "/api/experts", env);
        return json({ ok: true, count: experts.length, updatedAt });
      } catch (error) { return json({ error: "Не удалось сохранить экспертов.", detail: error.message }, 500); }
    }

    if (request.method === "GET" && path === "/api/admin/participants") {
      try { return json({ participants: await readArchive(env) }, 200, { "cache-control": "no-store" }); }
      catch (error) { return json({ error: "Не удалось прочитать архив.", detail: error.message }, 500); }
    }

    if (request.method === "PUT" && path === "/api/admin/participants") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Некорректный JSON." }, 400); }
      const participants = body?.participants;
      const validationError = validateArchive(participants);
      if (validationError) return json({ error: validationError }, 400);
      const serialized = JSON.stringify(participants);
      if (new TextEncoder().encode(serialized).length > MAX_ARCHIVE_BYTES) {
        return json({ error: "Архив слишком большой для одной записи D1. Сначала вынесите фотографии в R2." }, 413);
      }
      const updatedAt = new Date().toISOString();
      try {
        await env.DB.prepare("INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
          .bind("participants", serialized, updatedAt).run();
        await invalidatePublicCache(request, "/api/participants", env);
        let seoGeneration = { queued: false, reason: "not_configured" };
        try { seoGeneration = await triggerSeoGeneration(env, participants.length); }
        catch (error) { console.error("SEO dispatch error:", error.message); seoGeneration = { queued: false, reason: "dispatch_failed" }; }
        return json({ ok: true, count: participants.length, updatedAt, seoGeneration });
      } catch (error) {
        return json({ error: "Не удалось сохранить архив в D1.", detail: error.message }, 500);
      }
    }

    if (request.method === "DELETE" && path.startsWith("/api/admin/images/")) {
      if (!env.IMAGES) return json({ error: "Хранилище R2 ещё не подключено." }, 503);
      let key;
      try { key = decodeURIComponent(path.slice("/api/admin/images/".length)); } catch { return json({ error: "Некорректный ключ изображения." }, 400); }
      if (!key || !key.startsWith("participants/") || key.includes("..") || key.includes("\\")) return json({ error: "Некорректный ключ изображения." }, 400);
      try { await env.IMAGES.delete(key); return json({ ok: true, deletedKey: key }); }
      catch (error) { return json({ error: "Не удалось удалить фотографию из R2.", detail: error.message }, 500); }
    }

    if (request.method === "POST" && path === "/api/admin/upload") {
      if (!env.IMAGES) return json({ error: "Хранилище R2 ещё не подключено." }, 503);
      let form;
      try { form = await request.formData(); } catch { return json({ error: "Не удалось прочитать файл." }, 400); }
      const file = form.get("file");
      if (!file || typeof file.arrayBuffer !== "function") return json({ error: "Файл не выбран." }, 400);
      if (!ALLOWED_IMAGE_TYPES.has(file.type)) return json({ error: "Поддерживаются JPEG, PNG, WebP и AVIF." }, 415);
      if (file.size > MAX_IMAGE_BYTES) return json({ error: "Размер изображения не должен превышать 8 МБ." }, 413);
      const extension = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/avif": "avif" })[file.type];
      const key = "participants/" + crypto.randomUUID() + "." + extension;
      await env.IMAGES.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: file.type, cacheControl: "public, max-age=31536000, immutable" } });
      return json({ url: new URL("/images/" + key, env.PUBLIC_API_ORIGIN || url.origin).toString(), key });
    }
  }

  return json({ error: "Маршрут не найден." }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Requests for admin.nukavsevmeste.org/api/* are handled directly here.
    // This preserves the Cf-Access-Jwt-Assertion injected for the protected admin hostname.
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, env) });


    if (request.method === "GET" && url.pathname.startsWith("/files/")) {
      if (!env.IMAGES) return new Response("File storage is not configured", { status:503 });
      let key;try{key=decodeURIComponent(url.pathname.slice("/files/".length))}catch{return new Response("Not found",{status:404})}
      if(!key||!key.startsWith("articles/")||key.includes("..")||key.includes("\\\\"))return new Response("Not found",{status:404});
      const object=await env.IMAGES.get(key);if(!object)return new Response("Not found",{status:404});
      const headers=new Headers();object.writeHttpMetadata(headers);headers.set("etag",object.httpEtag);headers.set("cache-control","public, max-age=31536000, immutable");
      return new Response(object.body,{headers});
    }

    if (request.method === "GET" && url.pathname.startsWith("/images/")) {
      if (!env.IMAGES) return new Response("Image storage is not configured", { status: 503 });
      const key = decodeURIComponent(url.pathname.slice("/images/".length));
      if (!key || key.includes("..")) return new Response("Not found", { status: 404 });
      const object = await env.IMAGES.get(key);
      if (!object) return new Response("Not found", { status: 404 });
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("etag", object.httpEtag);
      headers.set("cache-control", "public, max-age=31536000, immutable");
      return new Response(object.body, { headers });
    }

    let response;
    if (url.pathname.startsWith("/api/")) response = await handleApi(request, env, url);
    else response = json({ service: "nukavsevmeste-api", status: "ok" });
    return withCors(response, request, env);
  }
};
