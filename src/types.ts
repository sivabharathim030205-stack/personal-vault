import type { DetectedDocumentType, ExtractedField } from '../shared/ocrParser';

export type { DetectedDocumentType, ExtractedField };

export type ThemeMode = 'light' | 'dark';

export interface User {
  id: string;
  email: string;
  fullName: string;
  storageQuotaBytes: number;
  themePreference: ThemeMode;
  createdAt: string;
}

export interface FolderItem {
  id: string;
  name: string;
  color: string;
  createdAt: string;
  documentCount: number;
  totalBytes: number;
}

export type FileGroup = 'pdf' | 'image' | 'office' | 'text';

export interface DocumentItem {
  id: string;
  folderId: string | null;
  folderName: string | null;
  category: string;
  originalName: string;
  mimeType: string;
  extension: string;
  fileGroup: FileGroup;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentStats {
  totalDocuments: number;
  totalBytes: number;
  quotaBytes: number;
  categoryCounts: Record<string, number>;
  typeCounts: Record<string, number>;
}

export interface DocumentOcrRecord {
  documentId: string;
  rawText: string;
  fields: ExtractedField[];
  detectedType: DetectedDocumentType;
  engine: string;
  pageCount: number;
  createdAt: string;
  updatedAt: string;
}

export type FileTypeFilter = 'all' | 'pdf' | 'image' | 'office' | 'text';
export type SortOption = 'newest' | 'oldest' | 'name' | 'size';
export type ActiveView = 'overview' | 'documents' | 'folders' | 'profile' | 'settings';

export const DOCUMENT_CATEGORIES = [
  'Identity',
  'Financial',
  'Medical',
  'Work',
  'Legal',
  'Personal',
  'Other',
] as const;

export const FOLDER_COLORS = [
  { id: 'indigo', label: 'Indigo', dotClass: 'bg-indigo-500' },
  { id: 'blue', label: 'Blue', dotClass: 'bg-blue-500' },
  { id: 'violet', label: 'Violet', dotClass: 'bg-violet-500' },
  { id: 'slate', label: 'Slate', dotClass: 'bg-slate-500' },
  { id: 'emerald', label: 'Emerald', dotClass: 'bg-emerald-500' },
  { id: 'amber', label: 'Amber', dotClass: 'bg-amber-500' },
] as const;
