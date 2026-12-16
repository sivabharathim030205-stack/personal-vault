import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import fs from 'node:fs';
import { resolveExistingStoragePath, resolveSafeStoragePath } from './crypto.ts';

const S3_BUCKET = process.env.S3_BUCKET?.trim() || '';
const S3_ACCESS_KEY_ID = process.env.S3_ACCESS_KEY_ID?.trim() || '';
const S3_SECRET_ACCESS_KEY = process.env.S3_SECRET_ACCESS_KEY?.trim() || '';
const S3_REGION = process.env.S3_REGION?.trim() || 'auto';
const S3_ENDPOINT = process.env.S3_ENDPOINT?.trim() || undefined;
const S3_KEY_PREFIX = (process.env.S3_KEY_PREFIX?.trim() || 'vault').replace(/^\/+|\/+$/g, '');

export const isS3Configured = Boolean(S3_BUCKET && S3_ACCESS_KEY_ID && S3_SECRET_ACCESS_KEY);
export const storageDriver: 's3' | 'local' = isS3Configured ? 's3' : 'local';

const s3Client = isS3Configured
  ? new S3Client({
      region: S3_REGION,
      ...(S3_ENDPOINT ? { endpoint: S3_ENDPOINT } : {}),
      forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
      credentials: {
        accessKeyId: S3_ACCESS_KEY_ID,
        secretAccessKey: S3_SECRET_ACCESS_KEY,
      },
    })
  : null;

function toObjectKey(relativePath: string): string {
  const clean = relativePath.replace(/^\/+/, '');
  return S3_KEY_PREFIX ? `${S3_KEY_PREFIX}/${clean}` : clean;
}

export async function putEncryptedDocument(
  userId: string,
  docId: string,
  encryptedPayload: Buffer
): Promise<string> {
  if (s3Client) {
    const { relativePath } = resolveSafeStoragePath(userId, docId, { ensureLocalDir: false });
    const key = toObjectKey(relativePath);
    await s3Client.send(
      new PutObjectCommand({
        Bucket: S3_BUCKET,
        Key: key,
        Body: encryptedPayload,
        ContentType: 'application/octet-stream',
      })
    );
    return relativePath;
  }

  const { relativePath, absolutePath } = resolveSafeStoragePath(userId, docId, {
    ensureLocalDir: true,
  });
  fs.writeFileSync(absolutePath, encryptedPayload, { mode: 0o600 });
  return relativePath;
}

export async function getEncryptedDocument(storagePath: string): Promise<Buffer | null> {
  if (s3Client) {
    try {
      const res = await s3Client.send(
        new GetObjectCommand({
          Bucket: S3_BUCKET,
          Key: toObjectKey(storagePath),
        })
      );
      if (!res.Body) return null;
      const bytes = await res.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (err) {
      const code = (err as { name?: string; $metadata?: { httpStatusCode?: number } })?.name;
      const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      if (code === 'NoSuchKey' || status === 404) {
        return null;
      }
      throw err;
    }
  }

  const absPath = resolveExistingStoragePath(storagePath);
  if (!fs.existsSync(absPath)) {
    return null;
  }
  return fs.readFileSync(absPath);
}

export async function deleteEncryptedDocument(storagePath: string): Promise<void> {
  if (s3Client) {
    await s3Client.send(
      new DeleteObjectCommand({
        Bucket: S3_BUCKET,
        Key: toObjectKey(storagePath),
      })
    );
    return;
  }

  const absPath = resolveExistingStoragePath(storagePath);
  if (fs.existsSync(absPath)) {
    fs.unlinkSync(absPath);
  }
}
