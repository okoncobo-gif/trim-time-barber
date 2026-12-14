// Database access for TrimTime (TT-001).
//
// Production uses PostgreSQL (Google Cloud SQL), chosen by DATABASE_URL.
// Without DATABASE_URL the app falls back to a local SQLite file, which is
// fine for development and tests but is wiped on every Cloud Run deploy.
//
// Both engines sit behind the same small async interface. SQL is written once
// with `?` placeholders in the subset both engines understand (ON CONFLICT,
// RETURNING, partial indexes); only the CREATE TABLE statements differ.

import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import pg from "pg";

export interface Db {
  readonly dialect: "sqlite" | "postgres";
  get(sql: string, ...params: unknown[]): Promise<any>;
  all(sql: string, ...params: unknown[]): Promise<any[]>;
  run(sql: string, ...params: unknown[]): Promise<{ changes: number }>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
  /** Short-lived cache of the settings table, owned by booking.ts. */
  settingsCache?: { at: number; values: Record<string, string> };
}

/** Thrown when an insert or update breaks a UNIQUE rule (e.g. a slot already taken). */
export class UniqueViolation extends Error {}

// ---------------------------------------------------------------- SQLite

export function openSqlite(file = ":memory:"): Db {
  // Loaded only when used, so production (PostgreSQL) doesn't print SQLite's experimental warning.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };
  const db = new DatabaseSync(file);
  const wrap = <T>(fn: () => T): Promise<T> => {
    try {
      return Promise.resolve(fn());
    } catch (err: any) {
      if (/UNIQUE constraint failed/.test(String(err?.message))) return Promise.reject(new UniqueViolation(err.message));
      return Promise.reject(err);
    }
  };
  const args = (params: unknown[]) => params.map(p => (p === undefined ? null : typeof p === "boolean" ? Number(p) : p)) as any[];
  return {
    dialect: "sqlite",
    get: (sql, ...params) => wrap(() => db.prepare(sql).get(...args(params)) ?? undefined),
    all: (sql, ...params) => wrap(() => db.prepare(sql).all(...args(params))),
    run: (sql, ...params) => wrap(() => ({ changes: Number(db.prepare(sql).run(...args(params)).changes) })),
    exec: sql => wrap(() => { db.exec(sql); }),
    close: () => wrap(() => db.close()),
  };
}

// ---------------------------------------------------------------- PostgreSQL

// `?` → `$1, $2, …` (the app's SQL never contains a literal question mark).
const toPg = (sql: string) => {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
};

export function openPostgres(connectionString: string): Db {
  // COUNT(*) and other bigints come back as strings by default; the app's
  // numbers are all small, so read them as JS numbers.
  pg.types.setTypeParser(20, v => Number(v));
  const pool = new pg.Pool({ connectionString, max: Number(process.env.DB_POOL_SIZE || 5) });
  pool.on("error", err => console.error("Database connection error", err));
  const query = async (sql: string, params: unknown[]) => {
    try {
      return await pool.query(toPg(sql), params.map(p => (p === undefined ? null : p)));
    } catch (err: any) {
      if (err?.code === "23505") throw new UniqueViolation(err.message);
      throw err;
    }
  };
  return {
    dialect: "postgres",
    get: async (sql, ...params) => (await query(sql, params)).rows[0],
    all: async (sql, ...params) => (await query(sql, params)).rows,
    run: async (sql, ...params) => ({ changes: (await query(sql, params)).rowCount ?? 0 }),
    exec: async sql => { await pool.query(sql); },
    close: () => pool.end(),
  };
}

/** Opens the database the environment asks for. */
export function openFromEnv(): Db {
  const url = process.env.DATABASE_URL;
  if (url) {
    console.log("Database: PostgreSQL");
    return openPostgres(url);
  }
  console.warn(
    "Database: DATABASE_URL is not set, using a local SQLite file. " +
    "Bookings are lost on every deploy until DATABASE_URL points at Cloud SQL (see docs/LAUNCH-SETUP.md)."
  );
  return openSqlite(process.env.SQLITE_FILE || "appointments.db");
}
