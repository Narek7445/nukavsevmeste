export function getDB(env) {
  if (!env?.DB) throw new Error("D1 database binding is missing");
  return env.DB;
}

export async function all(db, sql, ...params) {
  const result = await db.prepare(sql).bind(...params).all();
  return result.results || [];
}

export async function first(db, sql, ...params) {
  return db.prepare(sql).bind(...params).first();
}

export async function run(db, sql, ...params) {
  return db.prepare(sql).bind(...params).run();
}

export async function batch(db, statements) {
  if (!Array.isArray(statements) || !statements.length) return [];
  return db.batch(statements);
}

export function parseJson(value, fallback = null) {
  if (value == null || value === "") return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}
