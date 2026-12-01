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
