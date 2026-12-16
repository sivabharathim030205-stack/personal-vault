# CipherVault — Personal Document Vault

CipherVault is a single-user, password-protected **Personal Document Vault** designed to run **100% on Vercel** (React + Vite frontend, Vercel Serverless API routes under `/api/`, managed PostgreSQL metadata storage, and private Vercel Blob encrypted file storage).

---

## Architecture Overview

- **Frontend (`src/`)**: React + TypeScript + Vite SPA + installable PWA with same-origin relative API calls (`/api/...`), PDF/image/DOCX in-app preview, Tesseract OCR extraction + smart field copy, drag-and-drop upload, folders, categories, search, and 15-minute inactivity auto-lock.
- **Serverless API (`api/` + `server/`)**: Vercel Serverless Functions (`/api/auth/*`, `/api/folders/*`, `/api/documents/*`, `/api/health`) sharing clean TypeScript handlers in `server/handlers.ts`.
- **Database (`sql/schema.sql`, `server/db.ts`)**: Managed **PostgreSQL** (`DATABASE_URL`, e.g., Neon or Vercel Postgres) storing vault owner credentials (`bcryptjs` hash), sessions (`last_activity_at` for 15-minute inactivity lock), persistent brute-force rate limits (`auth_rate_limits`), folders, document metadata, and encrypted OCR records.
- **Encrypted File Storage (`server/crypto.ts`, `server/storage.ts`)**: Every uploaded file is authenticated-encrypted with **AES-256-GCM** (per-vault HKDF key derived from `ENCRYPTION_KEY`, random 96-bit IV, AAD binding, SHA-256 checksum) before uploading to **Vercel Blob (`access: 'private'`)**. Raw files are never stored in PostgreSQL or public storage.

---

## Folder Structure

```text
├── api/
│   ├── health.ts
│   ├── auth/
│   │   ├── status.ts          # GET  /api/auth/status
│   │   ├── setup.ts           # POST /api/auth/setup (first-time password creation)
│   │   ├── login.ts           # POST /api/auth/login
│   │   ├── logout.ts          # POST /api/auth/logout
│   │   ├── session.ts         # GET  /api/auth/session
│   │   ├── me.ts              # GET  /api/auth/me (session alias)
│   │   ├── profile.ts         # PATCH /api/auth/profile
│   │   └── password.ts        # POST /api/auth/password
│   ├── folders/
│   │   ├── index.ts           # GET/POST /api/folders
│   │   └── [id].ts            # PATCH/DELETE /api/folders/:id
│   └── documents/
│       ├── index.ts           # GET /api/documents
│       ├── upload.ts          # POST /api/documents/upload (multipart -> AES-256-GCM -> Vercel Blob)
│       ├── [id].ts            # GET/PATCH/DELETE /api/documents/:id
│       └── [id]/
│           ├── content.ts     # GET /api/documents/:id/content (decrypt stream)
│           └── ocr.ts         # GET/POST/PUT/DELETE /api/documents/:id/ocr
├── server/
│   ├── auth.ts                # Signed HTTP-only cookies, 15-min idle expiry, CSRF origin guard, DB rate limit
│   ├── crypto.ts              # AES-256-GCM encryption/decryption & HMAC cookie signing
│   ├── db.ts                  # PostgreSQL pool + serverless cold-start schema bootstrap
│   ├── handlers.ts            # Shared request handlers for Vercel Functions & local dev server
│   └── storage.ts             # Vercel Blob private storage adapter
├── sql/
│   └── schema.sql             # PostgreSQL schema & migration script
├── src/
│   ├── api/client.ts          # Same-domain fetch client (no VITE_API_BASE_URL)
│   ├── components/            # AuthScreen, Dashboard, PreviewModal, UploadModal, etc.
│   ├── App.tsx                # Session bootstrap + 15-min inactivity auto-lock
│   └── types.ts
├── server.ts                  # Local Vite + Express dev server (port 3000)
├── vercel.json                # Vercel build, function duration, and SPA rewrite rules
└── .env.example               # Required environment variable template
```

---

## Step-by-Step Vercel Deployment Guide

### 1. Provision a Managed PostgreSQL Database
1. Create a free serverless PostgreSQL database on **Neon** (or via **Vercel Marketplace -> Neon / Postgres**).
2. Copy the pooled connection string (`DATABASE_URL`, e.g. `postgresql://...?sslmode=require`).
3. *(Optional)* Run `sql/schema.sql` using your database SQL editor or `psql "$DATABASE_URL" -f sql/schema.sql`. CipherVault also runs idempotent `CREATE TABLE IF NOT EXISTS` migrations automatically on first API cold start.

### 2. Provision Vercel Blob Private Storage
1. Open your project in the **Vercel Dashboard** -> **Storage** -> **Create Database / Store** -> **Blob**.
2. Create a **Private** Blob store and connect it to your project (`Production`, `Preview`, and `Development`).
3. Verify `BLOB_READ_WRITE_TOKEN` is added to your project's Environment Variables.

### 3. Generate Strong Encryption & Session Secrets
Run locally to generate two independent 64-character hex secrets:
```bash
node -e "console.log('SESSION_SECRET=' + require('crypto').randomBytes(32).toString('hex'))"
node -e "console.log('ENCRYPTION_KEY=' + require('crypto').randomBytes(32).toString('hex'))"
```

### 4. Configure Vercel Environment Variables
In **Vercel Dashboard -> Project -> Settings -> Environment Variables**, add:

| Variable | Description |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string (`?sslmode=require`) |
| `SESSION_SECRET` | 64-char random hex secret for HMAC-signing HTTP-only session cookies |
| `ENCRYPTION_KEY` | 64-char random hex secret for AES-256-GCM key derivation (**keep safe; never rotate without re-encrypting files**) |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob read/write token for private encrypted blob storage |

> Do **not** set `VITE_API_BASE_URL` or any external backend URL. All API requests stay on the same Vercel domain (`/api/...`).

### 5. Deploy to Vercel
Push your repository to GitHub and import/deploy it in Vercel (or run `vercel --prod`).
- Build command: `npm run build`
- Output directory: `dist`
- Note: Direct serverless uploads on Vercel support up to **4.5 MB** per request payload.

### 6. First-Time Vault Setup Flow
1. Open your deployed Vercel URL.
2. When no password exists yet, **Welcome to CipherVault** prompts you to enter **Password** and **Confirm Password** and click **Set Password**.
3. After saving the bcrypt-hashed password, CipherVault transitions to the **Unlock Vault** login screen.
4. Enter your password to unlock the vault. Sessions automatically lock after **15 minutes of inactivity** or when clicking **Lock Vault**.

---

## Local Development

```bash
npm install
npm run dev
```
Open `http://localhost:3000`. In local development (when `NODE_ENV !== 'production'`), if `DATABASE_URL` and `BLOB_READ_WRITE_TOKEN` are unset, CipherVault falls back to local SQLite (`data/vault.db`) and local confined storage (`vault_storage/`). In Vercel / production, PostgreSQL (`DATABASE_URL`), `SESSION_SECRET`, `ENCRYPTION_KEY`, and `BLOB_READ_WRITE_TOKEN` are strictly required.
