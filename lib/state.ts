import type { Db } from "./db/driver";

/** Upsert syntax accepted by both SQLite (>=3.24) and Postgres (>=9.5). */
export async function setState(db: Db, key: string, value: string, atMs: number): Promise<void> {
  await db.run(
    `INSERT INTO app_state (key, value, updated_at_ms) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
    [key, value, atMs],
  );
}

export async function getState(db: Db, key: string): Promise<string | undefined> {
  const row = await db.get<{ value: string }>("SELECT value FROM app_state WHERE key = ?", [key]);
  return row?.value;
}

/**
 * Reads several keys in one round trip.
 *
 * The virtual clock is four keys, and `now()` is called on every tick, every
 * dispatch and every inbound message — including inside loops. Fetching them
 * one at a time is invisible against local SQLite and four network hops each
 * against a remote Postgres.
 */
export async function getStates(db: Db, keys: string[]): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const placeholders = keys.map(() => "?").join(", ");
  const rows = await db.all<{ key: string; value: string }>(
    `SELECT key, value FROM app_state WHERE key IN (${placeholders})`,
    keys,
  );
  return new Map(rows.map((r) => [String(r.key), String(r.value)]));
}

/** Writes several keys in one statement. Same reasoning as getStates. */
export async function setStates(
  db: Db,
  entries: { key: string; value: string }[],
  atMs: number,
): Promise<void> {
  if (entries.length === 0) return;
  const values = entries.map(() => "(?, ?, ?)").join(", ");
  const params = entries.flatMap((e) => [e.key, e.value, atMs]);
  await db.run(
    `INSERT INTO app_state (key, value, updated_at_ms) VALUES ${values}
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
    params,
  );
}
