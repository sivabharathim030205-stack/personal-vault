import type {
  DocumentItem,
  DocumentOcrRecord,
  DocumentStats,
  ExtractedField,
  FileTypeFilter,
  FolderItem,
  SortOption,
  ThemeMode,
  User,
} from '../types';

export const SESSION_EXPIRED_EVENT = 'ciphervault:session-expired';

const PUBLIC_AUTH_PATHS = new Set([
  '/api/auth/status',
  '/api/auth/setup',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/session',
  '/api/auth/me',
]);

function buildApiUrl(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

function buildHeaders(initHeaders?: HeadersInit, isFormData = false): Headers {
  const headers = new Headers(initHeaders);
  headers.set('X-Requested-With', 'CipherVault');
  if (!isFormData && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return headers;
}

async function parseErrorMessage(res: Response): Promise<string> {
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      const payload = await res.json();
      if (payload && typeof payload.error === 'string' && payload.error.trim()) {
        return payload.error;
      }
    } catch {
      // fall through
    }
  }

  if (res.status === 413) {
    return 'File upload exceeds the 4.5 MB serverless request payload limit. Upload smaller files or one file at a time.';
  }

  return `Request failed (${res.status} ${res.statusText || 'Error'})`.trim();
}

async function performFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const isFormData = init.body instanceof FormData;
  const headers = buildHeaders(init.headers, isFormData);
  const targetUrl = buildApiUrl(path);

  let res: Response;
  try {
    res = await fetch(targetUrl, {
      ...init,
      headers,
      credentials: 'same-origin',
    });
  } catch {
    throw new Error('Unable to reach CipherVault API. Please check your connection and try again.');
  }

  if (!res.ok) {
    const message = await parseErrorMessage(res);
    if (res.status === 401 && !PUBLIC_AUTH_PATHS.has(path) && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { detail: { message } }));
    }
    throw new Error(message);
  }

  return res;
}

async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await performFetch(path, init);

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error('Received an unexpected non-JSON response from the server.');
  }

  return (await res.json()) as T;
}

export async function getAuthStatus(): Promise<{ initialized: boolean; requiresSetup: boolean }> {
  return apiRequest<{ initialized: boolean; requiresSetup: boolean }>('/api/auth/status');
}

export async function getSession(): Promise<{ user: User; inactivityTimeoutMs: number } | null> {
  try {
    const res = await apiRequest<{ authenticated: boolean; user: User; inactivityTimeoutMs: number }>(
      '/api/auth/session'
    );
    if (!res.authenticated || !res.user) {
      return null;
    }
    return {
      user: res.user,
      inactivityTimeoutMs: res.inactivityTimeoutMs ?? 15 * 60 * 1000,
    };
  } catch {
    return null;
  }
}

export async function setupVaultPassword(
  password: string,
  confirmPassword: string
): Promise<{ ok: boolean; message: string }> {
  return apiRequest<{ ok: boolean; message: string }>('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ password, confirmPassword }),
  });
}

export async function loginAccount(
  password: string
): Promise<{ user: User; inactivityTimeoutMs: number }> {
  const res = await apiRequest<{ user: User; inactivityTimeoutMs?: number }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
  return {
    user: res.user,
    inactivityTimeoutMs: res.inactivityTimeoutMs ?? 15 * 60 * 1000,
  };
}

export async function logoutAccount(): Promise<void> {
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
  } catch {
    // ignore network errors when locking locally
  }
}

export async function updateProfile(payload: {
  fullName?: string;
  themePreference?: ThemeMode;
}): Promise<User> {
  const res = await apiRequest<{ user: User }>('/api/auth/profile', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  return res.user;
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await apiRequest('/api/auth/password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

export async function fetchFolders(): Promise<FolderItem[]> {
  const res = await apiRequest<{ folders: FolderItem[] }>('/api/folders');
  return res.folders;
}

export async function createFolder(name: string, color: string): Promise<FolderItem> {
  const res = await apiRequest<{ folder: FolderItem }>('/api/folders', {
    method: 'POST',
    body: JSON.stringify({ name, color }),
  });
  return res.folder;
}

export async function updateFolder(
  id: string,
  payload: { name?: string; color?: string }
): Promise<FolderItem> {
  const res = await apiRequest<{ folder: FolderItem }>(`/api/folders/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  return res.folder;
}

export async function deleteFolder(id: string): Promise<void> {
  await apiRequest(`/api/folders/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function fetchDocuments(params: {
  q?: string;
  type?: FileTypeFilter;
  folderId?: string;
  category?: string;
  sort?: SortOption;
}): Promise<{ documents: DocumentItem[]; stats: DocumentStats }> {
  const search = new URLSearchParams();
  if (params.q) search.set('q', params.q);
  if (params.type && params.type !== 'all') search.set('type', params.type);
  if (params.folderId && params.folderId !== 'all') search.set('folderId', params.folderId);
  if (params.category && params.category !== 'all') search.set('category', params.category);
  if (params.sort) search.set('sort', params.sort);
  const qs = search.toString();
  return apiRequest<{ documents: DocumentItem[]; stats: DocumentStats }>(
    `/api/documents${qs ? `?${qs}` : ''}`
  );
}

export async function uploadDocuments(
  files: File[],
  options: { folderId?: string | null; category: string }
): Promise<DocumentItem[]> {
  const form = new FormData();
  for (const file of files) {
    form.append('files', file);
  }
  if (options.folderId) {
    form.append('folderId', options.folderId);
  }
  form.append('category', options.category);

  const res = await apiRequest<{ documents: DocumentItem[] }>('/api/documents/upload', {
    method: 'POST',
    body: form,
  });
  return res.documents;
}

export async function updateDocument(
  id: string,
  payload: { originalName?: string; folderId?: string | null; category?: string }
): Promise<DocumentItem> {
  const res = await apiRequest<{ document: DocumentItem }>(
    `/api/documents/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  );
  return res.document;
}

export async function deleteDocument(id: string): Promise<void> {
  await apiRequest(`/api/documents/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function fetchDocumentBlob(id: string, download = false): Promise<Blob> {
  const res = await performFetch(
    `/api/documents/${encodeURIComponent(id)}/content${download ? '?download=1' : ''}`
  );
  return await res.blob();
}

export async function fetchDocumentOcr(
  id: string
): Promise<{ exists: boolean; ocr: DocumentOcrRecord | null }> {
  return apiRequest<{ exists: boolean; ocr: DocumentOcrRecord | null }>(
    `/api/documents/${encodeURIComponent(id)}/ocr`
  );
}

export async function saveDocumentOcr(
  id: string,
  payload: { rawText: string; engine: string; pageCount: number }
): Promise<DocumentOcrRecord> {
  const res = await apiRequest<{ ocr: DocumentOcrRecord }>(
    `/api/documents/${encodeURIComponent(id)}/ocr`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  return res.ocr;
}

export async function updateDocumentOcr(
  id: string,
  payload: { rawText: string; fields?: ExtractedField[]; reparse?: boolean }
): Promise<DocumentOcrRecord> {
  const res = await apiRequest<{ ocr: DocumentOcrRecord }>(
    `/api/documents/${encodeURIComponent(id)}/ocr`,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    }
  );
  return res.ocr;
}

export async function deleteDocumentOcr(id: string): Promise<void> {
  await apiRequest(`/api/documents/${encodeURIComponent(id)}/ocr`, {
    method: 'DELETE',
  });
}
