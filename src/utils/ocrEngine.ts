import DOMPurify from 'dompurify';
import mammoth from 'mammoth';
import * as pdfjsLib from 'pdfjs-dist';
import { createWorker, type Worker } from 'tesseract.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

export interface OcrProgressUpdate {
  stage: string;
  progress: number; // 0 to 100
}

export interface LocalOcrOutcome {
  rawText: string;
  pageCount: number;
  engine: string;
}

async function createLocalTesseractWorker(
  onProgress?: (update: OcrProgressUpdate) => void,
  stageLabel = 'Running local Tesseract OCR'
): Promise<Worker> {
  return createWorker('eng', 1, {
    workerPath: '/ocr/worker.min.js',
    corePath: '/ocr/core',
    langPath: '/ocr/lang',
    gzip: true,
    logger: (m) => {
      if (onProgress && typeof m.progress === 'number') {
        onProgress({
          stage: m.status === 'recognizing text' ? stageLabel : 'Loading OCR engine...',
          progress: Math.round(m.progress * 100),
        });
      }
    },
  });
}

export async function runOcrOnImageBlob(
  blob: Blob,
  onProgress?: (update: OcrProgressUpdate) => void
): Promise<LocalOcrOutcome> {
  onProgress?.({ stage: 'Initializing local OCR engine...', progress: 5 });
  const worker = await createLocalTesseractWorker(onProgress, 'Extracting text from image...');
  try {
    const result = await worker.recognize(blob);
    return {
      rawText: result.data.text.trim(),
      pageCount: 1,
      engine: 'tesseract-ocr',
    };
  } finally {
    await worker.terminate();
  }
}

export async function extractPdfAndOcr(
  pdfBytes: ArrayBuffer,
  options: {
    forceImageOcr?: boolean;
    onProgress?: (update: OcrProgressUpdate) => void;
  } = {}
): Promise<LocalOcrOutcome> {
  const { forceImageOcr = false, onProgress } = options;
  onProgress?.({ stage: 'Reading PDF pages...', progress: 10 });

  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(pdfBytes.slice(0)) });
  const pdf = await loadingTask.promise;
  const pageCount = pdf.numPages;

  try {
    // 1. Try fast digital text extraction first unless forced to scan images
    if (!forceImageOcr) {
      const pageTexts: string[] = [];
      for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
        const page = await pdf.getPage(pageNum);
        const content = await page.getTextContent();
        const strings = content.items
          .map((item) => ('str' in item ? item.str : ''))
          .filter(Boolean);
        pageTexts.push(strings.join(' '));
      }
      const combinedDigitalText = pageTexts.join('\n\n').trim();
      const meaningfulChars = combinedDigitalText.replace(/\s+/g, '').length;
      if (meaningfulChars >= 25) {
        onProgress?.({ stage: 'Extracted digital PDF text', progress: 100 });
        return {
          rawText: combinedDigitalText,
          pageCount,
          engine: 'pdfjs-text',
        };
      }
    }

    // 2. Scanned PDF or forced OCR: rasterize each page to canvas and run local Tesseract OCR
    const pagesToScan = Math.min(pageCount, 15);
    const worker = await createLocalTesseractWorker(undefined, 'Scanning PDF pages...');
    const ocrPages: string[] = [];

    try {
      for (let pageNum = 1; pageNum <= pagesToScan; pageNum++) {
        onProgress?.({
          stage: `Scanning PDF page ${pageNum} of ${pagesToScan}...`,
          progress: Math.round(((pageNum - 1) / pagesToScan) * 90) + 5,
        });

        const page = await pdf.getPage(pageNum);
        const viewport = page.getViewport({ scale: 2.0 });
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const ctx = canvas.getContext('2d');

        if (!ctx) {
          throw new Error('Unable to initialize canvas for PDF OCR.');
        }

        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
        const result = await worker.recognize(canvas);
        if (result.data.text.trim()) {
          ocrPages.push(result.data.text.trim());
        }

        // Release temporary canvas buffer immediately
        canvas.width = 0;
        canvas.height = 0;
      }

      onProgress?.({ stage: 'Completed PDF OCR', progress: 100 });
      return {
        rawText: ocrPages.join('\n\n--- Page Break ---\n\n').trim(),
        pageCount,
        engine: 'pdf-tesseract-ocr',
      };
    } finally {
      await worker.terminate();
    }
  } finally {
    await loadingTask.destroy();
  }
}

export async function renderDocxAndExtractText(
  arrayBuffer: ArrayBuffer
): Promise<{ html: string; rawText: string }> {
  const [htmlRes, rawRes] = await Promise.all([
    mammoth.convertToHtml({ arrayBuffer: arrayBuffer.slice(0) }),
    mammoth.extractRawText({ arrayBuffer: arrayBuffer.slice(0) }),
  ]);

  const sanitizedHtml = DOMPurify.sanitize(htmlRes.value, {
    USE_PROFILES: { html: true },
  });

  return {
    html: sanitizedHtml,
    rawText: rawRes.value.trim(),
  };
}
