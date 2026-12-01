/**
 * Storage abstraction.
 *
 * The workflow engine is written once against this interface. Two drivers
 * implement it:
 *
 *   - `node:sqlite` (Node builtin, no native compilation) for the keyless
 *     local demo and for tests.
 *   - `pg` for Supabase/Postgres when the app is deployed to Vercel, where the
 *     filesystem is ephemeral.
 *
 * Portability rules the rest of the codebase must follow:
 *   - Write placeholders as `?`. The Postgres driver rewrites them to $1..$n.
 *   - Store booleans as INTEGER 0/1. node:sqlite rejects JS booleans outright,
 *     and keeping one representation avoids a per-dialect read path.
 *   - Store instants as BIGINT epoch milliseconds, never as a date type.
 *   - Stick to DDL both engines accept (see schema.ts).
 */

export type SqlParam = string | number | boolean | null | undefined;

export type DbRow = Record<string, unknown>;

export interface RunResult {
  /** Rows actually affected. Used for compare-and-swap claims. */
  changes: number;
}

export interface Db {
  readonly dialect: "sqlite" | "postgres";
  all<T = DbRow>(sql: string, params?: SqlParam[]): Promise<T[]>;
  get<T = DbRow>(sql: string, params?: SqlParam[]): Promise<T | undefined>;
  run(sql: string, params?: SqlParam[]): Promise<RunResult>;
  /** Multi-statement DDL. No parameters. */
  exec(sql: string): Promise<void>;
  /**
   * Runs `fn` inside a transaction, rolling back if it throws.
   *
   * Nested calls join the enclosing transaction rather than opening a second
   * one, so a helper that wants atomicity can be called from inside a larger
   * atomic boundary without deadlocking.
   */
  tx<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Normalises JS values into what both drivers accept. */
export function normalizeParams(params: SqlParam[] = []): (string | number | null)[] {
  return params.map((p) => {
    if (p === undefined || p === null) return null;
    if (typeof p === "boolean") return p ? 1 : 0;
    return p;
  });
}

/** Rewrites `?` placeholders to Postgres `$1..$n`, ignoring those inside quotes. */
export function toPgPlaceholders(sql: string): string {
  let out = "";
  let n = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    if (ch === "?" && !inSingle && !inDouble) {
      n += 1;
      out += `$${n}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/** 0/1 integer column -> boolean. Tolerates Postgres returning a real boolean. */
export function toBool(v: unknown): boolean {
  return v === 1 || v === true || v === "1" || v === "t";
}

/** BIGINT comes back as a string from `pg` and as a number/bigint from sqlite. */
export function toNum(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "number") return v;
  return Number(v);
}

/** Same as toNum but preserves null, for nullable instants. */
export function toNumOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  return toNum(v);
}
