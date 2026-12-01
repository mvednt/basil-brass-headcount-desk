import type { Db } from "./driver";
import { EXPECTED_TABLES, SCHEMA_SQL } from "./schema";
import { createSqliteDb } from "./sqlite-driver";
import { createPostgresDb } from "./pg-driver";

export type { Db } from "./driver";
export { toBool, toNum, toNumOrNull } from "./driver";

/**
 * Chooses the driver from the environment.
 *
 * A Postgres URL (Supabase on Vercel) wins when present; otherwise the local
 * SQLite file. Nothing else in the codebase branches on the engine.
 */
function resolveTarget(): { kind: "postgres"; url: string } | { kind: "sqlite"; path: string } {
  const url =
    process.env.BB_DATABASE_URL ??
    process.env.POSTGRES_URL ??
    process.env.DATABASE_URL ??
    "";
  if (url.startsWith("postgres://") || url.startsWith("postgresql://")) {
    return { kind: "postgres", url };
  }
  if (process.env.BB_DB_PATH) {
    return { kind: "sqlite", path: process.env.BB_DB_PATH };
  }
  // On a serverless host the project directory is read-only, so falling back
  // to ./data would crash on the first write. /tmp is writable but ephemeral:
  // the app runs, and `isEphemeralStore()` makes the UI say so plainly rather
  // than letting a reviewer think the data is persisted.
  if (process.env.VERCEL) {
    return { kind: "sqlite", path: "/tmp/headcount.db" };
  }
  return { kind: "sqlite", path: "./data/headcount.db" };
}

/** True when running on a serverless host with no durable database configured. */
export function isEphemeralStore(): boolean {
  const url =
    process.env.BB_DATABASE_URL ?? process.env.POSTGRES_URL ?? process.env.DATABASE_URL ?? "";
  return Boolean(process.env.VERCEL) && !url.startsWith("postgres");
}

type DbGlobal = { __bbDb?: Promise<Db> };

/**
 * Process-wide singleton.
 *
 * Stored on globalThis because Next.js re-evaluates server modules on hot
 * reload, and a fresh pool (or a second SQLite handle) per reload would leak
 * connections and defeat the busy_timeout.
 */
export function getDb(): Promise<Db> {
  const g = globalThis as DbGlobal;
  if (!g.__bbDb) {
    g.__bbDb = (async () => {
      const target = resolveTarget();
      const db =
        target.kind === "postgres"
          ? await createPostgresDb(target.url, pgSchema())
          : createSqliteDb(target.path);
      await migrate(db);
      return db;
    })();
  }
  return g.__bbDb;
}

/**
 * Idempotent. Every statement in SCHEMA_SQL is IF NOT EXISTS, so this is safe
 * to run on every cold start — which is how the Vercel deployment migrates.
 *
 * Both drivers accept the whole multi-statement script in one call.
 */
export async function migrate(db: Db): Promise<void> {
  if (db.dialect === "postgres") {
    const schema = pgSchema();

    // Only attempt CREATE SCHEMA when it is genuinely absent. Issuing it
    // unconditionally would demand database-level CREATE even as a no-op,
    // which a least-privilege role scoped to one schema does not have.
    const hasSchema = await db.get(
      `SELECT 1 AS ok FROM information_schema.schemata WHERE schema_name = ?`,
      [schema],
    );
    if (!hasSchema) await db.exec(`CREATE SCHEMA IF NOT EXISTS ${schema}`);

    // Skip the DDL entirely once the schema is complete.
    //
    // `CREATE INDEX IF NOT EXISTS` checks table OWNERSHIP before it decides the
    // statement is a no-op, so re-running the script against a pre-provisioned
    // schema fails with 42501 for any role that does not own the tables. A
    // deployment role deliberately scoped to reading and writing its own data
    // should not need to own DDL, so the right answer is not to run it.
    const present = await db.all<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = ?`,
      [schema],
    );
    const have = new Set(present.map((r) => r.table_name));
    const missing = EXPECTED_TABLES.filter((t) => !have.has(t));
    if (missing.length === 0) return;
  }

  // The search_path is already set, so unqualified CREATE TABLE lands in the
  // right schema.
  await db.exec(SCHEMA_SQL);
}

export function pgSchema(): string {
  return process.env.BB_PG_SCHEMA ?? "headcount";
}

/** Used by tests: a fully migrated, isolated in-memory database. */
export async function createTestDb(): Promise<Db> {
  const db = createSqliteDb(":memory:");
  await migrate(db);
  return db;
}
