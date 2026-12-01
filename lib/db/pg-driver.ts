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

export async function createPostgresDb(connectionString: string): Promise<Db> {
  // Imported lazily so the keyless local demo never has to load the driver.
  const { Pool } = await import("pg");
  const pool = new Pool({
    connectionString,
    max: 3,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    // Supabase terminates TLS at the pooler with a certificate that is not in
    // Node's default trust store. The connection is still encrypted.
    ssl: connectionString.includes("localhost") ? undefined : { rejectUnauthorized: false },
  });
  return new PostgresDb(pool);
}
