import fs from 'node:fs';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { ApiRequest, ApiResponse } from './server/auth.ts';
import { initDatabase, isPostgres } from './server/db.ts';
import {
  handleAuthLogin,
  handleAuthLogout,
  handleAuthPassword,
  handleAuthProfile,
  handleAuthSession,
  handleAuthSetup,
  handleAuthStatus,
  handleDocumentById,
  handleDocumentContent,
  handleDocumentOcr,
  handleDocumentsList,
  handleDocumentsUpload,
  handleFolderById,
  handleFoldersCollection,
  handleHealth,
} from './server/handlers.ts';
import { storageDriver } from './server/storage.ts';

dotenv.config();

function wrapHandler(fn: (req: ApiRequest, res: ApiResponse) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req as unknown as ApiRequest, res as unknown as ApiResponse)).catch(next);
  };
}

async function startServer() {
  await initDatabase();

  const app = express();
  app.set('trust proxy', 1);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  // Same-domain API routes (mirrors /api/**/*.ts Vercel serverless functions)
  app.all('/api/health', wrapHandler(handleHealth));
  app.all('/api/auth/status', wrapHandler(handleAuthStatus));
  app.all('/api/auth/setup', wrapHandler(handleAuthSetup));
  app.all('/api/auth/login', wrapHandler(handleAuthLogin));
  app.all('/api/auth/logout', wrapHandler(handleAuthLogout));
  app.all('/api/auth/session', wrapHandler(handleAuthSession));
  app.all('/api/auth/me', wrapHandler(handleAuthSession));
  app.all('/api/auth/profile', wrapHandler(handleAuthProfile));
  app.all('/api/auth/password', wrapHandler(handleAuthPassword));

  app.all('/api/folders', wrapHandler(handleFoldersCollection));
  app.all('/api/folders/:id', wrapHandler(handleFolderById));

  app.all('/api/documents', wrapHandler(handleDocumentsList));
  app.all('/api/documents/upload', wrapHandler(handleDocumentsUpload));
  app.all('/api/documents/:id', wrapHandler(handleDocumentById));
  app.all('/api/documents/:id/content', wrapHandler(handleDocumentContent));
  app.all('/api/documents/:id/ocr', wrapHandler(handleDocumentOcr));

  app.use('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use((_err: Error, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: 'Internal server error.' });
  });

  const distDir = path.resolve(process.cwd(), 'dist');
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(path.join(distDir, 'index.html'))) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(
      `CipherVault dev server listening on http://0.0.0.0:${port} (db=${isPostgres ? 'postgresql' : 'sqlite'}, storage=${storageDriver})`
    );
  });
}

startServer();
