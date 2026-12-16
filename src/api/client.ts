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

let memoryAuthToken: string | null = null;

export function setMemoryToken(token: string | null): void {
  memoryAuthToken = token;
}

async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('X-Requested-With', 'CipherVault');
  if (memoryAuthToken) {
    headers.set('Authorization', `Bearer ${memoryAuthToken}`);
  }
  if (!(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, {
    ...init,
    headers,
    credentials: 'include',
  });

  if (!res.ok) {
    let errMsg = `Request failed (${res.status})`;
    try {
      const payload = await res.json();
      if (payload && typeof payload.error === 'string') {
        errMsg = payload.error;
      }
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(errMsg);
  }

  return (await res.json()) as T;
}

export async function getCurrentUser(): Promise<User | null> {
  try {
    const res = await apiRequest<{ user: User }>('/api/auth/me');
    return res.user;
  } catch {
    return null;
  }
}

export async function loginAccount(email: string, password: string): Promise<User> {
  const res = await apiRequest<{ user: User; token: string }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  setMemoryToken(res.token);
  return res.user;
}

export async function registerAccount(
  fullName: string,
  email: string,
  password: string
): Promise<User> {
  const res = await apiRequest<{ user: User; token: string }>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ fullName, email, password }),
  });
  setMemoryToken(res.token);
  return res.user;
}

export async function logoutAccount(): Promise<void> {
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
  } finally {
    setMemoryToken(null);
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
  const headers = new Headers();
  headers.set('X-Requested-With', 'CipherVault');
  if (memoryAuthToken) {
    headers.set('Authorization', `Bearer ${memoryAuthToken}`);
  }
  const url = `/api/documents/${encodeURIComponent(id)}/content${download ? '?download=1' : ''}`;
  const res = await fetch(url, {
    headers,
    credentials: 'include',
  });
  if (!res.ok) {
    let errMsg = `Unable to load document (${res.status})`;
    try {
      const payload = await res.json();
      if (payload && typeof payload.error === 'string') {
        errMsg = payload.error;
      }
    } catch {
      // ignore
    }
    throw new Error(errMsg);
  }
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
