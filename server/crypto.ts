import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, STORAGE_ROOT } from './db.ts';

const MASTER_KEY_FILE = path.resolve(DATA_DIR, '.master.key');
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

function loadMasterKey(): Buffer {
  const envKey = process.env.VAULT_MASTER_KEY?.trim();
  if (envKey && envKey.length >= 16) {
    return crypto.createHash('sha256').update(envKey, 'utf8').digest();
  }

  if (fs.existsSync(MASTER_KEY_FILE)) {
    const raw = fs.readFileSync(MASTER_KEY_FILE, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      return Buffer.from(raw, 'hex');
    }
  }

  if (process.env.NODE_ENV === 'production') {
    console.warn(
      'WARNING: VAULT_MASTER_KEY is not configured. Set VAULT_MASTER_KEY in environment variables for persistent key stability across deployments.'
    );
  }
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(MASTER_KEY_FILE, generated.toString('hex'), { mode: 0o600 });
  return generated;
}

const MASTER_KEY = loadMasterKey();

function deriveUserKey(userId: string): Buffer {
  const derived = crypto.hkdfSync(
    'sha256',
    MASTER_KEY,
    Buffer.from(userId, 'utf8'),
    Buffer.from('ciphervault-aes256gcm-v1', 'utf8'),
    32
  );
  return Buffer.from(derived);
}

export function encryptDocumentBuffer(plaintext: Buffer, userId: string, docId: string): Buffer {
  const userKey = deriveUserKey(userId);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', userKey, iv);
  cipher.setAAD(Buffer.from(`${userId}:${docId}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // Binary envelope: [12-byte IV][16-byte AuthTag][Ciphertext]
  return Buffer.concat([iv, authTag, ciphertext]);
}

export function decryptDocumentBuffer(payload: Buffer, userId: string, docId: string): Buffer {
  if (payload.length < 28) {
    throw new Error('Encrypted payload is corrupted or truncated.');
  }
  const userKey = deriveUserKey(userId);
  const iv = payload.subarray(0, 12);
  const authTag = payload.subarray(12, 28);
  const ciphertext = payload.subarray(28);

  const decipher = crypto.createDecipheriv('aes-256-gcm', userKey, iv);
  decipher.setAAD(Buffer.from(`${userId}:${docId}`, 'utf8'));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encryptOcrPayload(jsonText: string, userId: string, docId: string): Buffer {
  const userKey = deriveUserKey(userId);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', userKey, iv);
  cipher.setAAD(Buffer.from(`${userId}:${docId}:ocr`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(jsonText, 'utf8')), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, ciphertext]);
}

export function decryptOcrPayload(payload: Buffer, userId: string, docId: string): string {
  if (payload.length < 28) {
    throw new Error('Encrypted OCR payload is corrupted.');
  }
  const userKey = deriveUserKey(userId);
  const iv = payload.subarray(0, 12);
  const authTag = payload.subarray(12, 28);
  const ciphertext = payload.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', userKey, iv);
  decipher.setAAD(Buffer.from(`${userId}:${docId}:ocr`, 'utf8'));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function resolveSafeStoragePath(
  userId: string,
  docId: string,
  options: { ensureLocalDir?: boolean } = {}
): { relativePath: string; absolutePath: string } {
  const { ensureLocalDir = true } = options;
  if (!SAFE_ID_REGEX.test(userId) || !SAFE_ID_REGEX.test(docId)) {
    throw new Error('Invalid storage identifier.');
  }
  const userDir = path.resolve(STORAGE_ROOT, userId);
  if (!userDir.startsWith(STORAGE_ROOT + path.sep)) {
    throw new Error('Storage path escapes vault boundary.');
  }
  if (ensureLocalDir && !fs.existsSync(userDir)) {
    fs.mkdirSync(userDir, { recursive: true, mode: 0o700 });
  }
  const absolutePath = path.resolve(userDir, `${docId}.enc`);
  if (!absolutePath.startsWith(userDir + path.sep)) {
    throw new Error('Document path escapes user vault directory.');
  }
  return {
    relativePath: path.posix.join(userId, `${docId}.enc`),
    absolutePath,
  };
}

export function resolveExistingStoragePath(relativePath: string): string {
  const normalized = path.normalize(relativePath).replace(/^([/\\])+/, '');
  const resolved = path.resolve(STORAGE_ROOT, normalized);
  if (!resolved.startsWith(STORAGE_ROOT + path.sep)) {
    throw new Error('Attempted path traversal outside vault storage.');
  }
  return resolved;
}
