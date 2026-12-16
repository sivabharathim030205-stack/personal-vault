import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import cors, { type CorsOptions } from 'cors';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import {
  decryptDocumentBuffer,
  decryptOcrPayload,
  encryptDocumentBuffer,
  encryptOcrPayload,
  hashSessionToken,
  sha256Hex,
} from './server/crypto.ts';
import { dbAll, dbGet, dbRun, DEFAULT_FOLDERS, initDatabase, isPostgres } from './server/db.ts';
import {
  deleteEncryptedDocument,
  getEncryptedDocument,
  putEncryptedDocument,
  storageDriver,
} from './server/storage.ts';
import { extractSmartInformation, type ExtractedField } from './shared/ocrParser.ts';

dotenv.config();

interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  storageQuotaBytes: number;
  themePreference: 'light' | 'dark';
  createdAt: string;
}

interface AuthedRequest extends Request {
  user?: AuthUser;
  sessionTokenHash?: string;
}

interface UserRow {
  id: string;
  email: string;
  full_name: string;
  password_hash: string;
  storage_quota_bytes: number | string;
  theme_preference: string;
  created_at: string;
}

interface DocumentRow {
  id: string;
  user_id: string;
  folder_id: string | null;
  folder_name?: string | null;
  category: string;
  original_name: string;
  mime_type: string;
  extension: string;
  size_bytes: number | string;
  sha256: string;
  storage_path: string;
  created_at: string;
  updated_at: string;
}

const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB per file
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const ALLOWED_EXTENSIONS = new Map<string, { mime: string; group: 'pdf' | 'image' | 'office' | 'text' }>([
  ['pdf', { mime: 'application/pdf', group: 'pdf' }],
  ['jpg', { mime: 'image/jpeg', group: 'image' }],
  ['jpeg', { mime: 'image/jpeg', group: 'image' }],
  ['png', { mime: 'image/png', group: 'image' }],
  ['webp', { mime: 'image/webp', group: 'image' }],
  ['gif', { mime: 'image/gif', group: 'image' }],
  ['docx', { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', group: 'office' }],
  ['doc', { mime: 'application/msword', group: 'office' }],
  ['xlsx', { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', group: 'office' }],
  ['xls', { mime: 'application/vnd.ms-excel', group: 'office' }],
  ['pptx', { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', group: 'office' }],
  ['csv', { mime: 'text/csv', group: 'text' }],
  ['txt', { mime: 'text/plain', group: 'text' }],
  ['md', { mime: 'text/markdown', group: 'text' }],
]);

const VALID_CATEGORIES = new Set([
  'Identity',
  'Financial',
  'Medical',
  'Work',
  'Legal',
  'Personal',
  'Other',
]);

const VALID_FOLDER_COLORS = new Set(['indigo', 'blue', 'violet', 'slate', 'emerald', 'amber']);

function buildAllowedOrigins(): Set<string> {
  const origins = new Set<string>(['https://personal-vault-five.vercel.app']);
  const extra = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/^['"]+|['"]+$/g, '').replace(/\/+$/, ''))
    .filter(Boolean);
  for (const origin of extra) {
    origins.add(origin);
  }
  const appUrl = process.env.APP_URL?.trim().replace(/\/+$/, '');
  if (appUrl && /^https?:\/\//i.test(appUrl)) {
    try {
      origins.add(new URL(appUrl).origin);
    } catch {
      // ignore invalid APP_URL
    }
  }
  if (process.env.NODE_ENV !== 'production') {
    origins.add('http://localhost:3000');
    origins.add('http://127.0.0.1:3000');
    origins.add('http://localhost:5173');
    origins.add('http://127.0.0.1:5173');
  }
  return origins;
}

const ALLOWED_ORIGINS = buildAllowedOrigins();

function isHttpsRequest(req: Request): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') {
    return true;
  }
  return req.secure;
}

function setSessionCookie(req: Request, res: Response, rawToken: string): void {
  const secure = isHttpsRequest(req);
  res.cookie('vault_session', rawToken, {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    ...(secure ? { partitioned: true } : {}),
    maxAge: SESSION_TTL_MS,
    path: '/',
  });
}

function clearSessionCookie(req: Request, res: Response): void {
  const secure = isHttpsRequest(req);
  res.clearCookie('vault_session', {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    ...(secure ? { partitioned: true } : {}),
    path: '/',
  });
}

async function createSession(userId: string): Promise<{ rawToken: string; tokenHash: string }> {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

  await dbRun(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    [tokenHash, userId, expiresAt.toISOString(), now.toISOString()]
  );

  return { rawToken, tokenHash };
}

function extractBearerOrCookieToken(req: Request): { token: string | null; viaCookie: boolean } {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return { token, viaCookie: false };
  }
  const cookieToken = req.cookies?.vault_session;
  if (typeof cookieToken === 'string' && cookieToken.trim()) {
    return { token: cookieToken.trim(), viaCookie: true };
  }
  return { token: null, viaCookie: false };
}

function verifyMutationOrigin(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.replace(/\/+$/, '') : '';
  if (origin) {
    if (ALLOWED_ORIGINS.has(origin)) {
      return true;
    }
    const host = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
    if (host) {
      try {
        return new URL(origin).host === host;
      } catch {
        return false;
      }
    }
    return false;
  }
  return req.headers['x-requested-with'] === 'CipherVault';
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { token, viaCookie } = extractBearerOrCookieToken(req);
    if (!token) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    if (viaCookie && !verifyMutationOrigin(req)) {
      res.status(403).json({ error: 'Cross-origin request rejected.' });
      return;
    }

    const tokenHash = hashSessionToken(token);
    const nowIso = new Date().toISOString();

    const row = await dbGet<Omit<UserRow, 'password_hash'>>(
      `SELECT u.id, u.email, u.full_name, u.storage_quota_bytes, u.theme_preference, u.created_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
      [tokenHash, nowIso]
    );

    if (!row) {
      res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
      return;
    }

    req.user = {
      id: row.id,
      email: row.email,
      fullName: row.full_name,
      storageQuotaBytes: Number(row.storage_quota_bytes),
      themePreference: row.theme_preference === 'light' ? 'light' : 'dark',
      createdAt: row.created_at,
    };
    req.sessionTokenHash = tokenHash;
    next();
  } catch (err) {
    console.error('Auth middleware error:', err);
    res.status(500).json({ error: 'Authentication verification failed.' });
  }
}

function validateFileSignature(ext: string, buffer: Buffer): boolean {
  if (buffer.length === 0) return false;
  switch (ext) {
    case 'pdf':
      return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'png':
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47
      );
    case 'jpg':
    case 'jpeg':
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'gif': {
      const sig = buffer.subarray(0, 6).toString('ascii');
      return sig === 'GIF87a' || sig === 'GIF89a';
    }
    case 'webp':
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'docx':
    case 'xlsx':
    case 'pptx':
      return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
    case 'doc':
    case 'xls':
      return buffer.length >= 4 && buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0;
    case 'txt':
    case 'md':
    case 'csv':
      return !buffer.subarray(0, Math.min(buffer.length, 4096)).includes(0x00);
    default:
      return false;
  }
}

function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_').trim();
  return base.slice(0, 180) || 'document';
}

function getFileTypeGroup(ext: string): 'pdf' | 'image' | 'office' | 'text' {
  return ALLOWED_EXTENSIONS.get(ext.toLowerCase())?.group ?? 'office';
}

function serializeDocument(row: DocumentRow) {
  return {
    id: row.id,
    folderId: row.folder_id,
    folderName: row.folder_name ?? null,
    category: row.category,
    originalName: row.original_name,
    mimeType: row.mime_type,
    extension: row.extension,
    fileGroup: getFileTypeGroup(row.extension),
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_BYTES,
    files: 10,
  },
});

async function startServer() {
  await initDatabase();

  const app = express();
  app.set('trust proxy', 1);

  const corsOptions: CorsOptions = {
    origin(origin, callback) {
      if (!origin) {
        callback(null, true);
        return;
      }
      const cleanOrigin = origin.replace(/\/+$/, '');
      if (ALLOWED_ORIGINS.has(cleanOrigin)) {
        callback(null, true);
        return;
      }
      callback(new Error(`Origin ${cleanOrigin} is not permitted by CORS.`));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    credentials: true,
    maxAge: 86400,
  };

  app.use('/api', cors(corsOptions));
  app.options('*', cors(corsOptions));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  // Healthcheck
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      database: isPostgres ? 'postgresql' : 'sqlite',
      storage: storageDriver,
    });
  });

  // --- Auth Endpoints ---
  app.post('/api/auth/register', async (req, res) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(400).json({ error: 'Please enter a valid email address.' });
        return;
      }
      if (!fullName || fullName.length < 2 || fullName.length > 80) {
        res.status(400).json({ error: 'Full name must be between 2 and 80 characters.' });
        return;
      }
      if (password.length < 8 || password.length > 128) {
        res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
        return;
      }

      const existing = await dbGet<{ id: string }>('SELECT id FROM users WHERE email = ?', [email]);
      if (existing) {
        res.status(409).json({ error: 'An account with this email already exists.' });
        return;
      }

      const userId = crypto.randomUUID();
      const passwordHash = await bcrypt.hash(password, 12);
      const nowIso = new Date().toISOString();

      await dbRun(
        `INSERT INTO users (id, email, full_name, password_hash, storage_quota_bytes, theme_preference, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [userId, email, fullName, passwordHash, 524288000, 'dark', nowIso, nowIso]
      );

      for (const folder of DEFAULT_FOLDERS) {
        await dbRun(
          'INSERT INTO folders (id, user_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)',
          [crypto.randomUUID(), userId, folder.name, folder.color, nowIso]
        );
      }

      const { rawToken } = await createSession(userId);
      setSessionCookie(req, res, rawToken);

      res.status(201).json({
        token: rawToken,
        user: {
          id: userId,
          email,
          fullName,
          storageQuotaBytes: 524288000,
          themePreference: 'dark',
          createdAt: nowIso,
        },
      });
    } catch (err) {
      console.error('Register error:', err);
      res.status(500).json({ error: 'Unable to create account right now.' });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';

      if (!email || !password) {
        res.status(400).json({ error: 'Email and password are required.' });
        return;
      }

      const userRow = await dbGet<UserRow>(
        'SELECT id, email, full_name, password_hash, storage_quota_bytes, theme_preference, created_at FROM users WHERE email = ?',
        [email]
      );

      if (!userRow) {
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }

      const valid = await bcrypt.compare(password, userRow.password_hash);
      if (!valid) {
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }

      await dbRun('DELETE FROM sessions WHERE expires_at <= ?', [new Date().toISOString()]);

      const { rawToken } = await createSession(userRow.id);
      setSessionCookie(req, res, rawToken);

      res.json({
        token: rawToken,
        user: {
          id: userRow.id,
          email: userRow.email,
          fullName: userRow.full_name,
          storageQuotaBytes: Number(userRow.storage_quota_bytes),
          themePreference: userRow.theme_preference === 'light' ? 'light' : 'dark',
          createdAt: userRow.created_at,
        },
      });
    } catch (err) {
      console.error('Login error:', err);
      res.status(500).json({ error: 'Unable to sign in right now.' });
    }
  });

  app.post('/api/auth/logout', async (req, res) => {
    try {
      const { token } = extractBearerOrCookieToken(req);
      if (token) {
        await dbRun('DELETE FROM sessions WHERE token_hash = ?', [hashSessionToken(token)]);
      }
      clearSessionCookie(req, res);
      res.json({ ok: true });
    } catch {
      clearSessionCookie(req, res);
      res.json({ ok: true });
    }
  });

  app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
    res.json({ user: req.user });
  });

  app.patch('/api/auth/profile', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim() : user.fullName;
      const themePreference =
        req.body?.themePreference === 'light' || req.body?.themePreference === 'dark'
          ? req.body.themePreference
          : user.themePreference;

      if (fullName.length < 2 || fullName.length > 80) {
        res.status(400).json({ error: 'Full name must be between 2 and 80 characters.' });
        return;
      }

      const nowIso = new Date().toISOString();
      await dbRun('UPDATE users SET full_name = ?, theme_preference = ?, updated_at = ? WHERE id = ?', [
        fullName,
        themePreference,
        nowIso,
        user.id,
      ]);

      res.json({
        user: {
          ...user,
          fullName,
          themePreference,
        },
      });
    } catch {
      res.status(500).json({ error: 'Unable to update profile.' });
    }
  });

  app.post('/api/auth/password', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
      const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

      if (!currentPassword || newPassword.length < 8 || newPassword.length > 128) {
        res.status(400).json({ error: 'Provide your current password and a new password (8–128 characters).' });
        return;
      }

      const row = await dbGet<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', [
        user.id,
      ]);
      if (!row) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }

      const valid = await bcrypt.compare(currentPassword, row.password_hash);
      if (!valid) {
        res.status(401).json({ error: 'Current password is incorrect.' });
        return;
      }

      const newHash = await bcrypt.hash(newPassword, 12);
      await dbRun('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [
        newHash,
        new Date().toISOString(),
        user.id,
      ]);

      if (req.sessionTokenHash) {
        await dbRun('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', [
          user.id,
          req.sessionTokenHash,
        ]);
      }

      res.json({ ok: true });
    } catch (err) {
      console.error('Password change error:', err);
      res.status(500).json({ error: 'Unable to update password.' });
    }
  });

  // --- Folder Endpoints ---
  app.get('/api/folders', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const rows = await dbAll<{
        id: string;
        name: string;
        color: string;
        created_at: string;
        doc_count: number | string;
        total_bytes: number | string;
      }>(
        `SELECT f.id, f.name, f.color, f.created_at,
                COUNT(d.id) AS doc_count,
                COALESCE(SUM(d.size_bytes), 0) AS total_bytes
         FROM folders f
         LEFT JOIN documents d ON d.folder_id = f.id AND d.user_id = f.user_id
         WHERE f.user_id = ?
         GROUP BY f.id, f.name, f.color, f.created_at
         ORDER BY LOWER(f.name) ASC`,
        [user.id]
      );

      res.json({
        folders: rows.map((r) => ({
          id: r.id,
          name: r.name,
          color: r.color,
          createdAt: r.created_at,
          documentCount: Number(r.doc_count),
          totalBytes: Number(r.total_bytes),
        })),
      });
    } catch (err) {
      console.error('Folders fetch error:', err);
      res.status(500).json({ error: 'Unable to load folders.' });
    }
  });

  app.post('/api/folders', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const color =
        typeof req.body?.color === 'string' && VALID_FOLDER_COLORS.has(req.body.color)
          ? req.body.color
          : 'indigo';

      if (!name || name.length > 50) {
        res.status(400).json({ error: 'Folder name must be between 1 and 50 characters.' });
        return;
      }

      const dup = await dbGet<{ id: string }>(
        'SELECT id FROM folders WHERE user_id = ? AND lower(name) = lower(?)',
        [user.id, name]
      );
      if (dup) {
        res.status(409).json({ error: 'A folder with this name already exists.' });
        return;
      }

      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      await dbRun('INSERT INTO folders (id, user_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)', [
        id,
        user.id,
        name,
        color,
        createdAt,
      ]);

      res.status(201).json({
        folder: { id, name, color, createdAt, documentCount: 0, totalBytes: 0 },
      });
    } catch {
      res.status(500).json({ error: 'Unable to create folder.' });
    }
  });

  app.patch('/api/folders/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const folderId = req.params.id;
      const existing = await dbGet<{ id: string; name: string; color: string; created_at: string }>(
        'SELECT id, name, color, created_at FROM folders WHERE id = ? AND user_id = ?',
        [folderId, user.id]
      );

      if (!existing) {
        res.status(404).json({ error: 'Folder not found.' });
        return;
      }

      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : existing.name;
      const color =
        typeof req.body?.color === 'string' && VALID_FOLDER_COLORS.has(req.body.color)
          ? req.body.color
          : existing.color;

      if (!name || name.length > 50) {
        res.status(400).json({ error: 'Folder name must be between 1 and 50 characters.' });
        return;
      }

      await dbRun('UPDATE folders SET name = ?, color = ? WHERE id = ? AND user_id = ?', [
        name,
        color,
        folderId,
        user.id,
      ]);

      res.json({
        folder: {
          id: existing.id,
          name,
          color,
          createdAt: existing.created_at,
        },
      });
    } catch {
      res.status(500).json({ error: 'Unable to update folder.' });
    }
  });

  app.delete('/api/folders/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const result = await dbRun('DELETE FROM folders WHERE id = ? AND user_id = ?', [
        req.params.id,
        user.id,
      ]);
      if (result.changes === 0) {
        res.status(404).json({ error: 'Folder not found.' });
        return;
      }
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Unable to delete folder.' });
    }
  });

  // --- Document Endpoints ---
  app.get('/api/documents', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const query = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
      const typeFilter = typeof req.query.type === 'string' ? req.query.type.trim().toLowerCase() : 'all';
      const folderFilter = typeof req.query.folderId === 'string' ? req.query.folderId.trim() : '';
      const categoryFilter = typeof req.query.category === 'string' ? req.query.category.trim() : '';
      const sort = typeof req.query.sort === 'string' ? req.query.sort.trim() : 'newest';

      const allRows = await dbAll<DocumentRow>(
        `SELECT d.*, f.name AS folder_name
         FROM documents d
         LEFT JOIN folders f ON f.id = d.folder_id AND f.user_id = d.user_id
         WHERE d.user_id = ?
         ORDER BY d.created_at DESC`,
        [user.id]
      );

      let totalBytes = 0;
      const categoryCounts: Record<string, number> = {};
      const typeCounts: Record<string, number> = { all: allRows.length, pdf: 0, image: 0, office: 0, text: 0 };

      for (const row of allRows) {
        totalBytes += Number(row.size_bytes);
        categoryCounts[row.category] = (categoryCounts[row.category] || 0) + 1;
        const grp = getFileTypeGroup(row.extension);
        typeCounts[grp] = (typeCounts[grp] || 0) + 1;
      }

      let filtered = allRows.filter((row) => {
        if (query && !row.original_name.toLowerCase().includes(query)) {
          return false;
        }
        if (typeFilter && typeFilter !== 'all' && getFileTypeGroup(row.extension) !== typeFilter) {
          return false;
        }
        if (folderFilter === 'unfiled' && row.folder_id !== null) {
          return false;
        }
        if (folderFilter && folderFilter !== 'all' && folderFilter !== 'unfiled' && row.folder_id !== folderFilter) {
          return false;
        }
        if (categoryFilter && categoryFilter !== 'all' && row.category !== categoryFilter) {
          return false;
        }
        return true;
      });

      if (sort === 'oldest') {
        filtered = filtered.slice().sort((a, b) => a.created_at.localeCompare(b.created_at));
      } else if (sort === 'name') {
        filtered = filtered.slice().sort((a, b) => a.original_name.localeCompare(b.original_name));
      } else if (sort === 'size') {
        filtered = filtered.slice().sort((a, b) => Number(b.size_bytes) - Number(a.size_bytes));
      }

      res.json({
        documents: filtered.map(serializeDocument),
        stats: {
          totalDocuments: allRows.length,
          totalBytes,
          quotaBytes: user.storageQuotaBytes,
          categoryCounts,
          typeCounts,
        },
      });
    } catch (err) {
      console.error('Documents list error:', err);
      res.status(500).json({ error: 'Unable to load documents.' });
    }
  });

  app.post('/api/documents/upload', requireAuth, (req: AuthedRequest, res) => {
    upload.array('files', 10)(req, res, async (multerErr) => {
      if (multerErr) {
        if (multerErr instanceof multer.MulterError && multerErr.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ error: 'Each file must be 25 MB or smaller.' });
          return;
        }
        res.status(400).json({ error: multerErr.message || 'Invalid upload payload.' });
        return;
      }

      const user = req.user!;
      const files = req.files as Express.Multer.File[] | undefined;
      if (!files || files.length === 0) {
        res.status(400).json({ error: 'Please select at least one file to upload.' });
        return;
      }

      const rawFolderId = typeof req.body?.folderId === 'string' ? req.body.folderId.trim() : '';
      let folderId: string | null = null;
      let folderName: string | null = null;
      if (rawFolderId) {
        const folderRow = await dbGet<{ id: string; name: string }>(
          'SELECT id, name FROM folders WHERE id = ? AND user_id = ?',
          [rawFolderId, user.id]
        );
        if (!folderRow) {
          res.status(400).json({ error: 'Selected folder does not exist.' });
          return;
        }
        folderId = folderRow.id;
        folderName = folderRow.name;
      }

      const rawCategory = typeof req.body?.category === 'string' ? req.body.category.trim() : 'Personal';
      const category = VALID_CATEGORIES.has(rawCategory) ? rawCategory : 'Personal';

      const usedRow = await dbGet<{ used: number | string }>(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM documents WHERE user_id = ?',
        [user.id]
      );
      let currentUsed = Number(usedRow?.used ?? 0);

      const batchSize = files.reduce((acc, f) => acc + f.size, 0);
      if (currentUsed + batchSize > user.storageQuotaBytes) {
        res.status(413).json({ error: 'Storage quota exceeded. Delete unused files to free space.' });
        return;
      }

      const createdDocs = [];
      const storedKeys: string[] = [];

      try {
        for (const file of files) {
          const cleanName = sanitizeFilename(file.originalname);
          const ext = path.extname(cleanName).slice(1).toLowerCase();
          const typeMeta = ALLOWED_EXTENSIONS.get(ext);
          if (!typeMeta) {
            throw new Error(
              `Unsupported file type ".${ext || 'unknown'}". Allowed: PDF, JPG, PNG, WEBP, GIF, DOCX, XLSX, PPTX, CSV, TXT, MD.`
            );
          }
          if (!validateFileSignature(ext, file.buffer)) {
            throw new Error(`File "${cleanName}" failed format integrity verification.`);
          }

          const docId = crypto.randomUUID();
          const nowIso = new Date().toISOString();
          const digest = sha256Hex(file.buffer);
          const encrypted = encryptDocumentBuffer(file.buffer, user.id, docId);
          const relativePath = await putEncryptedDocument(user.id, docId, encrypted);
          storedKeys.push(relativePath);

          await dbRun(
            `INSERT INTO documents
             (id, user_id, folder_id, category, original_name, mime_type, extension, size_bytes, sha256, storage_path, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              docId,
              user.id,
              folderId,
              category,
              cleanName,
              typeMeta.mime,
              ext,
              file.size,
              digest,
              relativePath,
              nowIso,
              nowIso,
            ]
          );

          currentUsed += file.size;
          createdDocs.push({
            id: docId,
            folderId,
            folderName,
            category,
            originalName: cleanName,
            mimeType: typeMeta.mime,
            extension: ext,
            fileGroup: typeMeta.group,
            sizeBytes: file.size,
            sha256: digest,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        }

        res.status(201).json({ documents: createdDocs });
      } catch (err) {
        for (const key of storedKeys) {
          await deleteEncryptedDocument(key).catch(() => {});
        }
        const message = err instanceof Error ? err.message : 'Failed to encrypt and store uploaded file.';
        res.status(400).json({ error: message });
      }
    });
  });

  app.get('/api/documents/:id/content', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const doc = await dbGet<DocumentRow>(
        'SELECT * FROM documents WHERE id = ? AND user_id = ?',
        [req.params.id, user.id]
      );

      if (!doc) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }

      const encryptedPayload = await getEncryptedDocument(doc.storage_path);
      if (!encryptedPayload) {
        res.status(404).json({ error: 'Encrypted file missing from vault storage.' });
        return;
      }

      const plaintext = decryptDocumentBuffer(encryptedPayload, user.id, doc.id);
      if (sha256Hex(plaintext) !== doc.sha256) {
        res.status(500).json({ error: 'Document integrity check failed.' });
        return;
      }

      const isDownload = req.query.download === '1';
      const safeName = sanitizeFilename(doc.original_name).replace(/"/g, '');
      res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
      res.setHeader('Content-Length', String(plaintext.length));
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader(
        'Content-Disposition',
        `${isDownload ? 'attachment' : 'inline'}; filename="${safeName}"`
      );
      res.send(plaintext);
    } catch (err) {
      console.error('Decrypt/read error:', err);
      res.status(500).json({ error: 'Unable to decrypt document.' });
    }
  });

  app.patch('/api/documents/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const doc = await dbGet<DocumentRow>(
        'SELECT * FROM documents WHERE id = ? AND user_id = ?',
        [req.params.id, user.id]
      );

      if (!doc) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }

      let nextFolderId: string | null = doc.folder_id;
      if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'folderId')) {
        if (req.body.folderId === null || req.body.folderId === '') {
          nextFolderId = null;
        } else if (typeof req.body.folderId === 'string') {
          const folderExists = await dbGet<{ id: string }>(
            'SELECT id FROM folders WHERE id = ? AND user_id = ?',
            [req.body.folderId, user.id]
          );
          if (!folderExists) {
            res.status(400).json({ error: 'Target folder not found.' });
            return;
          }
          nextFolderId = req.body.folderId;
        }
      }

      const nextCategory =
        typeof req.body?.category === 'string' && VALID_CATEGORIES.has(req.body.category)
          ? req.body.category
          : doc.category;

      let nextName = doc.original_name;
      if (typeof req.body?.originalName === 'string' && req.body.originalName.trim()) {
        const sanitized = sanitizeFilename(req.body.originalName.trim());
        nextName = sanitized.includes('.') ? sanitized : `${sanitized}.${doc.extension}`;
      }

      const updatedAt = new Date().toISOString();
      await dbRun(
        'UPDATE documents SET folder_id = ?, category = ?, original_name = ?, updated_at = ? WHERE id = ? AND user_id = ?',
        [nextFolderId, nextCategory, nextName, updatedAt, doc.id, user.id]
      );

      const updated = await dbGet<DocumentRow>(
        `SELECT d.*, f.name AS folder_name
         FROM documents d
         LEFT JOIN folders f ON f.id = d.folder_id AND f.user_id = d.user_id
         WHERE d.id = ? AND d.user_id = ?`,
        [doc.id, user.id]
      );

      res.json({ document: serializeDocument(updated!) });
    } catch {
      res.status(500).json({ error: 'Unable to update document.' });
    }
  });

  app.delete('/api/documents/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const doc = await dbGet<{ id: string; storage_path: string }>(
        'SELECT id, storage_path FROM documents WHERE id = ? AND user_id = ?',
        [req.params.id, user.id]
      );

      if (!doc) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }

      await deleteEncryptedDocument(doc.storage_path);
      await dbRun('DELETE FROM documents WHERE id = ? AND user_id = ?', [doc.id, user.id]);
      res.json({ ok: true });
    } catch (err) {
      console.error('Delete error:', err);
      res.status(500).json({ error: 'Unable to delete document.' });
    }
  });

  // --- OCR & Smart Extraction Endpoints (Encrypted at rest, zero PII logging) ---
  app.get('/api/documents/:id/ocr', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const doc = await dbGet<{ id: string }>(
        'SELECT id FROM documents WHERE id = ? AND user_id = ?',
        [req.params.id, user.id]
      );

      if (!doc) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }

      const ocrRow = await dbGet<{
        encrypted_payload: Uint8Array | Buffer;
        engine: string;
        page_count: number;
        detected_type: string;
        created_at: string;
        updated_at: string;
      }>(
        'SELECT encrypted_payload, engine, page_count, detected_type, created_at, updated_at FROM document_ocr WHERE document_id = ? AND user_id = ?',
        [doc.id, user.id]
      );

      if (!ocrRow) {
        res.json({ exists: false, ocr: null });
        return;
      }

      const decryptedJson = decryptOcrPayload(
        Buffer.from(ocrRow.encrypted_payload),
        user.id,
        doc.id
      );
      const parsed = JSON.parse(decryptedJson) as {
        rawText: string;
        fields: ExtractedField[];
      };

      res.json({
        exists: true,
        ocr: {
          documentId: doc.id,
          rawText: parsed.rawText ?? '',
          fields: Array.isArray(parsed.fields) ? parsed.fields : [],
          detectedType: ocrRow.detected_type,
          engine: ocrRow.engine,
          pageCount: Number(ocrRow.page_count),
          createdAt: ocrRow.created_at,
          updatedAt: ocrRow.updated_at,
        },
      });
    } catch {
      res.status(500).json({ error: 'Unable to decrypt stored OCR data.' });
    }
  });

  app.post('/api/documents/:id/ocr', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const doc = await dbGet<{ id: string }>(
        'SELECT id FROM documents WHERE id = ? AND user_id = ?',
        [req.params.id, user.id]
      );

      if (!doc) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }

      const rawText = typeof req.body?.rawText === 'string' ? req.body.rawText.slice(0, 500000) : '';
      const engine =
        typeof req.body?.engine === 'string' ? req.body.engine.trim().slice(0, 48) : 'tesseract-ocr';
      const pageCount =
        typeof req.body?.pageCount === 'number' && Number.isFinite(req.body.pageCount)
          ? Math.max(1, Math.min(200, Math.round(req.body.pageCount)))
          : 1;

      const smart = extractSmartInformation(rawText);
      const payloadJson = JSON.stringify({
        rawText,
        fields: smart.fields,
      });
      const encrypted = encryptOcrPayload(payloadJson, user.id, doc.id);
      const nowIso = new Date().toISOString();

      await dbRun(
        `INSERT INTO document_ocr (document_id, user_id, encrypted_payload, engine, page_count, detected_type, field_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(document_id) DO UPDATE SET
           encrypted_payload = excluded.encrypted_payload,
           engine = excluded.engine,
           page_count = excluded.page_count,
           detected_type = excluded.detected_type,
           field_count = excluded.field_count,
           updated_at = excluded.updated_at`,
        [
          doc.id,
          user.id,
          encrypted,
          engine,
          pageCount,
          smart.detectedType,
          smart.fields.length,
          nowIso,
          nowIso,
        ]
      );

      res.json({
        ocr: {
          documentId: doc.id,
          rawText,
          fields: smart.fields,
          detectedType: smart.detectedType,
          engine,
          pageCount,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      });
    } catch {
      res.status(500).json({ error: 'Unable to process and store OCR data.' });
    }
  });

  app.put('/api/documents/:id/ocr', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const doc = await dbGet<{ id: string }>(
        'SELECT id FROM documents WHERE id = ? AND user_id = ?',
        [req.params.id, user.id]
      );

      if (!doc) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }

      const rawText = typeof req.body?.rawText === 'string' ? req.body.rawText.slice(0, 500000) : '';
      const reparse = req.body?.reparse === true;
      const incomingFields = Array.isArray(req.body?.fields) ? req.body.fields : null;

      const existing = await dbGet<{
        engine: string;
        page_count: number;
        detected_type: string;
        created_at: string;
      }>(
        'SELECT engine, page_count, detected_type, created_at FROM document_ocr WHERE document_id = ? AND user_id = ?',
        [doc.id, user.id]
      );

      let fields: ExtractedField[];
      let detectedType = existing?.detected_type ?? 'general';

      if (reparse || !incomingFields) {
        const smart = extractSmartInformation(rawText);
        fields = smart.fields;
        detectedType = smart.detectedType;
      } else {
        fields = incomingFields
          .filter(
            (f: unknown): f is ExtractedField =>
              typeof f === 'object' &&
              f !== null &&
              typeof (f as ExtractedField).label === 'string' &&
              typeof (f as ExtractedField).value === 'string'
          )
          .slice(0, 60)
          .map((f: ExtractedField, idx: number) => ({
            id: typeof f.id === 'string' ? f.id.slice(0, 64) : `field-${idx + 1}`,
            key: typeof f.key === 'string' ? f.key.slice(0, 48) : 'custom',
            label: f.label.trim().slice(0, 64),
            value: f.value.trim().slice(0, 240),
            verified: Boolean(f.verified),
            confidence:
              f.confidence === 'high' || f.confidence === 'medium' || f.confidence === 'review'
                ? f.confidence
                : 'medium',
            ...(typeof f.note === 'string' && f.note.trim() ? { note: f.note.trim().slice(0, 140) } : {}),
          }));
      }

      const engine = existing?.engine ?? 'manual-edit';
      const pageCount = Number(existing?.page_count ?? 1);
      const nowIso = new Date().toISOString();
      const createdAt = existing?.created_at ?? nowIso;

      const encrypted = encryptOcrPayload(JSON.stringify({ rawText, fields }), user.id, doc.id);

      await dbRun(
        `INSERT INTO document_ocr (document_id, user_id, encrypted_payload, engine, page_count, detected_type, field_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(document_id) DO UPDATE SET
           encrypted_payload = excluded.encrypted_payload,
           detected_type = excluded.detected_type,
           field_count = excluded.field_count,
           updated_at = excluded.updated_at`,
        [doc.id, user.id, encrypted, engine, pageCount, detectedType, fields.length, createdAt, nowIso]
      );

      res.json({
        ocr: {
          documentId: doc.id,
          rawText,
          fields,
          detectedType,
          engine,
          pageCount,
          createdAt,
          updatedAt: nowIso,
        },
      });
    } catch {
      res.status(500).json({ error: 'Unable to update OCR data.' });
    }
  });

  app.delete('/api/documents/:id/ocr', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.user!;
      const doc = await dbGet<{ id: string }>(
        'SELECT id FROM documents WHERE id = ? AND user_id = ?',
        [req.params.id, user.id]
      );

      if (!doc) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }

      await dbRun('DELETE FROM document_ocr WHERE document_id = ? AND user_id = ?', [doc.id, user.id]);
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Unable to delete OCR data.' });
    }
  });

  // Unmatched /api/* JSON 404 handler + CORS error handler
  app.use('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err.message.includes('not permitted by CORS')) {
      res.status(403).json({ error: 'Origin not allowed by CORS policy.' });
      return;
    }
    res.status(500).json({ error: 'Internal server error.' });
  });

  // --- Frontend Serving ---
  const serveFrontend = process.env.SERVE_FRONTEND !== 'false';
  const distDir = path.resolve(process.cwd(), 'dist');

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (serveFrontend && fs.existsSync(path.join(distDir, 'index.html'))) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.json({ service: 'CipherVault API', status: 'ok', health: '/api/health' });
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(
      `CipherVault server listening on http://0.0.0.0:${port} (db=${isPostgres ? 'postgresql' : 'sqlite'}, storage=${storageDriver})`
    );
  });
}

startServer();
