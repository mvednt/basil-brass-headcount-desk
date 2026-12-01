/**
 * Drops the local demo database so a demo starts from nothing.
 *
 * Refuses to touch a Postgres target: that is the deployed store, and
 * wiping it from a local script is never what someone means by "reset".
 *
 *   npm run reset
 */
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";

const url = process.env.BB_DATABASE_URL ?? process.env.POSTGRES_URL ?? process.env.DATABASE_URL ?? "";
if (url.startsWith("postgres")) {
  console.error(
    "Refusing to reset: a Postgres connection string is configured. This script only clears the local SQLite file.",
  );
  process.exit(1);
}

const path = resolve(process.env.BB_DB_PATH ?? "./data/headcount.db");
for (const suffix of ["", "-wal", "-shm"]) {
  rmSync(path + suffix, { force: true });
}
console.log(`Cleared ${path} (and its WAL files) in ${dirname(path)}.`);
