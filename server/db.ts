import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as SqliteDatabaseSync, SQLInputValue } from 'node:sqlite';
import { Pool } from 'pg';

export const IS_VERCEL = process.env.VERCEL === '1' || Boolean(process.env.VERCEL_ENV);
export const IS_PRODUCTION = IS_VERCEL || process.env.NODE_ENV === 'production';

export const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
export const SESSION_MAX_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours absolute ceiling

export class DatabaseConnectionError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseConnectionError';
  }
}

export const DATA_DIR = process.env.VAULT_DATA_DIR
  ? path.resolve(process.env.VAULT_DATA_DIR)
  : path.resolve(process.cwd(), 'data');

export const STORAGE_ROOT = process.env.VAULT_STORAGE_DIR
  ? path.resolve(process.env.VAULT_STORAGE_DIR)
  : path.resolve(process.cwd(), 'vault_storage');

const DATABASE_URL = process.env.DATABASE_URL?.trim() || '';
export const isPostgres = Boolean(DATABASE_URL);

let pgPool: Pool | null = null;
let sqliteDb: SqliteDatabaseSync | null = null;
let initPromise: Promise<void> | null = null;

function shouldUsePgSsl(connStr: string): boolean {
  if (process.env.PGSSLMODE === 'disable') return false;
  if (process.env.PGSSLMODE === 'require') return true;
  return !/localhost|127\.0\.0\.1/i.test(connStr);
}

function getOrCreateConnection(): { pg: Pool | null; sqlite: SqliteDatabaseSync | null } {
  if (pgPool || sqliteDb) {
    return { pg: pgPool, sqlite: sqliteDb };
  }

  if (DATABASE_URL) {
    pgPool = new Pool({
      connectionString: DATABASE_URL,
      ssl: shouldUsePgSsl(DATABASE_URL) ? { rejectUnauthorized: false } : undefined,
      max: IS_VERCEL ? 5 : 10,
      connectionTimeoutMillis: 10000,
    });
    return { pg: pgPool, sqlite: null };
  }

  if (IS_PRODUCTION) {
    throw new DatabaseConnectionError(
      'PostgreSQL database is not configured. Set DATABASE_URL in Vercel Environment Variables.'
    );
  }

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
  if (!fs.existsSync(STORAGE_ROOT)) {
    fs.mkdirSync(STORAGE_ROOT, { recursive: true, mode: 0o700 });
  }

  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  sqliteDb = new DatabaseSync(path.join(DATA_DIR, 'vault.db'));
  return { pg: null, sqlite: sqliteDb };
}

function toPgPlaceholders(sql: string): string {
  let idx = 0;
  let inSingleQuote = false;
  let out = '';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && sql[i - 1] !== '\\') {
      inSingleQuote = !inSingleQuote;
      out += ch;
    } else if (ch === '?' && !inSingleQuote) {
      idx += 1;
      out += `$${idx}`;
    } else {
      out += ch;
    }
  }
  return out;
}

async function runSchemaMigration(): Promise<void> {
  const { pg, sqlite } = getOrCreateConnection();

  if (pg) {
    try {
      await pg.query(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          full_name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          storage_quota_bytes BIGINT NOT NULL DEFAULT 524288000,
          theme_preference TEXT NOT NULL DEFAULT 'dark',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires_at TEXT NOT NULL,
          last_activity_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_activity_at TEXT;

        UPDATE sessions SET last_activity_at = created_at WHERE last_activity_at IS NULL;

        CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

        CREATE TABLE IF NOT EXISTS auth_rate_limits (
          client_key TEXT PRIMARY KEY,
          fail_count INTEGER NOT NULL DEFAULT 0,
          reset_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS folders (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          color TEXT NOT NULL DEFAULT 'indigo',
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_folders_user ON folders(user_id);

        CREATE TABLE IF NOT EXISTS documents (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
          category TEXT NOT NULL DEFAULT 'Personal',
          original_name TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          extension TEXT NOT NULL,
          size_bytes BIGINT NOT NULL,
          sha256 TEXT NOT NULL,
          storage_path TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_documents_user_created ON documents(user_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS document_ocr (
          document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          encrypted_payload BYTEA NOT NULL,
          engine TEXT NOT NULL DEFAULT 'tesseract-ocr',
          page_count INTEGER NOT NULL DEFAULT 1,
          detected_type TEXT NOT NULL DEFAULT 'general',
          field_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_document_ocr_user ON document_ocr(user_id);
      `);
      return;
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Unknown database error';
      console.error('PostgreSQL initialization failed:', detail);
      throw new DatabaseConnectionError(
        'Unable to connect to the PostgreSQL database. Check DATABASE_URL and network access.'
      );
    }
  }

  if (sqlite) {
    sqlite.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        storage_quota_bytes INTEGER NOT NULL DEFAULT 524288000,
        theme_preference TEXT NOT NULL DEFAULT 'dark',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

      CREATE TABLE IF NOT EXISTS auth_rate_limits (
        client_key TEXT PRIMARY KEY,
        fail_count INTEGER NOT NULL DEFAULT 0,
        reset_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT 'indigo',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_folders_user ON folders(user_id);

      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
        category TEXT NOT NULL DEFAULT 'Personal',
        original_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        extension TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_documents_user_created ON documents(user_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS document_ocr (
        document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        encrypted_payload BLOB NOT NULL,
        engine TEXT NOT NULL DEFAULT 'tesseract-ocr',
        page_count INTEGER NOT NULL DEFAULT 1,
        detected_type TEXT NOT NULL DEFAULT 'general',
        field_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_document_ocr_user ON document_ocr(user_id);
    `);

    const cols = sqlite.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'last_activity_at')) {
      sqlite.exec("ALTER TABLE sessions ADD COLUMN last_activity_at TEXT NOT NULL DEFAULT ''");
    }
    sqlite.exec("UPDATE sessions SET last_activity_at = created_at WHERE last_activity_at = ''");
  }
}

export async function initDatabase(): Promise<void> {
  if (!initPromise) {
    initPromise = runSchemaMigration().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
}

export async function dbGet<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
  await initDatabase();
  const { pg, sqlite } = getOrCreateConnection();
  if (pg) {
    try {
      const res = await pg.query(toPgPlaceholders(sql), params);
      return (res.rows[0] as T | undefined) ?? undefined;
    } catch (err) {
      console.error('PostgreSQL query error:', err instanceof Error ? err.message : err);
      throw err;
    }
  }
  const stmt = sqlite!.prepare(sql);
  return stmt.get(...(params as SQLInputValue[])) as T | undefined;
}

export async function dbAll<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  await initDatabase();
  const { pg, sqlite } = getOrCreateConnection();
  if (pg) {
    const res = await pg.query(toPgPlaceholders(sql), params);
    return res.rows as T[];
  }
  const stmt = sqlite!.prepare(sql);
  return stmt.all(...(params as SQLInputValue[])) as T[];
}

export async function dbRun(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
  await initDatabase();
  const { pg, sqlite } = getOrCreateConnection();
  if (pg) {
    const res = await pg.query(toPgPlaceholders(sql), params);
    return { changes: res.rowCount ?? 0 };
  }
  const stmt = sqlite!.prepare(sql);
  const info = stmt.run(...(params as SQLInputValue[]));
  return { changes: Number(info.changes ?? 0) };
}

export const DEFAULT_FOLDERS = [
  { name: 'Identity & Legal', color: 'indigo' },
  { name: 'Financial & Tax', color: 'blue' },
  { name: 'Medical Records', color: 'violet' },
  { name: 'Work & Contracts', color: 'slate' },
] as const;
