import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Db, RunResult, SqlParam } from "./driver";
import { normalizeParams } from "./driver";

/**
 * `node:sqlite` driver. Chosen over better-sqlite3 so a clean checkout needs no
 * native compilation: the brief requires the keyless demo to work on a clean
 * run, and a node-gyp build is exactly the kind of thing that breaks that.
 *
 * The underlying API is synchronous; the async surface here exists so the
 * engine can be written once against both drivers.
 */
class SqliteDb implements Db {
  readonly dialect = "sqlite" as const;
  private inTx = false;

  constructor(private readonly raw: DatabaseSync) {}

  async all<T>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    return this.raw.prepare(sql).all(...normalizeParams(params)) as T[];
  }

  async get<T>(sql: string, params: SqlParam[] = []): Promise<T | undefined> {
    const row = this.raw.prepare(sql).get(...normalizeParams(params));
    return (row as T) ?? undefined;
  }

  async run(sql: string, params: SqlParam[] = []): Promise<RunResult> {
    const r = this.raw.prepare(sql).run(...normalizeParams(params));
    return { changes: Number(r.changes) };
  }

  async exec(sql: string): Promise<void> {
    this.raw.exec(sql);
  }

  async tx<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    // Joining an open transaction keeps nested atomic helpers composable.
    if (this.inTx) return fn(this);

    // BEGIN IMMEDIATE takes the write lock up front, so two concurrent closers
    // cannot both read-then-write and produce two snapshots.
    this.raw.exec("BEGIN IMMEDIATE");
    this.inTx = true;
    try {
      const result = await fn(this);
      this.raw.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.raw.exec("ROLLBACK");
      } catch {
        /* a failed rollback must not mask the original error */
      }
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  async close(): Promise<void> {
    this.raw.close();
  }
}

export function createSqliteDb(path: string): Db {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const raw = new DatabaseSync(path);
  // WAL keeps the UI readable while the scheduler writes; busy_timeout absorbs
  // the brief contention between a tick and an inbound POST.
  if (path !== ":memory:") raw.exec("PRAGMA journal_mode = WAL");
  raw.exec("PRAGMA busy_timeout = 5000");
  raw.exec("PRAGMA foreign_keys = ON");
  return new SqliteDb(raw);
}
