import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import dotenv from 'dotenv';
import { Pool } from 'pg';
import { putEncryptedDocument, isS3Configured } from '../server/storage.ts';

dotenv.config();

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required to migrate into PostgreSQL.');
  }

  const sqlitePath = path.resolve(process.cwd(), 'data', 'vault.db');
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`No SQLite database found at ${sqlitePath}`);
  }

  const sqlite = new DatabaseSync(sqlitePath);
  const pg = new Pool({
    connectionString: databaseUrl,
    ssl: !/localhost|127\.0\.0\.1/i.test(databaseUrl) ? { rejectUnauthorized: false } : undefined,
  });

  try {
    // Ensure schema exists in PostgreSQL
    const { initDatabase } = await import('../server/db.ts');
    await initDatabase();

    const users = sqlite.prepare('SELECT * FROM users').all() as Array<Record<string, unknown>>;
    for (const u of users) {
      await pg.query(
        `INSERT INTO users (id, email, full_name, password_hash, storage_quota_bytes, theme_preference, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO NOTHING`,
        [
          u.id,
          u.email,
          u.full_name,
          u.password_hash,
          Number(u.storage_quota_bytes),
          u.theme_preference,
          u.created_at,
          u.updated_at,
        ]
      );
    }

    const folders = sqlite.prepare('SELECT * FROM folders').all() as Array<Record<string, unknown>>;
    for (const f of folders) {
      await pg.query(
        `INSERT INTO folders (id, user_id, name, color, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO NOTHING`,
        [f.id, f.user_id, f.name, f.color, f.created_at]
      );
    }

    const documents = sqlite.prepare('SELECT * FROM documents').all() as Array<Record<string, unknown>>;
    const storageRoot = path.resolve(process.cwd(), 'vault_storage');
    let uploadedS3Count = 0;

    for (const d of documents) {
      if (isS3Configured) {
        const localFile = path.resolve(storageRoot, String(d.storage_path));
        if (localFile.startsWith(storageRoot + path.sep) && fs.existsSync(localFile)) {
          const encryptedBytes = fs.readFileSync(localFile);
          await putEncryptedDocument(String(d.user_id), String(d.id), encryptedBytes);
          uploadedS3Count++;
        }
      }

      await pg.query(
        `INSERT INTO documents (id, user_id, folder_id, category, original_name, mime_type, extension, size_bytes, sha256, storage_path, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (id) DO NOTHING`,
        [
          d.id,
          d.user_id,
          d.folder_id,
          d.category,
          d.original_name,
          d.mime_type,
          d.extension,
          Number(d.size_bytes),
          d.sha256,
          d.storage_path,
          d.created_at,
          d.updated_at,
        ]
      );
    }

    const ocrs = sqlite.prepare('SELECT * FROM document_ocr').all() as Array<Record<string, unknown>>;
    for (const o of ocrs) {
      await pg.query(
        `INSERT INTO document_ocr (document_id, user_id, encrypted_payload, engine, page_count, detected_type, field_count, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (document_id) DO NOTHING`,
        [
          o.document_id,
          o.user_id,
          Buffer.from(o.encrypted_payload as Uint8Array),
          o.engine,
          Number(o.page_count),
          o.detected_type,
          Number(o.field_count),
          o.created_at,
          o.updated_at,
        ]
      );
    }

    console.log(
      `Migration complete: ${users.length} users, ${folders.length} folders, ${documents.length} documents (${uploadedS3Count} encrypted objects synced to S3), ${ocrs.length} OCR records.`
    );
  } finally {
    await pg.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
