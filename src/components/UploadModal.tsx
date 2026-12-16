import { FileText, Loader2, Trash2, UploadCloud, X } from 'lucide-react';
import React, { useRef, useState } from 'react';
import { uploadDocuments } from '../api/client';
import { DOCUMENT_CATEGORIES, type DocumentItem, type FolderItem } from '../types';
import { formatBytes } from '../utils/format';

interface UploadModalProps {
  isOpen: boolean;
  folders: FolderItem[];
  initialFiles?: File[];
  defaultFolderId?: string | null;
  onClose: () => void;
  onUploaded: (docs: DocumentItem[]) => void;
}

const ACCEPTED_TYPES =
  '.pdf,.jpg,.jpeg,.png,.webp,.gif,.docx,.doc,.xlsx,.xls,.pptx,.csv,.txt,.md';

export const UploadModal: React.FC<UploadModalProps> = ({
  isOpen,
  folders,
  initialFiles = [],
  defaultFolderId = null,
  onClose,
  onUploaded,
}) => {
  const [files, setFiles] = useState<File[]>(initialFiles);
  const [folderId, setFolderId] = useState<string>(defaultFolderId ?? '');
  const [category, setCategory] = useState<string>('Personal');
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (isOpen) {
      setFiles(initialFiles);
      setFolderId(defaultFolderId ?? '');
      setError(null);
    }
  }, [isOpen, initialFiles, defaultFolderId]);

  if (!isOpen) return null;

  const appendFiles = (incoming: FileList | File[]) => {
    const arr = Array.from(incoming);
    setError(null);
    setFiles((prev) => {
      const merged = [...prev, ...arr];
      if (merged.length > 10) {
        setError('You can upload up to 10 files at once.');
        return merged.slice(0, 10);
      }
      return merged;
    });
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files?.length) {
      appendFiles(e.dataTransfer.files);
    }
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (files.length === 0) {
      setError('Please select at least one document.');
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const created = await uploadDocuments(files, {
        folderId: folderId || null,
        category,
      });
      onUploaded(created);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 backdrop-blur-xs p-4">
      <div className="w-full max-w-xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl animate-vault-in">
        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-6 py-4">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
              Upload & Encrypt Documents
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              PDF, JPG, PNG, DOCX, XLSX, PPTX, CSV, TXT up to 25 MB each.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={uploading}
            aria-label="Close upload dialog"
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleUpload} className="p-6 space-y-5">
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-sm text-rose-700 dark:text-rose-300"
            >
              {error}
            </div>
          )}

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            onClick={() => inputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                inputRef.current?.click();
              }
            }}
            className={`flex flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-8 text-center transition-colors cursor-pointer ${
              dragging
                ? 'border-indigo-500 bg-indigo-500/10'
                : 'border-slate-300 dark:border-slate-700 hover:border-indigo-400 dark:hover:border-indigo-500/70 bg-slate-50/70 dark:bg-slate-950/40'
            }`}
          >
            <UploadCloud className="h-8 w-8 text-indigo-500" />
            <p className="mt-2.5 text-sm font-medium text-slate-800 dark:text-slate-200">
              Drag and drop files here, or browse your device
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Encrypted immediately using AES-256-GCM before storage
            </p>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept={ACCEPTED_TYPES}
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  appendFiles(e.target.files);
                }
                e.target.value = '';
              }}
            />
          </div>

          {files.length > 0 && (
            <div className="max-h-44 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800 rounded-lg border border-slate-200 dark:border-slate-800">
              {files.map((file, idx) => (
                <div
                  key={`${file.name}-${file.size}-${idx}`}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <FileText className="h-4 w-4 shrink-0 text-indigo-500" />
                    <span className="truncate font-medium text-slate-800 dark:text-slate-200">
                      {file.name}
                    </span>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <span className="font-mono text-xs text-slate-500 tabular-nums">
                      {formatBytes(file.size)}
                    </span>
                    <button
                      type="button"
                      onClick={() => setFiles((prev) => prev.filter((_, i) => i !== idx))}
                      aria-label={`Remove ${file.name}`}
                      className="rounded p-1 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="upload-folder"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Destination Folder
              </label>
              <select
                id="upload-folder"
                value={folderId}
                onChange={(e) => setFolderId(e.target.value)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                <option value="">Unfiled</option>
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folder.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="upload-category"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Category
              </label>
              <select
                id="upload-category"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                {DOCUMENT_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 border-t border-slate-200 dark:border-slate-800 pt-4">
            <button
              type="button"
              onClick={onClose}
              disabled={uploading}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-sm font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={uploading || files.length === 0}
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
            >
              {uploading && <Loader2 className="h-4 w-4 animate-spin" />}
              {uploading
                ? 'Encrypting & Uploading...'
                : `Encrypt & Upload${files.length > 0 ? ` (${files.length})` : ''}`}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
