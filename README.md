# CipherVault — Personal Document Vault

CipherVault is a full-stack, installable Progressive Web App (PWA) for securely storing, organizing, previewing, extracting text via local OCR, and managing personal documents with **AES-256-GCM encryption at rest**, **per-user HKDF key derivation**, **SHA-256 integrity verification**, and **isolated user accounts**.

---

## Architecture Overview

- **Frontend (Vercel)**: React + TypeScript + Vite SPA (`src/`) with `VITE_API_BASE_URL` pointing to the deployed Express API, SPA routing rules in `vercel.json`, and local WebAssembly Tesseract OCR (`tesseract.js`) + `pdfjs-dist` + `mammoth`.
- **Backend (Render / Node 22)**: Express + TypeScript (`server.ts`) with strict CORS allowlisting (`https://personal-vault-five.vercel.app`), `bcryptjs` password hashing, session token verification (`Bearer` + `HttpOnly; Secure; SameSite=None; Partitioned` cookies), and AES-256-GCM encryption.
- **Database**:
  - **Production**: PostgreSQL (`DATABASE_URL`) with automatic schema creation on startup.
  - **Local / Preview**: SQLite (`data/vault.db`) automatically when `DATABASE_URL` is unset.
- **Encrypted File Storage**:
  - **Production**: Private S3-compatible object storage (`S3_BUCKET`, works with Cloudflare R2, AWS S3, Backblaze B2, Supabase Storage S3) storing AES-256-GCM `.enc` payloads.
  - **Local / Preview**: Confined `vault_storage/` directory when `S3_BUCKET` is unset.
- **Python Flask Companion**: Optional Flask backend in `backend_flask/app.py` and `backend_flask/requirements.txt`.

---

## Why the Vercel Sign-In 404 Happened & How It Is Fixed

Vercel serves the static React build (`dist/`), which has no Express backend at `/api/*`, causing `POST /api/auth/login` and `POST /api/auth/register` to return `404 Not Found` when sent to relative `/api/...` paths.

This repository fixes it by:
1. Routing frontend API requests through `VITE_API_BASE_URL` in `src/api/client.ts`.
2. Configuring `vercel.json` so React SPA routes rewrite to `/index.html` without rewriting `/api/*` or static assets.
3. Adding strict origin-allowlisted CORS (`CORS_ORIGINS=https://personal-vault-five.vercel.app`) and API-only mode (`SERVE_FRONTEND=false`) to `server.ts`.
4. Adding PostgreSQL (`DATABASE_URL`) and private S3-compatible object storage (`server/storage.ts`) + `render.yaml` for persistent production deployment on Render.

---

## Production Deployment Guide

### Step 1: Push Updated Source Code to GitHub
```bash
git add .
git commit -m "Configure production Express backend, PostgreSQL, S3 storage, CORS, and Vercel routing"
git push origin main
```

### Step 2: Deploy the Express Backend & PostgreSQL on Render
1. Log in to **Render** (`https://dashboard.render.com`) and click **New + -> Blueprint**.
2. Connect your GitHub repository containing `render.yaml`.
3. Render automatically provisions:
   - **`ciphervault-db`** (PostgreSQL database, linked via `DATABASE_URL`).
   - **`ciphervault-api`** (Node 22 Express service running `node server.ts`).
4. In the `ciphervault-api` **Environment** tab, configure your **Private Object Storage** variables (e.g., Cloudflare R2 or AWS S3):
   - `S3_BUCKET` = your private bucket name
   - `S3_REGION` = `auto` (for R2) or your AWS region (e.g. `us-east-1`)
   - `S3_ENDPOINT` = your R2/B2 S3 endpoint URL (omit for standard AWS S3)
   - `S3_ACCESS_KEY_ID` = your storage access key ID
   - `S3_SECRET_ACCESS_KEY` = your storage secret access key
   - Verify `VAULT_MASTER_KEY` is set (generated automatically by `render.yaml`, or set a strong 32+ char secret) and `CORS_ORIGINS` is `https://personal-vault-five.vercel.app`.
5. Wait for the Render deploy to become **Live** and copy your Render URL (e.g. `https://ciphervault-api.onrender.com`).
6. Confirm health check returns `200 OK`:
   ```bash
   curl https://ciphervault-api.onrender.com/api/health
   ```
   Expected JSON: `{"status":"ok","database":"postgresql","storage":"s3"}`.

### Step 3: Configure Environment Variables & Redeploy on Vercel
1. Open your **Vercel Dashboard** -> Select your `personal-vault` project -> **Settings -> Environment Variables**.
2. Add:
   - **Name**: `VITE_API_BASE_URL`
   - **Value**: `https://ciphervault-api.onrender.com` *(your exact Render backend URL, with NO trailing slash)*
   - **Environments**: Production (and Preview if desired)
3. Go to **Deployments** -> click the **`...`** menu on the latest deployment -> **Redeploy** (ensures Vite bakes `VITE_API_BASE_URL` into the bundle).

---

## Migrating Existing Local SQLite Data to PostgreSQL

If you have existing users, folders, documents, or OCR records in a local `data/vault.db` and `vault_storage/`:

1. Set `DATABASE_URL` (and `S3_*` variables if syncing encrypted `.enc` files to S3/R2) in your local `.env`.
2. Ensure `VAULT_MASTER_KEY` matches the key used when those files were originally encrypted.
3. Run:
   ```bash
   npm run migrate:pg
   ```
   The script (`scripts/migrate-sqlite-to-pg.ts`) idempotently copies all `users`, `folders`, `documents`, and encrypted `document_ocr` records into PostgreSQL (`ON CONFLICT DO NOTHING`) and uploads local `.enc` blobs to your private S3 bucket when `S3_BUCKET` is configured.

---

## Local Development

```bash
npm install
cp .env.example .env
# Set a strong VAULT_MASTER_KEY in .env (leave VITE_API_BASE_URL empty for local same-origin dev)
npm run dev
```
Open `http://localhost:3000`.

---

## End-to-End Production Verification Checklist

1. Open `https://personal-vault-five.vercel.app/`.
2. Create a new account (**Create Account** tab -> enter Full Name, Email, Password) — verify `POST /api/auth/register` returns `201`.
3. Sign out (**Sign Out** in sidebar).
4. Sign in with the created account — verify `POST /api/auth/login` returns `200` (not `404`).
5. Refresh the browser page on the dashboard (if third-party cookies are enabled in browser, session persists; otherwise sign in again).
6. Upload a PDF, JPG/PNG, or DOCX file — verify `POST /api/documents/upload` returns `201`.
7. Click **Preview** — verify in-app PDF/Image/DOCX rendering works without downloading.
8. Verify automatic **OCR** extracts readable text and detects Aadhaar/PAN/Name/DOB fields.
9. Click individual **Copy** buttons and **Copy All Text** — confirm clipboard paste matches extracted text.
10. Click **Download** to verify decrypted download, and **Delete** to confirm permanent deletion.
11. Sign out and sign back in to confirm remaining documents and encrypted OCR records persist in PostgreSQL + S3.
