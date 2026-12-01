import type { Pool, PoolClient } from "pg";
import type { Db, RunResult, SqlParam } from "./driver";
import { normalizeParams, toPgPlaceholders } from "./driver";

/**
 * Postgres driver, used for Supabase when deployed to Vercel.
 *
 * Two things matter for the Supabase + serverless combination:
 *  - Use the pooled (pgBouncer, port 6543) connection string. `pg` only issues
 *    named prepared statements when you name them, and nothing here does, so
 *    transaction-mode pooling is safe.
 *  - Keep the pool small. Each serverless instance gets its own pool and the
 *    pooler has a finite client budget.
 */
class PostgresDb implements Db {
  readonly dialect = "postgres" as const;

  constructor(
    private readonly pool: Pool,
    /** Set when this instance is pinned to a client inside a transaction. */
    private readonly client: PoolClient | null = null,
  ) {}

  private get executor(): Pool | PoolClient {
    return this.client ?? this.pool;
  }

  async all<T>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const res = await this.executor.query(toPgPlaceholders(sql), normalizeParams(params));
    return res.rows as T[];
  }

  async get<T>(sql: string, params: SqlParam[] = []): Promise<T | undefined> {
    const res = await this.executor.query(toPgPlaceholders(sql), normalizeParams(params));
    return (res.rows[0] as T) ?? undefined;
  }

  async run(sql: string, params: SqlParam[] = []): Promise<RunResult> {
    const res = await this.executor.query(toPgPlaceholders(sql), normalizeParams(params));
    return { changes: res.rowCount ?? 0 };
  }

  async exec(sql: string): Promise<void> {
    await this.executor.query(sql);
  }

  async tx<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    if (this.client) return fn(this);

    const client = await this.pool.connect();
    const scoped = new PostgresDb(this.pool, client);
    try {
      await client.query("BEGIN");
      const result = await fn(scoped);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* a failed rollback must not mask the original error */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    if (this.client) return;
    await this.pool.end();
  }
}

export async function createPostgresDb(
  connectionString: string,
  schema = "headcount",
): Promise<Db> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new Error(`Invalid BB_PG_SCHEMA "${schema}".`);
  }

  // Imported lazily so the keyless local demo never has to load the driver.
  const { Pool } = await import("pg");
  const pool = new Pool({
    connectionString,
    max: 3,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    options: `-c search_path=${schema},public`,
    // Supabase terminates TLS at the pooler with a certificate that is not in
    // Node's default trust store. The connection is still encrypted.
    ssl: connectionString.includes("localhost") ? undefined : { rejectUnauthorized: false },
  });

  // Everything lives in its own schema, so this app can share a Postgres
  // instance with unrelated projects without its generically named tables
  // (events, guests, jobs, outbox) colliding with anything in `public`.
  //
  // Sent as a startup parameter rather than a `SET` in a pool 'connect'
  // handler: that handler fires a query on a client the pool has already
  // handed out, which node-postgres deprecates and will remove in pg@9.
  const db = new PostgresDb(pool);

  // Verify rather than assume. A pooler that silently dropped the startup
  // option would leave every table landing in `public`, which is exactly the
  // collision this schema exists to prevent — so fail loudly instead.
  const row = await db.get<{ search_path: string }>("SHOW search_path");
  const active = String(row?.search_path ?? "");
  if (!active.split(",").some((p) => p.trim().replace(/"/g, "") === schema)) {
    await pool.end();
    throw new Error(
      `Postgres ignored the search_path startup option: expected "${schema}", got "${active}". ` +
        `Refusing to continue, because the tables would be created in the wrong schema.`,
    );
  }

  return db;
}
