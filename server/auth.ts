import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  assertSecurityConfigReady,
  EncryptionConfigError,
  hashSessionToken,
  signSessionToken,
  verifySignedSessionToken,
} from './crypto.ts';
import {
  DatabaseConnectionError,
  dbGet,
  dbRun,
  INACTIVITY_TIMEOUT_MS,
  IS_PRODUCTION,
  IS_VERCEL,
  SESSION_MAX_TTL_MS,
} from './db.ts';
import { StorageConnectionError } from './storage.ts';

export const SESSION_COOKIE_NAME = 'vault_session';
export const MAX_LOGIN_FAILURES = 10;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export interface AuthUser {
  id: string;
  fullName: string;
  storageQuotaBytes: number;
  themePreference: 'light' | 'dark';
  createdAt: string;
}

export interface UserRow {
  id: string;
  email: string;
  full_name: string;
  password_hash: string;
  storage_quota_bytes: number | string;
  theme_preference: string;
  created_at: string;
}

export interface ApiRequest extends IncomingMessage {
  method?: string;
  headers: IncomingMessage['headers'];
  cookies?: Record<string, string | undefined>;
  query?: Record<string, string | string[] | undefined>;
  params?: Record<string, string | undefined>;
  body?: unknown;
  ip?: string;
}

export interface ApiResponse extends ServerResponse {
  status: (code: number) => ApiResponse;
  json: (body: unknown) => unknown;
  send: (body: unknown) => unknown;
  setHeader: (name: string, value: string | number | readonly string[]) => this;
}

export function setSecurityHeaders(res: ApiResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
}

export function sendApiError(res: ApiResponse, err: unknown, fallbackMessage: string): void {
  if (
    err instanceof DatabaseConnectionError ||
    err instanceof EncryptionConfigError ||
    err instanceof StorageConnectionError
  ) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error(fallbackMessage, err instanceof Error ? err.message : err);
  res.status(500).json({ error: fallbackMessage });
}

export function getParam(req: ApiRequest, key: string): string {
  const fromParams = req.params?.[key];
  if (typeof fromParams === 'string' && fromParams.trim()) {
    return fromParams.trim();
  }
  const fromQuery = req.query?.[key];
  if (typeof fromQuery === 'string' && fromQuery.trim()) {
    return fromQuery.trim();
  }
  if (Array.isArray(fromQuery) && typeof fromQuery[0] === 'string') {
    return fromQuery[0].trim();
  }
  return '';
}

export function getQueryString(req: ApiRequest, key: string): string {
  const value = req.query?.[key];
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return '';
}

export function isHttpsRequest(req: ApiRequest): boolean {
  if (IS_PRODUCTION) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') {
    return true;
  }
  const socket = req.socket as { encrypted?: boolean } | undefined;
  return Boolean(socket?.encrypted);
}

export function readCookieToken(req: ApiRequest): string | null {
  const fromParsed = req.cookies?.[SESSION_COOKIE_NAME];
  if (typeof fromParsed === 'string' && fromParsed.trim()) {
    return fromParsed.trim();
  }
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader !== 'string' || !cookieHeader) {
    return null;
  }
  const pairs = cookieHeader.split(';');
  for (const part of pairs) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name === SESSION_COOKIE_NAME) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return null;
}

function formatSessionCookie(req: ApiRequest, value: string, maxAgeSec: number): string {
  const secure = isHttpsRequest(req);
  const usePartitionedNone = secure && !IS_VERCEL;
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    usePartitionedNone ? 'SameSite=None' : 'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) {
    parts.push('Secure');
  }
  if (usePartitionedNone) {
    parts.push('Partitioned');
  }
  return parts.join('; ');
}

export function setSessionCookie(req: ApiRequest, res: ApiResponse, rawToken: string): void {
  const signed = signSessionToken(rawToken);
  const maxAgeSec = Math.floor(SESSION_MAX_TTL_MS / 1000);
  res.setHeader('Set-Cookie', formatSessionCookie(req, encodeURIComponent(signed), maxAgeSec));
}

export function clearSessionCookie(req: ApiRequest, res: ApiResponse): void {
  res.setHeader('Set-Cookie', formatSessionCookie(req, '', 0));
}

export function verifySameOriginMutation(req: ApiRequest): boolean {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  const host = (req.headers['x-forwarded-host'] || req.headers.host || '')
    .toString()
    .split(',')[0]
    .trim();

  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (origin) {
    if (!host) return false;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }

  const referer = typeof req.headers.referer === 'string' ? req.headers.referer.trim() : '';
  if (referer) {
    if (!host) return false;
    try {
      return new URL(referer).host === host;
    } catch {
      return false;
    }
  }

  return req.headers['x-requested-with'] === 'CipherVault';
}

export async function createSession(userId: string): Promise<{ rawToken: string; tokenHash: string }> {
  assertSecurityConfigReady();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_MAX_TTL_MS);
  const nowIso = now.toISOString();

  await dbRun(
    `INSERT INTO sessions (token_hash, user_id, expires_at, last_activity_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [tokenHash, userId, expiresAt.toISOString(), nowIso, nowIso]
  );

  return { rawToken, tokenHash };
}

export interface AuthContext {
  user: AuthUser;
  sessionTokenHash: string;
}

export async function authenticateRequest(
  req: ApiRequest,
  res: ApiResponse
): Promise<AuthContext | null> {
  assertSecurityConfigReady();

  if (!verifySameOriginMutation(req)) {
    res.status(403).json({ error: 'Cross-origin request rejected.' });
    return null;
  }

  const cookieVal = readCookieToken(req);
  if (!cookieVal) {
    res.status(401).json({ error: 'Vault is locked. Please enter your password to continue.' });
    return null;
  }

  const rawToken = verifySignedSessionToken(cookieVal);
  if (!rawToken) {
    clearSessionCookie(req, res);
    res.status(401).json({ error: 'Invalid session. Please unlock your vault again.' });
    return null;
  }

  const tokenHash = hashSessionToken(rawToken);
  const row = await dbGet<{
    id: string;
    full_name: string;
    storage_quota_bytes: number | string;
    theme_preference: string;
    created_at: string;
    expires_at: string;
    last_activity_at: string;
  }>(
    `SELECT u.id, u.full_name, u.storage_quota_bytes, u.theme_preference, u.created_at,
            s.expires_at, s.last_activity_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    [tokenHash]
  );

  if (!row) {
    clearSessionCookie(req, res);
    res.status(401).json({ error: 'Session expired or locked. Please unlock your vault again.' });
    return null;
  }

  const nowMs = Date.now();
  const expiresMs = Date.parse(row.expires_at);
  const lastActivityMs = Date.parse(row.last_activity_at || row.created_at);

  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    await dbRun('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]);
    clearSessionCookie(req, res);
    res.status(401).json({
      error: 'Session expired. Please unlock your vault again.',
      code: 'SESSION_EXPIRED',
    });
    return null;
  }

  if (!Number.isFinite(lastActivityMs) || nowMs - lastActivityMs > INACTIVITY_TIMEOUT_MS) {
    await dbRun('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]);
    clearSessionCookie(req, res);
    res.status(401).json({
      error: 'Vault automatically locked after 15 minutes of inactivity.',
      code: 'SESSION_EXPIRED',
    });
    return null;
  }

  const nowIso = new Date(nowMs).toISOString();
  await dbRun('UPDATE sessions SET last_activity_at = ? WHERE token_hash = ?', [nowIso, tokenHash]);

  return {
    sessionTokenHash: tokenHash,
    user: {
      id: row.id,
      fullName: row.full_name,
      storageQuotaBytes: Number(row.storage_quota_bytes),
      themePreference: row.theme_preference === 'light' ? 'light' : 'dark',
      createdAt: row.created_at,
    },
  };
}

export function getClientKey(req: ApiRequest): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim().slice(0, 128);
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim().slice(0, 128);
  }
  return (req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 128);
}

export async function isLoginRateLimited(clientKey: string): Promise<boolean> {
  const row = await dbGet<{ fail_count: number; reset_at: string }>(
    'SELECT fail_count, reset_at FROM auth_rate_limits WHERE client_key = ?',
    [clientKey]
  );
  if (!row) return false;
  const resetMs = Date.parse(row.reset_at);
  if (!Number.isFinite(resetMs) || Date.now() > resetMs) {
    await dbRun('DELETE FROM auth_rate_limits WHERE client_key = ?', [clientKey]);
    return false;
  }
  return Number(row.fail_count) >= MAX_LOGIN_FAILURES;
}

export async function recordLoginFailure(clientKey: string): Promise<void> {
  const now = Date.now();
  const nextResetIso = new Date(now + LOGIN_WINDOW_MS).toISOString();
  const existing = await dbGet<{ fail_count: number; reset_at: string }>(
    'SELECT fail_count, reset_at FROM auth_rate_limits WHERE client_key = ?',
    [clientKey]
  );

  if (!existing || Date.parse(existing.reset_at) <= now) {
    await dbRun(
      `INSERT INTO auth_rate_limits (client_key, fail_count, reset_at)
       VALUES (?, 1, ?)
       ON CONFLICT(client_key) DO UPDATE SET
         fail_count = excluded.fail_count,
         reset_at = excluded.reset_at`,
      [clientKey, nextResetIso]
    );
  } else {
    await dbRun('UPDATE auth_rate_limits SET fail_count = fail_count + 1 WHERE client_key = ?', [
      clientKey,
    ]);
  }
}

export async function clearLoginFailures(clientKey: string): Promise<void> {
  await dbRun('DELETE FROM auth_rate_limits WHERE client_key = ?', [clientKey]);
}

export async function getVaultOwner(): Promise<UserRow | undefined> {
  return dbGet<UserRow>(
    `SELECT u.id, u.email, u.full_name, u.password_hash, u.storage_quota_bytes, u.theme_preference, u.created_at
     FROM users u
     ORDER BY (SELECT COUNT(*) FROM documents d WHERE d.user_id = u.id) DESC, u.created_at ASC
     LIMIT 1`
  );
}

export function serializeUser(row: UserRow): AuthUser {
  return {
    id: row.id,
    fullName: row.full_name,
    storageQuotaBytes: Number(row.storage_quota_bytes),
    themePreference: row.theme_preference === 'light' ? 'light' : 'dark',
    createdAt: row.created_at,
  };
}
