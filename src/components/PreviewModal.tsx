import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Loader2,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ScanText,
  ShieldCheck,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  deleteDocumentOcr,
  fetchDocumentBlob,
  fetchDocumentOcr,
  saveDocumentOcr,
  updateDocumentOcr,
} from '../api/client';
import type {
  DetectedDocumentType,
  DocumentItem,
  DocumentOcrRecord,
  ExtractedField,
} from '../types';
import { formatBytes, formatDateTime } from '../utils/format';
import {
  extractPdfAndOcr,
  renderDocxAndExtractText,
  runOcrOnImageBlob,
  type OcrProgressUpdate,
} from '../utils/ocrEngine';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

interface PreviewModalProps {
  document: DocumentItem | null;
  onClose: () => void;
  onDownload: (doc: DocumentItem) => void;
}

type PreviewTab = 'preview' | 'info' | 'text';

const DOC_TYPE_LABELS: Record<DetectedDocumentType, string> = {
  aadhaar: 'Aadhaar Card',
  pan: 'PAN Card',
  certificate: 'Certificate / Academic',
  general: 'General Document',
};

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const ta = window.document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    window.document.body.appendChild(ta);
    ta.select();
    const ok = window.document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export const PreviewModal: React.FC<PreviewModalProps> = ({
  document,
  onClose,
  onDownload,
}) => {
  // Decrypted asset state
  const [blobData, setBlobData] = useState<Blob | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [docxHtml, setDocxHtml] = useState<string | null>(null);
  const [textPreview, setTextPreview] = useState<string | null>(null);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);

  // Viewer controls
  const [activeTab, setActiveTab] = useState<PreviewTab>('preview');
  const [desktopRightTab, setDesktopRightTab] = useState<'info' | 'text'>('info');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [fitMode, setFitMode] = useState<'width' | 'manual'>('width');
  const [rotation, setRotation] = useState(0);

  // PDF canvas state
  const [pdfProxy, setPdfProxy] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfTotalPages, setPdfTotalPages] = useState(0);
  const [pdfRendering, setPdfRendering] = useState(false);
  const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfContainerRef = useRef<HTMLDivElement | null>(null);
  const modalRootRef = useRef<HTMLDivElement | null>(null);

  // OCR & Smart Extraction state
  const [ocrRecord, setOcrRecord] = useState<DocumentOcrRecord | null>(null);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState<OcrProgressUpdate | null>(null);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [editableText, setEditableText] = useState('');
  const [editableFields, setEditableFields] = useState<ExtractedField[]>([]);
  const [editingFieldId, setEditingFieldId] = useState<string | null>(null);
  const [addingField, setAddingField] = useState(false);
  const [newFieldLabel, setNewFieldLabel] = useState('');
  const [newFieldValue, setNewFieldValue] = useState('');
  const [savingOcr, setSavingOcr] = useState(false);
  const [confirmDeleteOcr, setConfirmDeleteOcr] = useState(false);

  // Copy feedback
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyBanner, setCopyBanner] = useState<string | null>(null);

  const notifyCopy = useCallback((label: string, id: string) => {
    setCopiedId(id);
    setCopyBanner(`Copied ${label} to clipboard`);
    window.setTimeout(() => {
      setCopiedId((prev) => (prev === id ? null : prev));
    }, 1800);
    window.setTimeout(() => {
      setCopyBanner((prev) => (prev === `Copied ${label} to clipboard` ? null : prev));
    }, 2400);
  }, []);

  const handleCopy = async (value: string, label: string, id: string) => {
    const ok = await copyTextToClipboard(value);
    if (ok) {
      notifyCopy(label, id);
    } else {
      setOcrError('Clipboard permission was blocked by the browser. Select text manually to copy.');
    }
  };

  // Sync fullscreen events
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(window.document.fullscreenElement));
    };
    window.document.addEventListener('fullscreenchange', onFsChange);
    return () => window.document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = async () => {
    if (!modalRootRef.current) return;
    try {
      if (!window.document.fullscreenElement) {
        await modalRootRef.current.requestFullscreen();
      } else {
        await window.document.exitFullscreen();
      }
    } catch {
      setIsFullscreen((prev) => !prev);
    }
  };

  // Execute local OCR and persist encrypted result on backend
  const executeOcrPipeline = useCallback(
    async (
      docItem: DocumentItem,
      blob: Blob,
      options: { forceImageOcr?: boolean } = {}
    ) => {
      setOcrRunning(true);
      setOcrError(null);
      setOcrProgress({ stage: 'Preparing local OCR...', progress: 5 });

      try {
        let rawText = '';
        let pageCount = 1;
        let engine = 'tesseract-ocr';

        if (docItem.fileGroup === 'image') {
          const outcome = await runOcrOnImageBlob(blob, setOcrProgress);
          rawText = outcome.rawText;
          pageCount = outcome.pageCount;
          engine = outcome.engine;
        } else if (docItem.fileGroup === 'pdf') {
          const buf = await blob.arrayBuffer();
          const outcome = await extractPdfAndOcr(buf, {
            forceImageOcr: options.forceImageOcr,
            onProgress: setOcrProgress,
          });
          rawText = outcome.rawText;
          pageCount = outcome.pageCount;
          engine = outcome.engine;
        } else if (docItem.extension.toLowerCase() === 'docx') {
          const buf = await blob.arrayBuffer();
          const parsed = await renderDocxAndExtractText(buf);
          rawText = parsed.rawText;
          engine = 'mammoth-docx';
        } else if (docItem.fileGroup === 'text') {
          rawText = (await blob.text()).trim();
          engine = 'utf8-text';
        } else {
          setOcrRunning(false);
          setOcrProgress(null);
          return;
        }

        const saved = await saveDocumentOcr(docItem.id, {
          rawText,
          engine,
          pageCount,
        });

        setOcrRecord(saved);
        setEditableText(saved.rawText);
        setEditableFields(saved.fields);
      } catch (err) {
        setOcrError(
          err instanceof Error ? err.message : 'Unable to extract text from this document.'
        );
      } finally {
        setOcrRunning(false);
        setOcrProgress(null);
      }
    },
    []
  );

  // Load decrypted document & check stored OCR on open
  useEffect(() => {
    if (!document) return;
    let active = true;
    let createdUrl: string | null = null;
    let loadingTaskRef: pdfjsLib.PDFDocumentLoadingTask | null = null;

    setBlobData(null);
    setBlobUrl(null);
    setDocxHtml(null);
    setTextPreview(null);
    setPdfProxy(null);
    setPdfPage(1);
    setPdfTotalPages(0);
    setZoom(1);
    setFitMode('width');
    setRotation(0);
    setActiveTab('preview');
    setDesktopRightTab('info');
    setDocError(null);
    setOcrRecord(null);
    setOcrError(null);
    setOcrProgress(null);
    setEditableText('');
    setEditableFields([]);
    setEditingFieldId(null);
    setAddingField(false);
    setConfirmDeleteOcr(false);

    setLoadingDoc(true);

    Promise.all([
      fetchDocumentBlob(document.id, false),
      fetchDocumentOcr(document.id).catch(() => ({ exists: false, ocr: null })),
    ])
      .then(async ([blob, existingOcr]) => {
        if (!active) return;
        setBlobData(blob);

        if (document.fileGroup === 'image') {
          createdUrl = URL.createObjectURL(blob);
          setBlobUrl(createdUrl);
        } else if (document.fileGroup === 'pdf') {
          const buf = await blob.arrayBuffer();
          loadingTaskRef = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
          const loadedPdf = await loadingTaskRef.promise;
          if (!active) {
            await loadingTaskRef.destroy();
            return;
          }
          setPdfProxy(loadedPdf);
          setPdfTotalPages(loadedPdf.numPages);
          setPdfPage(1);
        } else if (document.extension.toLowerCase() === 'docx') {
          const buf = await blob.arrayBuffer();
          const parsed = await renderDocxAndExtractText(buf);
          if (!active) return;
          setDocxHtml(parsed.html);
        } else if (document.fileGroup === 'text') {
          const text = await blob.text();
          if (!active) return;
          setTextPreview(text);
        }

        if (existingOcr.exists && existingOcr.ocr) {
          setOcrRecord(existingOcr.ocr);
          setEditableText(existingOcr.ocr.rawText);
          setEditableFields(existingOcr.ocr.fields);
        } else if (
          document.fileGroup === 'image' ||
          document.fileGroup === 'pdf' ||
          document.extension.toLowerCase() === 'docx' ||
          document.fileGroup === 'text'
        ) {
          // Automatically run local OCR on first preview
          executeOcrPipeline(document, blob);
        }
      })
      .catch((err) => {
        if (active) {
          setDocError(err instanceof Error ? err.message : 'Unable to decrypt document preview.');
        }
      })
      .finally(() => {
        if (active) setLoadingDoc(false);
      });

    return () => {
      active = false;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
      if (loadingTaskRef) {
        loadingTaskRef.destroy().catch(() => {});
      }
    };
  }, [document, executeOcrPipeline]);

  // Render active PDF page onto canvas
  useEffect(() => {
    if (!pdfProxy || !pdfCanvasRef.current) return;
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;

    const renderPage = async () => {
      setPdfRendering(true);
      try {
        const page = await pdfProxy.getPage(pdfPage);
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1 });
        let effectiveScale = zoom;
        if (fitMode === 'width' && pdfContainerRef.current) {
          const containerWidth = Math.max(280, pdfContainerRef.current.clientWidth - 32);
          effectiveScale = Number((containerWidth / baseViewport.width).toFixed(2));
        }

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: effectiveScale * dpr });
        const canvas = pdfCanvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;

        renderTask = page.render({ canvasContext: ctx, viewport, canvas });
        await renderTask.promise;
      } catch (err) {
        if (!cancelled && (err as { name?: string })?.name !== 'RenderingCancelledException') {
          setDocError('Unable to render PDF page.');
        }
      } finally {
        if (!cancelled) setPdfRendering(false);
      }
    };

    renderPage();

    return () => {
      cancelled = true;
      if (renderTask) {
        renderTask.cancel();
      }
    };
  }, [pdfProxy, pdfPage, zoom, fitMode, activeTab]);

  if (!document) return null;

  const isDocx = document.extension.toLowerCase() === 'docx';
  const supportsOcr =
    document.fileGroup === 'image' ||
    document.fileGroup === 'pdf' ||
    isDocx ||
    document.fileGroup === 'text';

  const handleSaveTextEdits = async () => {
    setSavingOcr(true);
    setOcrError(null);
    try {
      const updated = await updateDocumentOcr(document.id, {
        rawText: editableText,
        reparse: true,
      });
      setOcrRecord(updated);
      setEditableText(updated.rawText);
      setEditableFields(updated.fields);
      setCopyBanner('Saved text edits and updated detected fields');
      window.setTimeout(() => setCopyBanner(null), 2400);
    } catch (err) {
      setOcrError(err instanceof Error ? err.message : 'Failed to save OCR edits.');
    } finally {
      setSavingOcr(false);
    }
  };

  const handleSaveFields = async (nextFields: ExtractedField[]) => {
    setSavingOcr(true);
    setOcrError(null);
    try {
      const updated = await updateDocumentOcr(document.id, {
        rawText: editableText,
        fields: nextFields,
        reparse: false,
      });
      setOcrRecord(updated);
      setEditableFields(updated.fields);
      setEditingFieldId(null);
      setCopyBanner('Saved field corrections');
      window.setTimeout(() => setCopyBanner(null), 2200);
    } catch (err) {
      setOcrError(err instanceof Error ? err.message : 'Failed to save field corrections.');
    } finally {
      setSavingOcr(false);
    }
  };

  const handleAddCustomField = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFieldLabel.trim() || !newFieldValue.trim()) return;
    const nextFields: ExtractedField[] = [
      ...editableFields,
      {
        id: `custom-${Date.now()}`,
        key: 'custom',
        label: newFieldLabel.trim(),
        value: newFieldValue.trim(),
        verified: true,
        confidence: 'medium',
        note: 'Added by user',
      },
    ];
    setNewFieldLabel('');
    setNewFieldValue('');
    setAddingField(false);
    await handleSaveFields(nextFields);
  };

  const handleDeleteOcr = async () => {
    setSavingOcr(true);
    setOcrError(null);
    try {
      await deleteDocumentOcr(document.id);
      setOcrRecord(null);
      setEditableText('');
      setEditableFields([]);
      setConfirmDeleteOcr(false);
      setCopyBanner('Extracted OCR data deleted');
      window.setTimeout(() => setCopyBanner(null), 2200);
    } catch (err) {
      setOcrError(err instanceof Error ? err.message : 'Unable to delete OCR data.');
    } finally {
      setSavingOcr(false);
    }
  };

  const renderPreviewSurface = () => {
    if (loadingDoc) {
      return (
        <div className="flex h-full min-h-[320px] flex-col items-center justify-center gap-3 text-sm text-slate-500 dark:text-slate-400">
          <Loader2 className="h-6 w-6 animate-spin text-indigo-500" />
          <span>Decrypting document...</span>
        </div>
      );
    }

    if (docError) {
      return (
        <div className="flex h-full min-h-[320px] items-center justify-center p-6">
          <div className="max-w-md rounded-lg border border-rose-500/30 bg-rose-500/10 px-5 py-4 text-center text-sm text-rose-700 dark:text-rose-300">
            {docError}
          </div>
        </div>
      );
    }

    if (document.fileGroup === 'pdf' && pdfProxy) {
      return (
        <div className="flex h-full flex-col">
          {/* PDF Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-xs">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPdfPage((p) => Math.max(1, p - 1))}
                disabled={pdfPage <= 1}
                aria-label="Previous page"
                className="rounded-md border border-slate-200 dark:border-slate-700 p-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="px-2 font-mono text-slate-700 dark:text-slate-200 tabular-nums whitespace-nowrap">
                Page {pdfPage} of {pdfTotalPages}
              </span>
              <button
                type="button"
                onClick={() => setPdfPage((p) => Math.min(pdfTotalPages, p + 1))}
                disabled={pdfPage >= pdfTotalPages}
                aria-label="Next page"
                className="rounded-md border border-slate-200 dark:border-slate-700 p-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setFitMode('manual');
                  setZoom((z) => Math.max(0.5, Number((z - 0.2).toFixed(2))));
                }}
                aria-label="Zoom out"
                className="rounded-md border border-slate-200 dark:border-slate-700 p-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span className="w-12 text-center font-mono text-slate-600 dark:text-slate-300 tabular-nums">
                {fitMode === 'width' ? 'Fit' : `${Math.round(zoom * 100)}%`}
              </span>
              <button
                type="button"
                onClick={() => {
                  setFitMode('manual');
                  setZoom((z) => Math.min(2.5, Number((z + 0.2).toFixed(2))));
                }}
                aria-label="Zoom in"
                className="rounded-md border border-slate-200 dark:border-slate-700 p-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setFitMode((m) => (m === 'width' ? 'manual' : 'width'))}
                className={`rounded-md border px-2.5 py-1 text-xs font-medium cursor-pointer whitespace-nowrap ${
                  fitMode === 'width'
                    ? 'border-indigo-500/40 bg-indigo-500/10 text-indigo-600 dark:text-indigo-300'
                    : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                Fit Screen
              </button>
            </div>
          </div>

          {/* PDF Canvas Viewport */}
          <div
            ref={pdfContainerRef}
            className="relative flex-1 overflow-auto bg-slate-200/80 dark:bg-slate-950 p-4 flex justify-center items-start"
          >
            {pdfRendering && (
              <div className="absolute right-4 top-4 z-10 rounded-md bg-slate-900/80 px-2.5 py-1 text-xs text-white">
                Rendering...
              </div>
            )}
            <canvas
              ref={pdfCanvasRef}
              className="rounded shadow-md bg-white max-w-none"
            />
          </div>
        </div>
      );
    }

    if (document.fileGroup === 'image' && blobUrl) {
      return (
        <div className="flex h-full flex-col">
          {/* Image Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-xs">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setRotation((r) => (r - 90 + 360) % 360)}
                aria-label="Rotate left 90 degrees"
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 px-2 py-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Rotate Left</span>
              </button>
              <button
                type="button"
                onClick={() => setRotation((r) => (r + 90) % 360)}
                aria-label="Rotate right 90 degrees"
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 px-2 py-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <RotateCw className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Rotate Right</span>
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.4, Number((z - 0.25).toFixed(2))))}
                aria-label="Zoom out"
                className="rounded-md border border-slate-200 dark:border-slate-700 p-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span className="w-12 text-center font-mono text-slate-600 dark:text-slate-300 tabular-nums">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
                aria-label="Zoom in"
                className="rounded-md border border-slate-200 dark:border-slate-700 p-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setZoom(1);
                  setRotation(0);
                }}
                className="rounded-md border border-slate-200 dark:border-slate-700 px-2 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                Reset
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-auto bg-slate-200/80 dark:bg-slate-950 p-4 flex items-center justify-center">
            <img
              src={blobUrl}
              alt={document.originalName}
              referrerPolicy="no-referrer"
              style={{
                transform: `scale(${zoom}) rotate(${rotation}deg)`,
                transformOrigin: 'center center',
              }}
              className="max-h-[68vh] max-w-full rounded-lg object-contain shadow-md transition-transform duration-150"
            />
          </div>
        </div>
      );
    }

    if (isDocx && docxHtml !== null) {
      return (
        <div className="flex h-full flex-col">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-xs">
            <span className="font-medium text-slate-600 dark:text-slate-300">
              DOCX Document View
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.75, Number((z - 0.15).toFixed(2))))}
                aria-label="Zoom out"
                className="rounded-md border border-slate-200 dark:border-slate-700 p-1.5 text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span className="w-12 text-center font-mono text-slate-600 dark:text-slate-300 tabular-nums">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(1.6, Number((z + 0.15).toFixed(2))))}
                aria-label="Zoom in"
                className="rounded-md border border-slate-200 dark:border-slate-700 p-1.5 text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-auto bg-slate-200/80 dark:bg-slate-950 p-4 sm:p-6">
            <div
              style={{ fontSize: `${Math.round(zoom * 15)}px` }}
              className="mx-auto max-w-2xl rounded-lg border border-slate-200 bg-white p-6 sm:p-8 text-slate-900 shadow-sm space-y-3 leading-relaxed [&_h1]:text-xl [&_h1]:font-bold [&_h2]:text-lg [&_h2]:font-semibold [&_h3]:text-base [&_h3]:font-semibold [&_p]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:border-slate-300 [&_td]:p-2 [&_th]:border [&_th]:border-slate-300 [&_th]:bg-slate-100 [&_th]:p-2"
              dangerouslySetInnerHTML={{ __html: docxHtml || '<p>No readable content found.</p>' }}
            />
          </div>
        </div>
      );
    }

    if (document.fileGroup === 'text' && textPreview !== null) {
      return (
        <div className="h-full overflow-auto bg-slate-100 dark:bg-slate-950 p-4">
          <pre className="min-h-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 font-mono text-xs leading-relaxed text-slate-800 dark:text-slate-200 whitespace-pre-wrap">
            {textPreview}
          </pre>
        </div>
      );
    }

    return (
      <div className="flex h-full min-h-[320px] items-center justify-center p-6">
        <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 text-center space-y-4">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-500/10 text-indigo-500">
            <FileText className="h-6 w-6" />
          </div>
          <div>
            <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
              {document.originalName}
            </h3>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Inline rendering is supported for PDF, JPG, PNG, WEBP, GIF, DOCX, TXT, MD, and CSV.
              Download this .{document.extension} file to open it locally.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onDownload(document)}
            className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-indigo-700 transition-colors cursor-pointer"
          >
            <Download className="h-4 w-4" />
            Decrypt & Download File
          </button>
        </div>
      </div>
    );
  };

  const renderDetectedInfoPanel = () => (
    <div className="space-y-4">
      {ocrRunning && ocrProgress && (
        <div className="rounded-lg border border-indigo-500/30 bg-indigo-500/10 p-3.5 space-y-2">
          <div className="flex items-center justify-between text-xs font-medium text-indigo-700 dark:text-indigo-300">
            <span className="inline-flex items-center gap-2">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {ocrProgress.stage}
            </span>
            <span className="font-mono tabular-nums">{ocrProgress.progress}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-indigo-500/20">
            <div
              className="h-full rounded-full bg-indigo-600 transition-all duration-150"
              style={{ width: `${ocrProgress.progress}%` }}
            />
          </div>
        </div>
      )}

      {ocrError && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300"
        >
          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>{ocrError}</span>
        </div>
      )}

      {!supportsOcr && (
        <p className="text-xs text-slate-500 dark:text-slate-400">
          OCR extraction applies to PDF, image (JPG/PNG/WEBP), DOCX, and text documents.
        </p>
      )}

      {supportsOcr && !ocrRunning && ocrRecord && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3 text-xs text-slate-500 dark:text-slate-400">
          <span>
            Detected: <strong className="text-slate-900 dark:text-slate-100">{DOC_TYPE_LABELS[ocrRecord.detectedType]}</strong> ·{' '}
            {editableFields.length} field{editableFields.length === 1 ? '' : 's'}
          </span>
          <button
            type="button"
            onClick={() => setAddingField((prev) => !prev)}
            className="inline-flex items-center gap-1 font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Field
          </button>
        </div>
      )}

      {addingField && (
        <form
          onSubmit={handleAddCustomField}
          className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3 space-y-2.5"
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <input
              type="text"
              placeholder="Field label (e.g., PAN Number)"
              value={newFieldLabel}
              onChange={(e) => setNewFieldLabel(e.target.value)}
              className="rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
            <input
              type="text"
              placeholder="Value"
              value={newFieldValue}
              onChange={(e) => setNewFieldValue(e.target.value)}
              className="rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setAddingField(false)}
              className="rounded-md px-2.5 py-1 text-xs text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingOcr}
              className="rounded-md bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-700 cursor-pointer"
            >
              Save Field
            </button>
          </div>
        </form>
      )}

      {!ocrRunning && supportsOcr && editableFields.length === 0 && ocrRecord && (
        <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 p-4 text-center space-y-2">
          <p className="text-xs text-slate-600 dark:text-slate-400">
            No structured Aadhaar, PAN, Name, or ID fields were automatically matched.
          </p>
          <p className="text-[11px] text-slate-500 dark:text-slate-500">
            Check the Extracted Text tab to inspect or copy raw OCR text, or click Add Field above.
          </p>
        </div>
      )}

      {editableFields.length > 0 && (
        <div className="divide-y divide-slate-200 dark:divide-slate-800 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
          {editableFields.map((field) => {
            const isEditing = editingFieldId === field.id;
            const isCopied = copiedId === field.id;
            return (
              <div key={field.id} className="p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      {field.label}
                    </span>
                    {field.note && (
                      <span
                        className={`ml-2 inline-flex items-center gap-1 text-[11px] ${
                          field.verified
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-amber-600 dark:text-amber-400'
                        }`}
                      >
                        {field.verified ? (
                          <CheckCircle2 className="h-3 w-3" />
                        ) : (
                          <AlertCircle className="h-3 w-3" />
                        )}
                        {field.note}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setEditingFieldId(isEditing ? null : field.id)}
                      aria-label={`Edit ${field.label}`}
                      className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCopy(field.value, field.label, field.id)}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                        isCopied
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                      }`}
                    >
                      {isCopied ? (
                        <>
                          <Check className="h-3 w-3" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          Copy
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {isEditing ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={field.value}
                      onChange={(e) => {
                        const val = e.target.value;
                        setEditableFields((prev) =>
                          prev.map((f) => (f.id === field.id ? { ...f, value: val } : f))
                        );
                      }}
                      className="flex-1 rounded-md border border-indigo-500 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 font-mono text-sm text-slate-900 dark:text-white focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={savingOcr}
                      onClick={() => handleSaveFields(editableFields)}
                      className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 cursor-pointer"
                    >
                      Save
                    </button>
                  </div>
                ) : (
                  <p className="font-mono text-sm font-medium text-slate-900 dark:text-white break-all select-all">
                    {field.value}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const renderExtractedTextPanel = () => (
    <div className="flex h-full flex-col space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-slate-500 dark:text-slate-400">
          Select text directly or edit OCR output below
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!editableText}
            onClick={() => handleCopy(editableText, 'All Extracted Text', 'all-text')}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap"
          >
            {copiedId === 'all-text' ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-500" />
                Copied All
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Copy All Text
              </>
            )}
          </button>
          <button
            type="button"
            disabled={savingOcr || !supportsOcr}
            onClick={handleSaveTextEdits}
            className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {savingOcr && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save & Re-parse
          </button>
        </div>
      </div>

      <textarea
        value={editableText}
        onChange={(e) => setEditableText(e.target.value)}
        placeholder={
          ocrRunning
            ? 'Extracting text...'
            : 'No readable text extracted yet. Click Re-run OCR or type notes here.'
        }
        aria-label="Editable extracted text"
        className="min-h-[260px] flex-1 w-full rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-3.5 font-mono text-xs leading-relaxed text-slate-800 dark:text-slate-200 focus:border-indigo-500 focus:outline-none resize-none"
      />
    </div>
  );

  const renderOcrActionsBar = () => {
    if (!supportsOcr) return null;
    return (
      <div className="border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/80 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={ocrRunning || !blobData}
            onClick={() => blobData && executeOcrPipeline(document, blobData, { forceImageOcr: false })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${ocrRunning ? 'animate-spin' : ''}`} />
            Re-run OCR
          </button>

          {document.fileGroup === 'pdf' && (
            <button
              type="button"
              disabled={ocrRunning || !blobData}
              onClick={() => blobData && executeOcrPipeline(document, blobData, { forceImageOcr: true })}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <ScanText className="h-3.5 w-3.5 text-indigo-500" />
              Scan Pages (OCR)
            </button>
          )}
        </div>

        {ocrRecord && !confirmDeleteOcr && (
          <button
            type="button"
            disabled={savingOcr}
            onClick={() => setConfirmDeleteOcr(true)}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 cursor-pointer whitespace-nowrap"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete OCR Data
          </button>
        )}

        {ocrRecord && confirmDeleteOcr && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-rose-600 dark:text-rose-400">Erase OCR data?</span>
            <button
              type="button"
              disabled={savingOcr}
              onClick={handleDeleteOcr}
              className="rounded-md bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700 cursor-pointer"
            >
              Confirm
            </button>
            <button
              type="button"
              onClick={() => setConfirmDeleteOcr(false)}
              className="rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-xs p-2 sm:p-4">
      <div
        ref={modalRootRef}
        className={`flex flex-col border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl animate-vault-in overflow-hidden ${
          isFullscreen ? 'h-screen w-screen rounded-none' : 'h-[92vh] w-full max-w-7xl rounded-xl'
        }`}
      >
        {/* Top Header */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3">
          <div className="min-w-0">
            <h2 className="truncate font-display text-sm sm:text-base font-semibold text-slate-900 dark:text-white">
              {document.originalName}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
              {document.extension.toUpperCase()} · {formatBytes(document.sizeBytes)} ·{' '}
              {document.category} · {formatDateTime(document.createdAt)}
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label={isFullscreen ? 'Exit full screen' : 'Full screen preview'}
              className="hidden sm:inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              {isFullscreen ? (
                <>
                  <Minimize2 className="h-3.5 w-3.5" />
                  Exit Full Screen
                </>
              ) : (
                <>
                  <Maximize2 className="h-3.5 w-3.5" />
                  Full Screen
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => onDownload(document)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Download</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview and return to dashboard"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              <X className="h-4 w-4" />
              <span className="hidden sm:inline">Close</span>
            </button>
          </div>
        </div>

        {/* Mobile 3-Tab Switcher (< lg) */}
        <div className="lg:hidden border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2">
          <div role="tablist" aria-label="Preview sections" className="grid grid-cols-3 gap-1">
            {[
              { id: 'preview' as const, label: 'Document Preview' },
              { id: 'info' as const, label: 'Detected Info' },
              { id: 'text' as const, label: 'Extracted Text' },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={activeTab === t.id}
                onClick={() => setActiveTab(t.id)}
                className={`rounded-lg py-1.5 px-2 text-xs font-medium transition-colors cursor-pointer truncate ${
                  activeTab === t.id
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {/* Main Split-Screen (Desktop) / Ordered Stack (Mobile) */}
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
          {/* LEFT: Document Preview */}
          <div
            className={`lg:col-span-7 flex flex-col min-h-0 border-b lg:border-b-0 lg:border-r border-slate-200 dark:border-slate-800 ${
              activeTab === 'preview' ? 'flex flex-1' : 'hidden lg:flex'
            }`}
          >
            <div className="flex-1 min-h-0 overflow-hidden">{renderPreviewSurface()}</div>

            {/* Mobile: show detected info & copy buttons right below preview for immediate access */}
            {activeTab === 'preview' && supportsOcr && (
              <div className="lg:hidden max-h-56 overflow-y-auto border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    Extracted Information
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveTab('text')}
                    className="text-xs font-medium text-indigo-600 dark:text-indigo-400 cursor-pointer"
                  >
                    View All Text
                  </button>
                </div>
                {renderDetectedInfoPanel()}
              </div>
            )}
          </div>

          {/* RIGHT: OCR & Smart Extraction Panel */}
          <div
            className={`lg:col-span-5 flex flex-col min-h-0 bg-slate-50/70 dark:bg-slate-900/50 ${
              activeTab !== 'preview' ? 'flex flex-1' : 'hidden lg:flex'
            }`}
          >
            {/* Desktop Right-Panel Tabs */}
            <div className="hidden lg:flex items-center justify-between border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-2.5">
              <div role="tablist" aria-label="OCR panels" className="flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-950 p-1">
                <button
                  type="button"
                  role="tab"
                  aria-selected={desktopRightTab === 'info'}
                  onClick={() => setDesktopRightTab('info')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    desktopRightTab === 'info'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  Detected Information
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={desktopRightTab === 'text'}
                  onClick={() => setDesktopRightTab('text')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    desktopRightTab === 'text'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  Extracted Text
                </button>
              </div>

              {editableText && (
                <button
                  type="button"
                  onClick={() => handleCopy(editableText, 'All Extracted Text', 'header-all-text')}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                >
                  {copiedId === 'header-all-text' ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      Copy All
                    </>
                  )}
                </button>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-4">
              {/* Desktop uses desktopRightTab; Mobile uses activeTab */}
              <div className="hidden lg:block h-full">
                {desktopRightTab === 'info' ? renderDetectedInfoPanel() : renderExtractedTextPanel()}
              </div>
              <div className="lg:hidden h-full">
                {activeTab === 'info' ? renderDetectedInfoPanel() : renderExtractedTextPanel()}
              </div>
            </div>

            {renderOcrActionsBar()}
          </div>
        </div>

        {/* Footer Integrity & Clipboard Notification Bar */}
        <div className="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 sm:px-6 py-2 text-xs text-slate-500 dark:text-slate-400">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
            <span>AES-256-GCM decrypted locally · Private on-device OCR</span>
          </span>

          {copyBanner ? (
            <span role="status" className="font-medium text-emerald-600 dark:text-emerald-400">
              {copyBanner}
            </span>
          ) : (
            <span className="hidden sm:inline font-mono">
              SHA-256: {document.sha256.slice(0, 16)}...
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
