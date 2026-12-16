import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, IS_PRODUCTION, STORAGE_ROOT } from './db.ts';

const MASTER_KEY_FILE = path.resolve(DATA_DIR, '.master.key');
const SESSION_KEY_FILE = path.resolve(DATA_DIR, '.session.key');
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

export class EncryptionConfigError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = 'EncryptionConfigError';
  }
}

let cachedMasterKey: Buffer | null = null;
let cachedSessionSecret: Buffer | null = null;

function getMasterKey(): Buffer {
  if (cachedMasterKey) {
    return cachedMasterKey;
  }

  const envKey = (process.env.ENCRYPTION_KEY || process.env.VAULT_MASTER_KEY || '').trim();
  if (envKey.length >= 16) {
    cachedMasterKey = crypto.createHash('sha256').update(envKey, 'utf8').digest();
    return cachedMasterKey;
  }

  if (IS_PRODUCTION) {
    throw new EncryptionConfigError(
      'Server encryption key is not configured. Set ENCRYPTION_KEY (at least 16 characters) in Vercel Environment Variables.'
    );
  }

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
  if (fs.existsSync(MASTER_KEY_FILE)) {
    const raw = fs.readFileSync(MASTER_KEY_FILE, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      cachedMasterKey = Buffer.from(raw, 'hex');
      return cachedMasterKey;
    }
  }

  const generated = crypto.randomBytes(32);
  fs.writeFileSync(MASTER_KEY_FILE, generated.toString('hex'), { mode: 0o600 });
  cachedMasterKey = generated;
  return cachedMasterKey;
}

function getSessionSecret(): Buffer {
  if (cachedSessionSecret) {
    return cachedSessionSecret;
  }

  const envSecret = (process.env.SESSION_SECRET || '').trim();
  if (envSecret.length >= 16) {
    cachedSessionSecret = crypto.createHash('sha256').update(envSecret, 'utf8').digest();
    return cachedSessionSecret;
  }

  if (IS_PRODUCTION) {
    throw new EncryptionConfigError(
      'Session signing secret is not configured. Set SESSION_SECRET (at least 16 characters) in Vercel Environment Variables.'
    );
  }

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
  if (fs.existsSync(SESSION_KEY_FILE)) {
    const raw = fs.readFileSync(SESSION_KEY_FILE, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      cachedSessionSecret = Buffer.from(raw, 'hex');
      return cachedSessionSecret;
    }
  }

  const generated = crypto.randomBytes(32);
  fs.writeFileSync(SESSION_KEY_FILE, generated.toString('hex'), { mode: 0o600 });
  cachedSessionSecret = generated;
  return cachedSessionSecret;
}

export function assertSecurityConfigReady(): void {
  getMasterKey();
  getSessionSecret();
}

function deriveUserKey(userId: string): Buffer {
  const masterKey = getMasterKey();
  const derived = crypto.hkdfSync(
    'sha256',
    masterKey,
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

export function signSessionToken(rawToken: string): string {
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(rawToken, 'utf8')
    .digest('hex');
  return `${rawToken}.${sig}`;
}

export function verifySignedSessionToken(cookieValue: string): string | null {
  const dotIdx = cookieValue.indexOf('.');
  if (dotIdx <= 0) {
    return null;
  }
  const rawToken = cookieValue.slice(0, dotIdx);
  const providedSig = cookieValue.slice(dotIdx + 1);
  if (!/^[0-9a-f]{64}$/i.test(rawToken) || !/^[0-9a-f]{64}$/i.test(providedSig)) {
    return null;
  }

  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(rawToken, 'utf8')
    .digest('hex');

  const a = Buffer.from(providedSig, 'hex');
  const b = Buffer.from(expectedSig, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }
  return rawToken;
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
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
