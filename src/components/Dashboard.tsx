import {
  Check,
  Download,
  Eye,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  LayoutGrid,
  List,
  Lock,
  LogOut,
  Menu,
  Moon,
  Pencil,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Trash2,
  UploadCloud,
  User as UserIcon,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';
import {
  changePassword,
  createFolder,
  deleteDocument,
  deleteFolder,
  fetchDocumentBlob,
  fetchDocuments,
  fetchFolders,
  updateFolder,
  updateProfile,
} from '../api/client';
import {
  DOCUMENT_CATEGORIES,
  FOLDER_COLORS,
  type ActiveView,
  type DocumentItem,
  type DocumentStats,
  type FileGroup,
  type FileTypeFilter,
  type FolderItem,
  type SortOption,
  type ThemeMode,
  type User,
} from '../types';
import { formatBytes, formatDate, getInitials } from '../utils/format';
import { ConfirmDeleteModal } from './ConfirmDeleteModal';
import { EditDocumentModal } from './EditDocumentModal';
import { PreviewModal } from './PreviewModal';
import { PWAInstallButton } from './PWAInstallButton';
import { UploadModal } from './UploadModal';

interface DashboardProps {
  user: User;
  theme: ThemeMode;
  onToggleTheme: (next?: ThemeMode) => void;
  onUserUpdated: (user: User) => void;
  onLogout: () => void;
}

const FILE_TYPE_TABS: Array<{ id: FileTypeFilter; label: string }> = [
  { id: 'all', label: 'All Files' },
  { id: 'pdf', label: 'PDF' },
  { id: 'image', label: 'Images' },
  { id: 'office', label: 'Office' },
  { id: 'text', label: 'Text' },
];

function FileTypeIcon({ group, className = 'h-5 w-5' }: { group: FileGroup; className?: string }) {
  switch (group) {
    case 'pdf':
      return <FileText className={`${className} text-indigo-500`} />;
    case 'image':
      return <FileImage className={`${className} text-blue-500`} />;
    case 'office':
      return <FileSpreadsheet className={`${className} text-violet-500`} />;
    case 'text':
      return <FileCode2 className={`${className} text-slate-500 dark:text-slate-400`} />;
  }
}

function getFolderColorDot(color: string): string {
  return FOLDER_COLORS.find((c) => c.id === color)?.dotClass ?? 'bg-indigo-500';
}

export const Dashboard: React.FC<DashboardProps> = ({
  user,
  theme,
  onToggleTheme,
  onUserUpdated,
  onLogout,
}) => {
  const [activeView, setActiveView] = useState<ActiveView>('overview');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  // Documents & folders state
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [stats, setStats] = useState<DocumentStats>({
    totalDocuments: 0,
    totalBytes: 0,
    quotaBytes: user.storageQuotaBytes,
    categoryCounts: {},
    typeCounts: { all: 0, pdf: 0, image: 0, office: 0, text: 0 },
  });
  const [loadingDocs, setLoadingDocs] = useState(true);
  const [docsError, setDocsError] = useState<string | null>(null);

  // Filter & display state
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<FileTypeFilter>('all');
  const [folderFilter, setFolderFilter] = useState<string>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [sortOption, setSortOption] = useState<SortOption>('newest');
  const [viewLayout, setViewLayout] = useState<'grid' | 'table'>('grid');

  // Modals & action feedback
  const [uploadOpen, setUploadOpen] = useState(false);
  const [droppedFiles, setDroppedFiles] = useState<File[]>([]);
  const [dropZoneActive, setDropZoneActive] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<DocumentItem | null>(null);
  const [editingDoc, setEditingDoc] = useState<DocumentItem | null>(null);
  const [deletingDoc, setDeletingDoc] = useState<DocumentItem | null>(null);
  const [deletingFolder, setDeletingFolder] = useState<FolderItem | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [avatarFailed, setAvatarFailed] = useState(false);

  // Folder creation & editing
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderColor, setNewFolderColor] = useState('indigo');
  const [folderActionLoading, setFolderActionLoading] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renamingFolderName, setRenamingFolderName] = useState('');

  // Profile & security forms
  const [profileName, setProfileName] = useState(user.fullName);
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState<string | null>(null);

  useEffect(() => {
    setProfileName(user.fullName);
  }, [user.fullName]);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    window.setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? null : prev));
    }, 3500);
  }, []);

  const loadWorkspaceData = useCallback(async () => {
    setLoadingDocs(true);
    setDocsError(null);
    try {
      const [docsRes, foldersList] = await Promise.all([
        fetchDocuments({
          q: searchQuery,
          type: typeFilter,
          folderId: folderFilter,
          category: categoryFilter,
          sort: sortOption,
        }),
        fetchFolders(),
      ]);
      setDocuments(docsRes.documents);
      setStats(docsRes.stats);
      setFolders(foldersList);
    } catch (err) {
      setDocsError(err instanceof Error ? err.message : 'Unable to load vault contents.');
    } finally {
      setLoadingDocs(false);
    }
  }, [searchQuery, typeFilter, folderFilter, categoryFilter, sortOption]);

  useEffect(() => {
    loadWorkspaceData();
  }, [loadWorkspaceData]);

  const handleDownload = async (doc: DocumentItem) => {
    try {
      const blob = await fetchDocumentBlob(doc.id, true);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = doc.originalName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setDocsError(err instanceof Error ? err.message : 'Failed to download document.');
    }
  };

  const handleConfirmDeleteDocument = async () => {
    if (!deletingDoc) return;
    setDeleteLoading(true);
    try {
      await deleteDocument(deletingDoc.id);
      setDeletingDoc(null);
      showToast(`Deleted "${deletingDoc.originalName}".`);
      await loadWorkspaceData();
    } catch (err) {
      setDocsError(err instanceof Error ? err.message : 'Unable to delete document.');
    } finally {
      setDeleteLoading(false);
    }
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) {
      setFolderError('Enter a folder name.');
      return;
    }
    setFolderActionLoading(true);
    setFolderError(null);
    try {
      await createFolder(newFolderName.trim(), newFolderColor);
      setNewFolderName('');
      showToast('Folder created.');
      await loadWorkspaceData();
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : 'Unable to create folder.');
    } finally {
      setFolderActionLoading(false);
    }
  };

  const handleSaveRenameFolder = async (folderId: string) => {
    if (!renamingFolderName.trim()) return;
    setFolderActionLoading(true);
    try {
      await updateFolder(folderId, { name: renamingFolderName.trim() });
      setRenamingFolderId(null);
      showToast('Folder renamed.');
      await loadWorkspaceData();
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : 'Unable to rename folder.');
    } finally {
      setFolderActionLoading(false);
    }
  };

  const handleConfirmDeleteFolder = async () => {
    if (!deletingFolder) return;
    setDeleteLoading(true);
    try {
      await deleteFolder(deletingFolder.id);
      if (folderFilter === deletingFolder.id) {
        setFolderFilter('all');
      }
      setDeletingFolder(null);
      showToast(`Deleted folder "${deletingFolder.name}".`);
      await loadWorkspaceData();
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : 'Unable to delete folder.');
    } finally {
      setDeleteLoading(false);
    }
  };

  const handleProfileSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setProfileSaving(true);
    setProfileNotice(null);
    try {
      const updated = await updateProfile({ fullName: profileName.trim() });
      onUserUpdated(updated);
      setProfileNotice('Profile updated.');
    } catch (err) {
      setProfileNotice(err instanceof Error ? err.message : 'Failed to save profile.');
    } finally {
      setProfileSaving(false);
    }
  };

  const handleThemeSwitch = async (nextTheme: ThemeMode) => {
    onToggleTheme(nextTheme);
    try {
      const updated = await updateProfile({ themePreference: nextTheme });
      onUserUpdated(updated);
    } catch {
      // local toggle remains active even if offline
    }
  };

  const handlePasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordError(null);
    setPasswordSuccess(null);

    const hasComplexity =
      newPassword.length >= 8 &&
      newPassword.length <= 128 &&
      /[a-z]/.test(newPassword) &&
      /[A-Z]/.test(newPassword) &&
      /[\d\W_]/.test(newPassword);
    if (!hasComplexity) {
      setPasswordError(
        'New password must be 8–128 characters and include uppercase, lowercase, and a number or symbol.'
      );
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('New password and confirmation do not match.');
      return;
    }

    setPasswordSaving(true);
    try {
      await changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordSuccess('Password updated and other active sessions signed out.');
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : 'Unable to update password.');
    } finally {
      setPasswordSaving(false);
    }
  };

  const openUploadWithFiles = (files: File[] = []) => {
    setDroppedFiles(files);
    setUploadOpen(true);
  };

  const storagePercent = stats.quotaBytes > 0
    ? Math.min(100, Math.round((stats.totalBytes / stats.quotaBytes) * 100))
    : 0;

  const viewTitleMap: Record<ActiveView, string> = {
    overview: 'Overview',
    documents: 'All Documents',
    folders: 'Folders',
    profile: 'User Profile',
    settings: 'Settings',
  };

  const activeFolderObj = folders.find((f) => f.id === folderFilter);
  const recentDocuments = documents.slice(0, 6);

  const renderSidebarContent = () => (
    <div className="flex h-full flex-col justify-between p-4">
      <div className="space-y-6">
        {/* Brand */}
        <div className="flex items-center justify-between px-2 pt-1">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-xs">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <span className="font-display text-base font-bold tracking-tight text-slate-900 dark:text-white">
              CipherVault
            </span>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            aria-label="Close navigation"
            className="lg:hidden rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Main Navigation */}
        <nav aria-label="Vault navigation" className="space-y-1">
          {[
            { id: 'overview' as const, label: 'Overview', icon: LayoutGrid },
            { id: 'documents' as const, label: 'All Documents', icon: FileText },
            { id: 'folders' as const, label: 'Folders', icon: Folder },
            { id: 'profile' as const, label: 'Profile', icon: UserIcon },
            { id: 'settings' as const, label: 'Settings', icon: Settings },
          ].map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveView(item.id);
                  if (item.id === 'documents') {
                    setFolderFilter('all');
                    setCategoryFilter('all');
                  }
                  setMobileNavOpen(false);
                }}
                className={`w-full flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Categories */}
        <div>
          <p className="px-3 text-xs font-medium text-slate-500 dark:text-slate-400">
            Categories
          </p>
          <div className="mt-2 space-y-0.5">
            {DOCUMENT_CATEGORIES.map((cat) => {
              const count = stats.categoryCounts[cat] ?? 0;
              const isSelected = activeView === 'documents' && categoryFilter === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => {
                    setCategoryFilter(isSelected ? 'all' : cat);
                    setFolderFilter('all');
                    setActiveView('documents');
                    setMobileNavOpen(false);
                  }}
                  className={`w-full flex items-center justify-between rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  <span className="truncate">{cat}</span>
                  <span className="font-mono text-slate-400 dark:text-slate-500 tabular-nums">
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Storage Meter & Sign Out */}
      <div className="space-y-4 border-t border-slate-200 dark:border-slate-800 pt-4">
        <div className="px-2 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-700 dark:text-slate-300">Vault Storage</span>
            <span className="font-mono text-slate-500 dark:text-slate-400 tabular-nums">
              {storagePercent}%
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                storagePercent > 85 ? 'bg-amber-500' : 'bg-indigo-600'
              }`}
              style={{ width: `${storagePercent}%` }}
            />
          </div>
          <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
            {formatBytes(stats.totalBytes)} of {formatBytes(stats.quotaBytes)}
          </p>
        </div>

        <button
          type="button"
          onClick={onLogout}
          aria-label="Lock vault and log out"
          className="w-full flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium text-slate-600 dark:text-slate-400 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400 transition-colors cursor-pointer"
        >
          <LogOut className="h-4 w-4 shrink-0" />
          <span>Lock Vault / Logout</span>
        </button>
      </div>
    </div>
  );

  const renderDocumentCards = (list: DocumentItem[]) => (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
      {list.map((doc) => (
        <article
          key={doc.id}
          className="group flex flex-col justify-between rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 transition-colors hover:border-indigo-500/50"
        >
          <div>
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-slate-100 dark:bg-slate-800">
                  <FileTypeIcon group={doc.fileGroup} />
                </div>
                <div className="min-w-0">
                  <button
                    type="button"
                    onClick={() => setPreviewDoc(doc)}
                    className="block w-full text-left font-medium text-sm text-slate-900 dark:text-slate-100 hover:text-indigo-600 dark:hover:text-indigo-400 truncate cursor-pointer"
                    title={doc.originalName}
                  >
                    {doc.originalName}
                  </button>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
                    {doc.extension.toUpperCase()} · {formatBytes(doc.sizeBytes)} ·{' '}
                    {formatDate(doc.createdAt)}
                  </p>
                </div>
              </div>
            </div>

            <div className="mt-3 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 truncate">
              <span>{doc.category}</span>
              <span aria-hidden="true">·</span>
              <span className="truncate">{doc.folderName ?? 'Unfiled'}</span>
            </div>
          </div>

          <div className="mt-4 flex items-center justify-between border-t border-slate-100 dark:border-slate-800/80 pt-3">
            <button
              type="button"
              onClick={() => setPreviewDoc(doc)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 cursor-pointer"
            >
              <Eye className="h-3.5 w-3.5" />
              Preview
            </button>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => handleDownload(doc)}
                aria-label={`Download ${doc.originalName}`}
                title="Download"
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setEditingDoc(doc)}
                aria-label={`Organize ${doc.originalName}`}
                title="Rename or move"
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setDeletingDoc(doc)}
                aria-label={`Delete ${doc.originalName}`}
                title="Delete"
                className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </article>
      ))}
    </div>
  );

  const renderDocumentTable = (list: DocumentItem[]) => (
    <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
          <tr>
            <th className="px-4 py-3">Document Name</th>
            <th className="px-4 py-3">Folder</th>
            <th className="px-4 py-3">Category</th>
            <th className="px-4 py-3 text-right">Size</th>
            <th className="px-4 py-3 text-right">Uploaded</th>
            <th className="px-4 py-3 text-right">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
          {list.map((doc) => (
            <tr
              key={doc.id}
              className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
            >
              <td className="px-4 py-2.5 max-w-xs">
                <button
                  type="button"
                  onClick={() => setPreviewDoc(doc)}
                  className="flex items-center gap-2.5 text-left min-w-0 cursor-pointer group"
                >
                  <FileTypeIcon group={doc.fileGroup} className="h-4 w-4 shrink-0" />
                  <span className="truncate font-medium text-slate-900 dark:text-slate-100 group-hover:text-indigo-600 dark:group-hover:text-indigo-400">
                    {doc.originalName}
                  </span>
                </button>
              </td>
              <td className="px-4 py-2.5 text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">
                {doc.folderName ?? 'Unfiled'}
              </td>
              <td className="px-4 py-2.5 text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">
                {doc.category}
              </td>
              <td className="px-4 py-2.5 text-right font-mono text-xs text-slate-600 dark:text-slate-400 tabular-nums whitespace-nowrap">
                {formatBytes(doc.sizeBytes)}
              </td>
              <td className="px-4 py-2.5 text-right font-mono text-xs text-slate-600 dark:text-slate-400 tabular-nums whitespace-nowrap">
                {formatDate(doc.createdAt)}
              </td>
              <td className="px-4 py-2.5 text-right whitespace-nowrap">
                <div className="inline-flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setPreviewDoc(doc)}
                    aria-label={`Preview ${doc.originalName}`}
                    className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-indigo-600 cursor-pointer"
                  >
                    <Eye className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDownload(doc)}
                    aria-label={`Download ${doc.originalName}`}
                    className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
                  >
                    <Download className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingDoc(doc)}
                    aria-label={`Edit ${doc.originalName}`}
                    className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
                  >
                    <Pencil className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeletingDoc(doc)}
                    aria-label={`Delete ${doc.originalName}`}
                    className="rounded-md p-1.5 text-slate-500 hover:bg-rose-500/10 hover:text-rose-600 cursor-pointer"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  const renderSkeletons = () => (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
      {[1, 2, 3, 4, 5, 6].map((n) => (
        <div
          key={n}
          className="h-36 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 animate-pulse"
        >
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-lg bg-slate-200 dark:bg-slate-800" />
            <div className="flex-1 space-y-2">
              <div className="h-3.5 w-3/4 rounded bg-slate-200 dark:bg-slate-800" />
              <div className="h-2.5 w-1/2 rounded bg-slate-200 dark:bg-slate-800" />
            </div>
          </div>
        </div>
      ))}
    </div>
  );

  const renderEmptyDocuments = () => (
    <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900/60 px-6 py-14 text-center">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-500/10 text-indigo-500">
        <UploadCloud className="h-6 w-6" />
      </div>
      <h3 className="mt-4 font-display text-base font-semibold text-slate-900 dark:text-white">
        {searchQuery || typeFilter !== 'all' || folderFilter !== 'all' || categoryFilter !== 'all'
          ? 'No matching documents'
          : 'Your encrypted vault is empty'}
      </h3>
      <p className="mx-auto mt-1.5 max-w-sm text-sm text-slate-500 dark:text-slate-400">
        {searchQuery || typeFilter !== 'all' || folderFilter !== 'all' || categoryFilter !== 'all'
          ? 'Try clearing your search query or adjusting the active folder and file type filters.'
          : 'Upload PDFs, ID scans, tax records, or office documents. Every file is encrypted with AES-256-GCM before storage.'}
      </p>
      <div className="mt-5 flex items-center justify-center gap-3">
        {(searchQuery ||
          typeFilter !== 'all' ||
          folderFilter !== 'all' ||
          categoryFilter !== 'all') && (
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              setTypeFilter('all');
              setFolderFilter('all');
              setCategoryFilter('all');
            }}
            className="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-sm font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            Reset Filters
          </button>
        )}
        <button
          type="button"
          onClick={() => openUploadWithFiles([])}
          className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 cursor-pointer"
        >
          <Plus className="h-4 w-4" />
          Upload Document
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-[#090D16] text-slate-900 dark:text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70">
        <div className="sticky top-0 h-screen overflow-y-auto">{renderSidebarContent()}</div>
      </aside>

      {/* Mobile Sidebar Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-950/60"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="relative z-10 w-72 max-w-[85vw] bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 h-full overflow-y-auto">
            {renderSidebarContent()}
          </aside>
        </div>
      )}

      {/* Main Content Column */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Workspace Header */}
        <header className="sticky top-0 z-30 border-b border-slate-200 dark:border-slate-800 bg-white/90 dark:bg-[#090D16]/90 backdrop-blur-md">
          <div className="flex h-16 items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={() => setMobileNavOpen(true)}
                aria-label="Open navigation menu"
                className="lg:hidden rounded-lg p-2 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Menu className="h-5 w-5" />
              </button>
              <div className="flex items-center gap-2 text-sm whitespace-nowrap truncate">
                <span className="font-medium text-slate-500 dark:text-slate-400 hidden sm:inline">
                  CipherVault
                </span>
                <span className="text-slate-400 hidden sm:inline">/</span>
                <span className="font-display font-semibold text-slate-900 dark:text-white truncate">
                  {activeView === 'documents' && activeFolderObj
                    ? activeFolderObj.name
                    : viewTitleMap[activeView]}
                </span>
              </div>
            </div>

            {/* Search Bar */}
            <div className="flex-1 max-w-md hidden md:block">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    if (activeView !== 'documents' && activeView !== 'overview') {
                      setActiveView('documents');
                    }
                  }}
                  placeholder="Search documents by filename..."
                  aria-label="Search documents by filename"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 pl-9 pr-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                />
              </div>
            </div>

            {/* Right Controls */}
            <div className="flex items-center gap-2.5 shrink-0">
              <div className="hidden sm:block">
                <PWAInstallButton />
              </div>

              <button
                type="button"
                onClick={() => handleThemeSwitch(theme === 'dark' ? 'light' : 'dark')}
                aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </button>

              <button
                type="button"
                onClick={() => openUploadWithFiles([])}
                className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs sm:text-sm font-medium text-white hover:bg-indigo-700 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Plus className="h-4 w-4" />
                <span className="hidden sm:inline">Upload Document</span>
                <span className="sm:hidden">Upload</span>
              </button>

              <button
                type="button"
                onClick={onLogout}
                aria-label="Lock vault"
                title="Lock Vault"
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-2.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400 hover:border-rose-500/30 transition-colors cursor-pointer shrink-0"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span className="hidden md:inline">Lock Vault</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveView('profile')}
                aria-label="Open user profile"
                className="flex h-9 w-9 items-center justify-center overflow-hidden rounded-full border border-slate-200 dark:border-slate-700 bg-indigo-600 text-xs font-semibold text-white shrink-0 cursor-pointer"
              >
                {!avatarFailed ? (
                  <img
                    src="/src/assets/images/vault_default_avatar_1797400262704.jpg"
                    alt={user.fullName}
                    referrerPolicy="no-referrer"
                    onError={() => setAvatarFailed(true)}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <span>{getInitials(user.fullName)}</span>
                )}
              </button>
            </div>
          </div>

          {/* Mobile Search Bar */}
          <div className="px-4 pb-3 md:hidden">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  if (activeView !== 'documents' && activeView !== 'overview') {
                    setActiveView('documents');
                  }
                }}
                placeholder="Search documents..."
                aria-label="Search documents by filename"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 pl-9 pr-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>
        </header>

        {/* Main Viewport */}
        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-7xl w-full mx-auto space-y-6">
          {docsError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-700 dark:text-rose-300"
            >
              <span>{docsError}</span>
              <button
                type="button"
                onClick={() => setDocsError(null)}
                className="text-xs font-medium underline cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* OVERVIEW VIEW */}
          {activeView === 'overview' && (
            <div className="space-y-8 animate-vault-in">
              {/* KPI Metrics Strip */}
              <section aria-label="Vault summary metrics">
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
                      <span>Total Documents</span>
                      <FileText className="h-4 w-4 text-indigo-500" />
                    </div>
                    <p className="mt-2 font-display text-2xl font-semibold text-slate-900 dark:text-white tabular-nums">
                      {stats.totalDocuments}
                    </p>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      {stats.typeCounts.pdf ?? 0} PDF · {stats.typeCounts.image ?? 0} Images
                    </p>
                  </div>

                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
                      <span>Storage Used</span>
                      <HardDrive className="h-4 w-4 text-blue-500" />
                    </div>
                    <p className="mt-2 font-display text-2xl font-semibold text-slate-900 dark:text-white tabular-nums">
                      {formatBytes(stats.totalBytes)}
                    </p>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      {storagePercent}% of {formatBytes(stats.quotaBytes)} quota
                    </p>
                  </div>

                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
                      <span>Folders</span>
                      <FolderOpen className="h-4 w-4 text-violet-500" />
                    </div>
                    <p className="mt-2 font-display text-2xl font-semibold text-slate-900 dark:text-white tabular-nums">
                      {folders.length}
                    </p>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      Organized collections
                    </p>
                  </div>

                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
                      <span>Vault Cipher</span>
                      <Lock className="h-4 w-4 text-emerald-500" />
                    </div>
                    <p className="mt-2 font-mono text-lg font-semibold text-slate-900 dark:text-white">
                      AES-256-GCM
                    </p>
                    <p className="mt-1 text-xs text-emerald-600 dark:text-emerald-400">
                      Encrypted at rest
                    </p>
                  </div>
                </div>
              </section>

              {/* Inline Drag-and-Drop Quick Dropzone */}
              <section
                onDragOver={(e) => {
                  e.preventDefault();
                  setDropZoneActive(true);
                }}
                onDragLeave={() => setDropZoneActive(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDropZoneActive(false);
                  if (e.dataTransfer.files?.length) {
                    openUploadWithFiles(Array.from(e.dataTransfer.files));
                  }
                }}
                className={`rounded-xl border-2 border-dashed p-6 transition-colors flex flex-col sm:flex-row items-center justify-between gap-4 ${
                  dropZoneActive
                    ? 'border-indigo-500 bg-indigo-500/10'
                    : 'border-slate-300 dark:border-slate-800 bg-white dark:bg-slate-900/60'
                }`}
              >
                <div className="flex items-center gap-4">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-indigo-500/10 text-indigo-500">
                    <UploadCloud className="h-5 w-5" />
                  </div>
                  <div>
                    <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                      Drag and drop files anywhere here to encrypt
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                      Supports PDF, JPG, PNG, DOCX, XLSX, PPTX, CSV, TXT, and Markdown up to 25 MB.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => openUploadWithFiles([])}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-4 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  Select Files
                </button>
              </section>

              {/* Document Categories */}
              <section className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                    Document Categories
                  </h2>
                  <button
                    type="button"
                    onClick={() => setActiveView('folders')}
                    className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                  >
                    Manage Folders
                  </button>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
                  {DOCUMENT_CATEGORIES.map((cat) => {
                    const count = stats.categoryCounts[cat] ?? 0;
                    return (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => {
                          setCategoryFilter(cat);
                          setFolderFilter('all');
                          setActiveView('documents');
                        }}
                        className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3.5 py-3 text-left hover:border-indigo-500/50 transition-colors cursor-pointer"
                      >
                        <p className="text-xs font-medium text-slate-700 dark:text-slate-300 truncate">
                          {cat}
                        </p>
                        <p className="mt-1 font-mono text-lg font-semibold text-slate-900 dark:text-white tabular-nums">
                          {count}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Recent Documents */}
              <section className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                    Recent Documents
                  </h2>
                  {documents.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setActiveView('documents')}
                      className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      View All ({stats.totalDocuments})
                    </button>
                  )}
                </div>

                {loadingDocs
                  ? renderSkeletons()
                  : recentDocuments.length > 0
                  ? renderDocumentCards(recentDocuments)
                  : renderEmptyDocuments()}
              </section>
            </div>
          )}

          {/* ALL DOCUMENTS VIEW */}
          {activeView === 'documents' && (
            <div className="space-y-5 animate-vault-in">
              {/* Filters & Controls */}
              <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
                {/* Segmented File Type Tabs */}
                <div
                  role="tablist"
                  aria-label="Filter by file type"
                  className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-1 self-start"
                >
                  {FILE_TYPE_TABS.map((tab) => {
                    const active = typeFilter === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setTypeFilter(tab.id)}
                        className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                          active
                            ? 'bg-indigo-600 text-white'
                            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                        }`}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>

                {/* Folder, Category, Sort, Layout Switch */}
                <div className="flex flex-wrap items-center gap-2.5">
                  <select
                    aria-label="Filter by folder"
                    value={folderFilter}
                    onChange={(e) => setFolderFilter(e.target.value)}
                    className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="all">All Folders</option>
                    <option value="unfiled">Unfiled</option>
                    {folders.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="Filter by category"
                    value={categoryFilter}
                    onChange={(e) => setCategoryFilter(e.target.value)}
                    className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="all">All Categories</option>
                    {DOCUMENT_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="Sort documents"
                    value={sortOption}
                    onChange={(e) => setSortOption(e.target.value as SortOption)}
                    className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="newest">Newest First</option>
                    <option value="oldest">Oldest First</option>
                    <option value="name">Name (A–Z)</option>
                    <option value="size">Largest First</option>
                  </select>

                  <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-0.5">
                    <button
                      type="button"
                      onClick={() => setViewLayout('grid')}
                      aria-label="Grid view"
                      className={`rounded-md p-1.5 cursor-pointer ${
                        viewLayout === 'grid'
                          ? 'bg-slate-100 dark:bg-slate-800 text-indigo-600 dark:text-indigo-400'
                          : 'text-slate-500'
                      }`}
                    >
                      <LayoutGrid className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewLayout('table')}
                      aria-label="Table view"
                      className={`rounded-md p-1.5 cursor-pointer ${
                        viewLayout === 'table'
                          ? 'bg-slate-100 dark:bg-slate-800 text-indigo-600 dark:text-indigo-400'
                          : 'text-slate-500'
                      }`}
                    >
                      <List className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              </div>

              {loadingDocs
                ? renderSkeletons()
                : documents.length === 0
                ? renderEmptyDocuments()
                : viewLayout === 'grid'
                ? renderDocumentCards(documents)
                : renderDocumentTable(documents)}
            </div>
          )}

          {/* FOLDERS VIEW */}
          {activeView === 'folders' && (
            <div className="space-y-6 animate-vault-in">
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
                <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                  Create New Folder
                </h2>
                {folderError && (
                  <p className="mt-2 text-xs text-rose-600 dark:text-rose-400">{folderError}</p>
                )}
                <form
                  onSubmit={handleCreateFolder}
                  className="mt-3 flex flex-col sm:flex-row items-stretch sm:items-center gap-3"
                >
                  <input
                    type="text"
                    value={newFolderName}
                    onChange={(e) => setNewFolderName(e.target.value)}
                    placeholder="e.g., Insurance Policies"
                    className="flex-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                  />
                  <div className="flex items-center gap-2">
                    {FOLDER_COLORS.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setNewFolderColor(c.id)}
                        aria-label={`Select ${c.label} folder color`}
                        className={`h-6 w-6 rounded-full ${c.dotClass} flex items-center justify-center cursor-pointer ${
                          newFolderColor === c.id
                            ? 'ring-2 ring-offset-2 ring-indigo-500 dark:ring-offset-slate-900'
                            : 'opacity-70 hover:opacity-100'
                        }`}
                      >
                        {newFolderColor === c.id && <Check className="h-3.5 w-3.5 text-white" />}
                      </button>
                    ))}
                  </div>
                  <button
                    type="submit"
                    disabled={folderActionLoading}
                    className="inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60 cursor-pointer whitespace-nowrap"
                  >
                    <FolderPlus className="h-4 w-4" />
                    Create Folder
                  </button>
                </form>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {folders.map((folder) => {
                  const isRenaming = renamingFolderId === folder.id;
                  return (
                    <div
                      key={folder.id}
                      className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 flex flex-col justify-between gap-4"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            className={`h-3 w-3 rounded-full shrink-0 ${getFolderColorDot(
                              folder.color
                            )}`}
                          />
                          {isRenaming ? (
                            <input
                              type="text"
                              value={renamingFolderName}
                              onChange={(e) => setRenamingFolderName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  handleSaveRenameFolder(folder.id);
                                } else if (e.key === 'Escape') {
                                  setRenamingFolderId(null);
                                }
                              }}
                              autoFocus
                              className="w-full rounded border border-indigo-500 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-sm text-slate-900 dark:text-white focus:outline-none"
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setFolderFilter(folder.id);
                                setCategoryFilter('all');
                                setActiveView('documents');
                              }}
                              className="font-display text-sm font-semibold text-slate-900 dark:text-white hover:text-indigo-600 dark:hover:text-indigo-400 truncate cursor-pointer"
                            >
                              {folder.name}
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center justify-between border-t border-slate-100 dark:border-slate-800 pt-3">
                        <span className="font-mono text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                          {folder.documentCount} files · {formatBytes(folder.totalBytes)}
                        </span>
                        <div className="flex items-center gap-1">
                          {isRenaming ? (
                            <>
                              <button
                                type="button"
                                onClick={() => handleSaveRenameFolder(folder.id)}
                                className="rounded px-2 py-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/10 cursor-pointer"
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                onClick={() => setRenamingFolderId(null)}
                                className="rounded px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setRenamingFolderId(folder.id);
                                  setRenamingFolderName(folder.name);
                                }}
                                aria-label={`Rename ${folder.name}`}
                                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setDeletingFolder(folder)}
                                aria-label={`Delete ${folder.name}`}
                                className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-500/10 hover:text-rose-600 cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* PROFILE VIEW */}
          {activeView === 'profile' && (
            <div className="max-w-2xl space-y-6 animate-vault-in">
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-6">
                <div className="flex items-center gap-4">
                  <div className="h-16 w-16 overflow-hidden rounded-full border border-slate-200 dark:border-slate-700 bg-indigo-600 flex items-center justify-center text-lg font-semibold text-white shrink-0">
                    {!avatarFailed ? (
                      <img
                        src="/src/assets/images/vault_default_avatar_1797400262704.jpg"
                        alt={user.fullName}
                        referrerPolicy="no-referrer"
                        onError={() => setAvatarFailed(true)}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <span>{getInitials(user.fullName)}</span>
                    )}
                  </div>
                  <div>
                    <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">
                      {user.fullName}
                    </h2>
                    <p className="text-sm text-slate-500 dark:text-slate-400">
                      Private Single-User Vault
                    </p>
                    <p className="mt-1 text-xs text-slate-400 dark:text-slate-500 tabular-nums">
                      Vault initialized {formatDate(user.createdAt)} · {stats.totalDocuments} documents
                    </p>
                  </div>
                </div>

                <form
                  onSubmit={handleProfileSave}
                  className="space-y-4 border-t border-slate-200 dark:border-slate-800 pt-5"
                >
                  <div>
                    <label
                      htmlFor="profile-fullname"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Display Name
                    </label>
                    <input
                      id="profile-fullname"
                      type="text"
                      required
                      minLength={2}
                      value={profileName}
                      onChange={(e) => setProfileName(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>

                  {profileNotice && (
                    <p className="text-xs font-medium text-indigo-600 dark:text-indigo-400">
                      {profileNotice}
                    </p>
                  )}

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={profileSaving}
                      className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60 cursor-pointer"
                    >
                      {profileSaving ? 'Saving...' : 'Save Profile'}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}

          {/* SETTINGS VIEW */}
          {activeView === 'settings' && (
            <div className="max-w-2xl space-y-6 animate-vault-in">
              {/* Theme & App Installation */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
                <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                  Appearance & Device
                </h2>

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-t border-slate-100 dark:border-slate-800 pt-4">
                  <div>
                    <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                      Interface Theme
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Choose between light and dark workspace surfaces.
                    </p>
                  </div>
                  <div className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 p-1 self-start">
                    <button
                      type="button"
                      onClick={() => handleThemeSwitch('light')}
                      className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium cursor-pointer ${
                        theme === 'light'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      <Sun className="h-3.5 w-3.5" />
                      Light
                    </button>
                    <button
                      type="button"
                      onClick={() => handleThemeSwitch('dark')}
                      className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium cursor-pointer ${
                        theme === 'dark'
                          ? 'bg-slate-800 text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      <Moon className="h-3.5 w-3.5" />
                      Dark
                    </button>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-t border-slate-100 dark:border-slate-800 pt-4">
                  <div>
                    <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                      Install Progressive Web App
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Launch CipherVault in its own standalone window on desktop or mobile.
                    </p>
                  </div>
                  <PWAInstallButton variant="card" />
                </div>
              </div>

              {/* Password Update */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6">
                <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                  Password & Security
                </h2>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Changing your password automatically signs out all other active sessions.
                </p>

                <form onSubmit={handlePasswordChange} className="mt-5 space-y-4">
                  {passwordError && (
                    <div
                      role="alert"
                      className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300"
                    >
                      {passwordError}
                    </div>
                  )}
                  {passwordSuccess && (
                    <div
                      role="status"
                      className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300"
                    >
                      {passwordSuccess}
                    </div>
                  )}

                  <div>
                    <label
                      htmlFor="current-pw"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Current Password
                    </label>
                    <input
                      id="current-pw"
                      type="password"
                      required
                      value={currentPassword}
                      onChange={(e) => setCurrentPassword(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label
                        htmlFor="new-pw"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                      >
                        New Password
                      </label>
                      <input
                        id="new-pw"
                        type="password"
                        required
                        minLength={8}
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="confirm-pw"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                      >
                        Confirm New Password
                      </label>
                      <input
                        id="confirm-pw"
                        type="password"
                        required
                        minLength={8}
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                      />
                    </div>
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={passwordSaving}
                      className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60 cursor-pointer"
                    >
                      {passwordSaving ? 'Updating...' : 'Update Password'}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Modals */}
      <UploadModal
        isOpen={uploadOpen}
        folders={folders}
        initialFiles={droppedFiles}
        defaultFolderId={folderFilter !== 'all' && folderFilter !== 'unfiled' ? folderFilter : null}
        onClose={() => {
          setUploadOpen(false);
          setDroppedFiles([]);
        }}
        onUploaded={(created) => {
          showToast(`Encrypted and stored ${created.length} file${created.length === 1 ? '' : 's'}.`);
          loadWorkspaceData();
        }}
      />

      <PreviewModal
        document={previewDoc}
        onClose={() => setPreviewDoc(null)}
        onDownload={handleDownload}
      />

      <EditDocumentModal
        document={editingDoc}
        folders={folders}
        onClose={() => setEditingDoc(null)}
        onUpdated={() => {
          showToast('Document details updated.');
          loadWorkspaceData();
        }}
      />

      <ConfirmDeleteModal
        isOpen={!!deletingDoc}
        title="Delete Encrypted Document"
        description={
          deletingDoc
            ? `Are you sure you want to permanently erase "${deletingDoc.originalName}"? This action cannot be undone.`
            : ''
        }
        loading={deleteLoading}
        onCancel={() => setDeletingDoc(null)}
        onConfirm={handleConfirmDeleteDocument}
      />

      <ConfirmDeleteModal
        isOpen={!!deletingFolder}
        title="Delete Folder"
        description={
          deletingFolder
            ? `Delete folder "${deletingFolder.name}"? Documents inside will remain safely in your vault under Unfiled.`
            : ''
        }
        loading={deleteLoading}
        onCancel={() => setDeletingFolder(null)}
        onConfirm={handleConfirmDeleteFolder}
      />

      {toastMessage && (
        <div
          role="status"
          className="fixed bottom-4 right-4 z-50 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-2.5 text-sm font-medium text-slate-900 dark:text-slate-100 shadow-xl animate-vault-in"
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
};
