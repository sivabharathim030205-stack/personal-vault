import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { Pool } from 'pg';

export const DATA_DIR = process.env.VAULT_DATA_DIR
  ? path.resolve(process.env.VAULT_DATA_DIR)
  : path.resolve(process.cwd(), 'data');

export const STORAGE_ROOT = process.env.VAULT_STORAGE_DIR
  ? path.resolve(process.env.VAULT_STORAGE_DIR)
  : path.resolve(process.cwd(), 'vault_storage');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

if (!fs.existsSync(STORAGE_ROOT)) {
  fs.mkdirSync(STORAGE_ROOT, { recursive: true, mode: 0o700 });
}

const DATABASE_URL = process.env.DATABASE_URL?.trim() || '';
export const isPostgres = Boolean(DATABASE_URL);

let pgPool: Pool | null = null;
let sqliteDb: DatabaseSync | null = null;

function shouldUsePgSsl(connStr: string): boolean {
  if (process.env.PGSSLMODE === 'disable') return false;
  if (process.env.PGSSLMODE === 'require') return true;
  return !/localhost|127\.0\.0\.1/i.test(connStr);
}

if (isPostgres) {
  pgPool = new Pool({
    connectionString: DATABASE_URL,
    ssl: shouldUsePgSsl(DATABASE_URL) ? { rejectUnauthorized: false } : undefined,
    max: 10,
  });
} else {
  const dbPath = path.join(DATA_DIR, 'vault.db');
  sqliteDb = new DatabaseSync(dbPath);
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

export async function initDatabase(): Promise<void> {
  if (pgPool) {
    await pgPool.query(`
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
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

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
  }

  if (sqliteDb) {
    sqliteDb.exec(`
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
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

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
  }
}

export async function dbGet<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
  if (pgPool) {
    const res = await pgPool.query(toPgPlaceholders(sql), params);
    return (res.rows[0] as T | undefined) ?? undefined;
  }
  const stmt = sqliteDb!.prepare(sql);
  return stmt.get(...(params as SQLInputValue[])) as T | undefined;
}

export async function dbAll<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  if (pgPool) {
    const res = await pgPool.query(toPgPlaceholders(sql), params);
    return res.rows as T[];
  }
  const stmt = sqliteDb!.prepare(sql);
  return stmt.all(...(params as SQLInputValue[])) as T[];
}

export async function dbRun(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
  if (pgPool) {
    const res = await pgPool.query(toPgPlaceholders(sql), params);
    return { changes: res.rowCount ?? 0 };
  }
  const stmt = sqliteDb!.prepare(sql);
  const info = stmt.run(...(params as SQLInputValue[]));
  return { changes: Number(info.changes ?? 0) };
}

export const DEFAULT_FOLDERS = [
  { name: 'Identity & Legal', color: 'indigo' },
  { name: 'Financial & Tax', color: 'blue' },
  { name: 'Medical Records', color: 'violet' },
  { name: 'Work & Contracts', color: 'slate' },
] as const;
