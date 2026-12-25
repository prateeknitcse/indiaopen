// One small query interface over two engines that speak the same SQL:
//  - node-postgres for a real Postgres (DATABASE_URL), used in production
//  - PGlite (Postgres compiled to WASM) for zero-setup local dev and tests
import { mkdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import type { Config } from '../config.js';
import { log } from '../log.js';
import { MIGRATIONS } from './schema.js';

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface Db extends Queryable {
  kind: 'postgres' | 'pglite';
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const MIGRATION_LOCK = 727274;

function sslOptions(config: Config, url: URL): pg.PoolConfig['ssl'] {
  const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname) || !url.hostname.includes('.');
  const wanted = config.DATABASE_SSL === 'true' || (config.DATABASE_SSL === 'auto' && !local);
  if (!wanted) return false;
  if (config.DATABASE_CA_CERT) return { ca: config.DATABASE_CA_CERT.replace(/\\n/g, '\n'), rejectUnauthorized: true };
  // Managed poolers (Supabase, Neon) present certificates that need their CA bundle to verify.
  // Without DATABASE_CA_CERT we still encrypt the connection but skip chain verification.
  return { rejectUnauthorized: false };
}

async function openPostgres(config: Config): Promise<Db> {
  const url = new URL(config.DATABASE_URL!);
  for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey']) url.searchParams.delete(key);
  const pool = new pg.Pool({
    connectionString: url.toString(),
    ssl: sslOptions(config, url),
    max: 8,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
  });
  pool.on('error', (err) => log.error('postgres pool error', { error: err.message }));
  const db: Db = {
    kind: 'postgres',
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await pool.query(sql, params as unknown[]);
      return { rows: res.rows as T[], rowCount: res.rowCount ?? 0 };
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({
          async query<R>(sql: string, params: unknown[] = []) {
            const res = await client.query(sql, params as unknown[]);
            return { rows: res.rows as R[], rowCount: res.rowCount ?? 0 };
          },
        });
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };

  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await migrate(async (sql) => {
      await client.query(sql);
    }, db);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => undefined);
    client.release();
  }
  return db;
}

async function openPglite(config: Config): Promise<Db> {
  const memory = config.DATA_DIR === 'memory';
  if (!memory) mkdirSync(config.DATA_DIR, { recursive: true });
  const lite = memory ? new PGlite() : new PGlite(config.DATA_DIR);
  await lite.waitReady;
  const wrap = (q: Pick<PGlite, 'query'>): Queryable => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await q.query<T>(sql, params as unknown[]);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });
  const db: Db = {
    kind: 'pglite',
    ...wrap(lite),
    tx: (fn) => lite.transaction((t) => fn(wrap(t))),
    close: () => lite.close(),
  };
  await migrate(async (sql) => {
    await lite.exec(sql);
  }, db);
  return db;
}

async function migrate(execMulti: (sql: string) => Promise<void>, db: Queryable): Promise<void> {
  await execMulti('CREATE TABLE IF NOT EXISTS schema_migrations (version INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const { rows } = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
  const applied = new Set(rows.map((r) => Number(r.version)));
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    await execMulti(`BEGIN;\n${m.sql}\nINSERT INTO schema_migrations (version) VALUES (${m.version});\nCOMMIT;`);
    log.info('applied migration', { version: m.version, name: m.name });
  }
}

export async function openDb(config: Config): Promise<Db> {
  const db = config.DATABASE_URL ? await openPostgres(config) : await openPglite(config);
  log.info('database ready', { kind: db.kind, location: db.kind === 'pglite' ? config.DATA_DIR : new URL(config.DATABASE_URL!).hostname });
  return db;
}
