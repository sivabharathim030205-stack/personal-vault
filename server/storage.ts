import { del, get, put } from '@vercel/blob';
import fs from 'node:fs';
import { resolveExistingStoragePath, resolveSafeStoragePath } from './crypto.ts';
import { IS_PRODUCTION } from './db.ts';

export class StorageConnectionError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = 'StorageConnectionError';
  }
}

function getBlobToken(): string {
  return process.env.BLOB_READ_WRITE_TOKEN?.trim() || '';
}

export const isBlobConfigured = Boolean(getBlobToken());
export const storageDriver: 'vercel-blob' | 'local' = isBlobConfigured ? 'vercel-blob' : 'local';

function assertStorageConfigured(): void {
  if (IS_PRODUCTION && !getBlobToken()) {
    throw new StorageConnectionError(
      'Vercel Blob storage is not configured. Set BLOB_READ_WRITE_TOKEN in Vercel Environment Variables.'
    );
  }
}

export async function putEncryptedDocument(
  userId: string,
  docId: string,
  encryptedPayload: Buffer
): Promise<string> {
  assertStorageConfigured();
  const token = getBlobToken();

  if (token) {
    const { relativePath } = resolveSafeStoragePath(userId, docId, { ensureLocalDir: false });
    const pathname = `vault/${relativePath}`;
    try {
      const result = await put(pathname, encryptedPayload, {
        access: 'private',
        contentType: 'application/octet-stream',
        addRandomSuffix: false,
        allowOverwrite: true,
        token,
      });
      return result.pathname;
    } catch (err) {
      console.error('Vercel Blob put failed:', err instanceof Error ? err.message : err);
      throw new StorageConnectionError(
        'Unable to write encrypted document to Vercel Blob storage.'
      );
    }
  }

  const { relativePath, absolutePath } = resolveSafeStoragePath(userId, docId, {
    ensureLocalDir: true,
  });
  fs.writeFileSync(absolutePath, encryptedPayload, { mode: 0o600 });
  return relativePath;
}

export async function getEncryptedDocument(storagePath: string): Promise<Buffer | null> {
  assertStorageConfigured();
  const token = getBlobToken();

  if (token) {
    try {
      const blobResult = await get(storagePath, {
        access: 'private',
        useCache: false,
        token,
      });
      if (!blobResult || blobResult.statusCode !== 200 || !blobResult.stream) {
        return null;
      }
      const arrayBuffer = await new Response(blobResult.stream).arrayBuffer();
      return Buffer.from(arrayBuffer);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes('not found') || msg.includes('404')) {
        return null;
      }
      console.error('Vercel Blob get failed:', msg);
      throw new StorageConnectionError(
        'Unable to read encrypted document from Vercel Blob storage.'
      );
    }
  }

  const absPath = resolveExistingStoragePath(storagePath);
  if (!fs.existsSync(absPath)) {
    return null;
  }
  return fs.readFileSync(absPath);
}

export async function deleteEncryptedDocument(storagePath: string): Promise<void> {
  assertStorageConfigured();
  const token = getBlobToken();

  if (token) {
    try {
      await del(storagePath, { token });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('not found') && !msg.includes('404')) {
        console.error('Vercel Blob delete failed:', msg);
        throw new StorageConnectionError(
          'Unable to delete encrypted document from Vercel Blob storage.'
        );
      }
    }
    return;
  }

  const absPath = resolveExistingStoragePath(storagePath);
  if (fs.existsSync(absPath)) {
    fs.unlinkSync(absPath);
  }
}
