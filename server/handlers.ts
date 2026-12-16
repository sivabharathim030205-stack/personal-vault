import crypto from 'node:crypto';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import type { Request, Response } from 'express';
import multer from 'multer';
import { extractSmartInformation, type ExtractedField } from '../shared/ocrParser.ts';
import {
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  clearLoginFailures,
  clearSessionCookie,
  createSession,
  getClientKey,
  getParam,
  getQueryString,
  getVaultOwner,
  isLoginRateLimited,
  readCookieToken,
  recordLoginFailure,
  sendApiError,
  serializeUser,
  setSecurityHeaders,
  setSessionCookie,
  verifySameOriginMutation,
} from './auth.ts';
import {
  assertSecurityConfigReady,
  decryptDocumentBuffer,
  decryptOcrPayload,
  encryptDocumentBuffer,
  encryptOcrPayload,
  hashSessionToken,
  sha256Hex,
  verifySignedSessionToken,
} from './crypto.ts';
import {
  dbAll,
  dbGet,
  dbRun,
  DEFAULT_FOLDERS,
  INACTIVITY_TIMEOUT_MS,
  initDatabase,
  isPostgres,
} from './db.ts';
import {
  deleteEncryptedDocument,
  getEncryptedDocument,
  putEncryptedDocument,
  storageDriver,
} from './storage.ts';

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

const MAX_FILE_BYTES = 25 * 1024 * 1024;

const ALLOWED_EXTENSIONS = new Map<
  string,
  { mime: string; group: 'pdf' | 'image' | 'office' | 'text' }
>([
  ['pdf', { mime: 'application/pdf', group: 'pdf' }],
  ['jpg', { mime: 'image/jpeg', group: 'image' }],
  ['jpeg', { mime: 'image/jpeg', group: 'image' }],
  ['png', { mime: 'image/png', group: 'image' }],
  ['webp', { mime: 'image/webp', group: 'image' }],
  ['gif', { mime: 'image/gif', group: 'image' }],
  [
    'docx',
    {
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      group: 'office',
    },
  ],
  ['doc', { mime: 'application/msword', group: 'office' }],
  [
    'xlsx',
    {
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      group: 'office',
    },
  ],
  ['xls', { mime: 'application/vnd.ms-excel', group: 'office' }],
  [
    'pptx',
    {
      mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      group: 'office',
    },
  ],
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
      return (
        buffer.length >= 4 &&
        buffer[0] === 0x50 &&
        buffer[1] === 0x4b &&
        buffer[2] === 0x03 &&
        buffer[3] === 0x04
      );
    case 'doc':
    case 'xls':
      return (
        buffer.length >= 4 &&
        buffer[0] === 0xd0 &&
        buffer[1] === 0xcf &&
        buffer[2] === 0x11 &&
        buffer[3] === 0xe0
      );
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

function getBodyObject(req: ApiRequest): Record<string, unknown> {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body as Record<string, unknown>;
  }
  if (typeof req.body === 'string' && req.body.trim()) {
    try {
      const parsed = JSON.parse(req.body);
      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function methodNotAllowed(res: ApiResponse, allowed: string[]): void {
  res.setHeader('Allow', allowed.join(', '));
  res.status(405).json({ error: `Method not allowed. Expected: ${allowed.join(', ')}` });
}

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_BYTES,
    files: 10,
  },
}).array('files', 10);

function runMulter(req: ApiRequest, res: ApiResponse): Promise<void> {
  return new Promise((resolve, reject) => {
    uploadMiddleware(req as unknown as Request, res as unknown as Response, (err?: unknown) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

// --- Route Handlers ---

export async function handleHealth(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  if ((req.method || 'GET').toUpperCase() !== 'GET') {
    methodNotAllowed(res, ['GET']);
    return;
  }
  try {
    await initDatabase();
    assertSecurityConfigReady();
    res.status(200).json({
      status: 'ok',
      database: isPostgres ? 'postgresql' : 'sqlite',
      storage: storageDriver,
    });
  } catch (err) {
    sendApiError(res, err, 'Vault health check failed.');
  }
}

export async function handleAuthStatus(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  if ((req.method || 'GET').toUpperCase() !== 'GET') {
    methodNotAllowed(res, ['GET']);
    return;
  }
  try {
    const owner = await getVaultOwner();
    res.status(200).json({
      initialized: Boolean(owner),
      requiresSetup: !owner,
    });
  } catch (err) {
    sendApiError(res, err, 'Unable to check vault status.');
  }
}

export async function handleAuthSetup(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  if ((req.method || 'GET').toUpperCase() !== 'POST') {
    methodNotAllowed(res, ['POST']);
    return;
  }
  if (!verifySameOriginMutation(req)) {
    res.status(403).json({ error: 'Cross-origin request rejected.' });
    return;
  }

  try {
    assertSecurityConfigReady();
    const existingOwner = await getVaultOwner();
    if (existingOwner) {
      res.status(403).json({
        error: 'Vault password is already configured. Please unlock your vault.',
      });
      return;
    }

    const body = getBodyObject(req);
    const password = typeof body.password === 'string' ? body.password : '';
    const confirmPassword = typeof body.confirmPassword === 'string' ? body.confirmPassword : undefined;

    if (confirmPassword !== undefined && password !== confirmPassword) {
      res.status(400).json({ error: 'Passwords do not match.' });
      return;
    }

    const hasStrongComplexity =
      password.length >= 8 &&
      password.length <= 128 &&
      /[a-z]/.test(password) &&
      /[A-Z]/.test(password) &&
      /[\d\W_]/.test(password);

    if (!hasStrongComplexity) {
      res.status(400).json({
        error:
          'Password must be 8–128 characters and include uppercase, lowercase, and a number or symbol.',
      });
      return;
    }

    const userId = crypto.randomUUID();
    const email = 'owner@vault.local';
    const fullName = 'Vault Owner';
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

    clearSessionCookie(req, res);

    // Intentionally do NOT create an authenticated session on setup so the user
    // is routed to the login screen to unlock with their new master password.
    res.status(201).json({
      ok: true,
      requiresLogin: true,
      message: 'Vault password created. Enter your password to unlock your vault.',
    });
  } catch (err) {
    sendApiError(res, err, 'Unable to initialize vault password right now.');
  }
}

export async function handleAuthLogin(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  if ((req.method || 'GET').toUpperCase() !== 'POST') {
    methodNotAllowed(res, ['POST']);
    return;
  }
  if (!verifySameOriginMutation(req)) {
    res.status(403).json({ error: 'Cross-origin request rejected.' });
    return;
  }

  try {
    assertSecurityConfigReady();
    const clientKey = getClientKey(req);
    if (await isLoginRateLimited(clientKey)) {
      res.status(429).json({
        error: 'Too many failed password attempts. Please wait 15 minutes before trying again.',
      });
      return;
    }

    const body = getBodyObject(req);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!password) {
      res.status(400).json({ error: 'Password is required.' });
      return;
    }

    const userRow = await getVaultOwner();
    if (!userRow) {
      res.status(403).json({
        error: 'Vault password has not been configured yet.',
        requiresSetup: true,
      });
      return;
    }

    const valid = await bcrypt.compare(password, userRow.password_hash);
    if (!valid) {
      await recordLoginFailure(clientKey);
      res.status(401).json({ error: 'Incorrect password. Please try again.' });
      return;
    }

    await clearLoginFailures(clientKey);
    await dbRun('DELETE FROM sessions WHERE expires_at <= ?', [new Date().toISOString()]);

    const { rawToken } = await createSession(userRow.id);
    setSessionCookie(req, res, rawToken);

    res.status(200).json({
      user: serializeUser(userRow),
      inactivityTimeoutMs: INACTIVITY_TIMEOUT_MS,
    });
  } catch (err) {
    sendApiError(res, err, 'Unable to unlock vault right now.');
  }
}

export async function handleAuthLogout(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  if ((req.method || 'GET').toUpperCase() !== 'POST') {
    methodNotAllowed(res, ['POST']);
    return;
  }
  if (!verifySameOriginMutation(req)) {
    res.status(403).json({ error: 'Cross-origin request rejected.' });
    return;
  }

  try {
    const cookieVal = readCookieToken(req);
    if (cookieVal) {
      const rawToken = verifySignedSessionToken(cookieVal);
      if (rawToken) {
        await dbRun('DELETE FROM sessions WHERE token_hash = ?', [hashSessionToken(rawToken)]);
      }
    }
  } catch (err) {
    console.error('Logout cleanup warning:', err instanceof Error ? err.message : err);
  } finally {
    clearSessionCookie(req, res);
    res.status(200).json({ ok: true });
  }
}

export async function handleAuthSession(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  if ((req.method || 'GET').toUpperCase() !== 'GET') {
    methodNotAllowed(res, ['GET']);
    return;
  }
  try {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;
    res.status(200).json({
      authenticated: true,
      user: auth.user,
      inactivityTimeoutMs: INACTIVITY_TIMEOUT_MS,
    });
  } catch (err) {
    sendApiError(res, err, 'Unable to verify session.');
  }
}

export async function handleAuthProfile(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  if ((req.method || 'GET').toUpperCase() !== 'PATCH') {
    methodNotAllowed(res, ['PATCH']);
    return;
  }
  try {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;

    const user = auth.user;
    const body = getBodyObject(req);
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : user.fullName;
    const themePreference =
      body.themePreference === 'light' || body.themePreference === 'dark'
        ? body.themePreference
        : user.themePreference;

    if (fullName.length < 2 || fullName.length > 80) {
      res.status(400).json({ error: 'Display name must be between 2 and 80 characters.' });
      return;
    }

    const nowIso = new Date().toISOString();
    await dbRun('UPDATE users SET full_name = ?, theme_preference = ?, updated_at = ? WHERE id = ?', [
      fullName,
      themePreference,
      nowIso,
      user.id,
    ]);

    res.status(200).json({
      user: {
        ...user,
        fullName,
        themePreference,
      },
    });
  } catch (err) {
    sendApiError(res, err, 'Unable to update profile.');
  }
}

export async function handleAuthPassword(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  if ((req.method || 'GET').toUpperCase() !== 'POST') {
    methodNotAllowed(res, ['POST']);
    return;
  }
  try {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;

    const user = auth.user;
    const body = getBodyObject(req);
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';

    const hasStrongComplexity =
      newPassword.length >= 8 &&
      newPassword.length <= 128 &&
      /[a-z]/.test(newPassword) &&
      /[A-Z]/.test(newPassword) &&
      /[\d\W_]/.test(newPassword);

    if (!currentPassword || !hasStrongComplexity) {
      res.status(400).json({
        error:
          'Provide your current password and a new password (8–128 characters with uppercase, lowercase, and a number or symbol).',
      });
      return;
    }

    const row = await dbGet<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', [
      user.id,
    ]);
    if (!row) {
      res.status(404).json({ error: 'Vault account not found.' });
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

    await dbRun('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', [
      user.id,
      auth.sessionTokenHash,
    ]);

    res.status(200).json({ ok: true });
  } catch (err) {
    sendApiError(res, err, 'Unable to update password.');
  }
}

export async function handleFoldersCollection(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    methodNotAllowed(res, ['GET', 'POST']);
    return;
  }

  try {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;
    const user = auth.user;

    if (method === 'GET') {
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

      res.status(200).json({
        folders: rows.map((r) => ({
          id: r.id,
          name: r.name,
          color: r.color,
          createdAt: r.created_at,
          documentCount: Number(r.doc_count),
          totalBytes: Number(r.total_bytes),
        })),
      });
      return;
    }

    const body = getBodyObject(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const color =
      typeof body.color === 'string' && VALID_FOLDER_COLORS.has(body.color)
        ? body.color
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
  } catch (err) {
    sendApiError(res, err, 'Unable to process folder request.');
  }
}

export async function handleFolderById(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'PATCH' && method !== 'DELETE') {
    methodNotAllowed(res, ['PATCH', 'DELETE']);
    return;
  }

  try {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;
    const user = auth.user;
    const folderId = getParam(req, 'id');

    if (!folderId) {
      res.status(400).json({ error: 'Folder identifier is required.' });
      return;
    }

    if (method === 'PATCH') {
      const existing = await dbGet<{ id: string; name: string; color: string; created_at: string }>(
        'SELECT id, name, color, created_at FROM folders WHERE id = ? AND user_id = ?',
        [folderId, user.id]
      );

      if (!existing) {
        res.status(404).json({ error: 'Folder not found.' });
        return;
      }

      const body = getBodyObject(req);
      const name = typeof body.name === 'string' ? body.name.trim() : existing.name;
      const color =
        typeof body.color === 'string' && VALID_FOLDER_COLORS.has(body.color)
          ? body.color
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

      res.status(200).json({
        folder: {
          id: existing.id,
          name,
          color,
          createdAt: existing.created_at,
        },
      });
      return;
    }

    const result = await dbRun('DELETE FROM folders WHERE id = ? AND user_id = ?', [
      folderId,
      user.id,
    ]);
    if (result.changes === 0) {
      res.status(404).json({ error: 'Folder not found.' });
      return;
    }
    res.status(200).json({ ok: true });
  } catch (err) {
    sendApiError(res, err, 'Unable to update folder.');
  }
}

export async function handleDocumentsList(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  if ((req.method || 'GET').toUpperCase() !== 'GET') {
    methodNotAllowed(res, ['GET']);
    return;
  }

  try {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;
    const user = auth.user;

    const query = getQueryString(req, 'q').trim().toLowerCase();
    const typeFilter = (getQueryString(req, 'type') || 'all').trim().toLowerCase();
    const folderFilter = getQueryString(req, 'folderId').trim();
    const categoryFilter = getQueryString(req, 'category').trim();
    const sort = (getQueryString(req, 'sort') || 'newest').trim();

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
    const typeCounts: Record<string, number> = {
      all: allRows.length,
      pdf: 0,
      image: 0,
      office: 0,
      text: 0,
    };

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
      if (
        folderFilter &&
        folderFilter !== 'all' &&
        folderFilter !== 'unfiled' &&
        row.folder_id !== folderFilter
      ) {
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

    res.status(200).json({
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
    sendApiError(res, err, 'Unable to load documents.');
  }
}

export async function handleDocumentsUpload(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  if ((req.method || 'GET').toUpperCase() !== 'POST') {
    methodNotAllowed(res, ['POST']);
    return;
  }

  try {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;
    const user = auth.user;

    try {
      await runMulter(req, res);
    } catch (multerErr) {
      if (multerErr instanceof multer.MulterError && multerErr.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: 'Each file must be 25 MB or smaller.' });
        return;
      }
      const message = multerErr instanceof Error ? multerErr.message : 'Invalid upload payload.';
      res.status(400).json({ error: message });
      return;
    }

    const multerReq = req as unknown as {
      files?: Express.Multer.File[];
      body?: Record<string, unknown>;
    };
    const files = multerReq.files;
    if (!files || files.length === 0) {
      res.status(400).json({ error: 'Please select at least one file to upload.' });
      return;
    }

    const body = multerReq.body ?? {};
    const rawFolderId = typeof body.folderId === 'string' ? body.folderId.trim() : '';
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

    const rawCategory = typeof body.category === 'string' ? body.category.trim() : 'Personal';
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
        const storagePath = await putEncryptedDocument(user.id, docId, encrypted);
        storedKeys.push(storagePath);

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
            storagePath,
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
      if (
        err &&
        typeof err === 'object' &&
        'status' in err &&
        (err as { status: number }).status === 503
      ) {
        sendApiError(res, err, 'Storage service unavailable.');
        return;
      }
      const message = err instanceof Error ? err.message : 'Failed to encrypt and store uploaded file.';
      res.status(400).json({ error: message });
    }
  } catch (err) {
    sendApiError(res, err, 'Unable to upload documents.');
  }
}

export async function handleDocumentById(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'PATCH' && method !== 'DELETE') {
    methodNotAllowed(res, ['GET', 'PATCH', 'DELETE']);
    return;
  }

  try {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;
    const user = auth.user;
    const docId = getParam(req, 'id');

    if (!docId) {
      res.status(400).json({ error: 'Document identifier is required.' });
      return;
    }

    if (method === 'GET') {
      const doc = await dbGet<DocumentRow>(
        `SELECT d.*, f.name AS folder_name
         FROM documents d
         LEFT JOIN folders f ON f.id = d.folder_id AND f.user_id = d.user_id
         WHERE d.id = ? AND d.user_id = ?`,
        [docId, user.id]
      );
      if (!doc) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }
      res.status(200).json({ document: serializeDocument(doc) });
      return;
    }

    if (method === 'PATCH') {
      const doc = await dbGet<DocumentRow>(
        'SELECT * FROM documents WHERE id = ? AND user_id = ?',
        [docId, user.id]
      );
      if (!doc) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }

      const body = getBodyObject(req);
      let nextFolderId: string | null = doc.folder_id;
      if (Object.prototype.hasOwnProperty.call(body, 'folderId')) {
        if (body.folderId === null || body.folderId === '') {
          nextFolderId = null;
        } else if (typeof body.folderId === 'string') {
          const folderExists = await dbGet<{ id: string }>(
            'SELECT id FROM folders WHERE id = ? AND user_id = ?',
            [body.folderId, user.id]
          );
          if (!folderExists) {
            res.status(400).json({ error: 'Target folder not found.' });
            return;
          }
          nextFolderId = body.folderId;
        }
      }

      const nextCategory =
        typeof body.category === 'string' && VALID_CATEGORIES.has(body.category)
          ? body.category
          : doc.category;

      let nextName = doc.original_name;
      if (typeof body.originalName === 'string' && body.originalName.trim()) {
        const sanitized = sanitizeFilename(body.originalName.trim());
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

      res.status(200).json({ document: serializeDocument(updated!) });
      return;
    }

    const doc = await dbGet<{ id: string; storage_path: string }>(
      'SELECT id, storage_path FROM documents WHERE id = ? AND user_id = ?',
      [docId, user.id]
    );
    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    await deleteEncryptedDocument(doc.storage_path);
    await dbRun('DELETE FROM documents WHERE id = ? AND user_id = ?', [doc.id, user.id]);
    res.status(200).json({ ok: true });
  } catch (err) {
    sendApiError(res, err, 'Unable to update document.');
  }
}

export async function handleDocumentContent(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  if ((req.method || 'GET').toUpperCase() !== 'GET') {
    methodNotAllowed(res, ['GET']);
    return;
  }

  try {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;
    const user = auth.user;
    const docId = getParam(req, 'id');

    const doc = await dbGet<DocumentRow>(
      'SELECT * FROM documents WHERE id = ? AND user_id = ?',
      [docId, user.id]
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

    const isDownload = getQueryString(req, 'download') === '1';
    const safeName = sanitizeFilename(doc.original_name).replace(/"/g, '');
    res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
    res.setHeader('Content-Length', String(plaintext.length));
    res.setHeader(
      'Content-Disposition',
      `${isDownload ? 'attachment' : 'inline'}; filename="${safeName}"`
    );
    res.status(200).send(plaintext);
  } catch (err) {
    sendApiError(res, err, 'Unable to decrypt document.');
  }
}

export async function handleDocumentOcr(req: ApiRequest, res: ApiResponse): Promise<void> {
  setSecurityHeaders(res);
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST' && method !== 'PUT' && method !== 'DELETE') {
    methodNotAllowed(res, ['GET', 'POST', 'PUT', 'DELETE']);
    return;
  }

  try {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;
    const user = auth.user;
    const docId = getParam(req, 'id');

    const doc = await dbGet<{ id: string }>(
      'SELECT id FROM documents WHERE id = ? AND user_id = ?',
      [docId, user.id]
    );
    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    if (method === 'GET') {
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
        res.status(200).json({ exists: false, ocr: null });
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

      res.status(200).json({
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
      return;
    }

    if (method === 'POST') {
      const body = getBodyObject(req);
      const rawText = typeof body.rawText === 'string' ? body.rawText.slice(0, 500000) : '';
      const engine =
        typeof body.engine === 'string' ? body.engine.trim().slice(0, 48) : 'tesseract-ocr';
      const pageCount =
        typeof body.pageCount === 'number' && Number.isFinite(body.pageCount)
          ? Math.max(1, Math.min(200, Math.round(body.pageCount)))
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

      res.status(200).json({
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
      return;
    }

    if (method === 'PUT') {
      const body = getBodyObject(req);
      const rawText = typeof body.rawText === 'string' ? body.rawText.slice(0, 500000) : '';
      const reparse = body.reparse === true;
      const incomingFields = Array.isArray(body.fields) ? body.fields : null;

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

      res.status(200).json({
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
      return;
    }

    await dbRun('DELETE FROM document_ocr WHERE document_id = ? AND user_id = ?', [doc.id, user.id]);
    res.status(200).json({ ok: true });
  } catch (err) {
    sendApiError(res, err, 'Unable to process OCR request.');
  }
}
