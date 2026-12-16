# CipherVault — Personal Document Vault

CipherVault is a full-stack, installable Progressive Web App (PWA) for securely storing, organizing, previewing, extracting text via OCR, and managing personal documents with **AES-256-GCM encryption at rest**, **per-user HKDF key derivation**, **SHA-256 integrity verification**, and **isolated user accounts**.

> **Note on Workspace Runtime:** No pre-existing Flask files were present in the initial workspace. To run seamlessly in AI Studio Build on port `3000`, the live application uses the Express + SQLite + AES-256-GCM backend (`server.ts`) paired with the Vite React frontend and local WebAssembly Tesseract OCR. An equivalent Python Flask backend (`backend_flask/app.py` and `backend_flask/requirements.txt`) using `cryptography` (AES-256-GCM), `argon2-cffi` (Argon2id), `PyMuPDF`, `pytesseract`, and `python-docx` is included for standalone Python deployments.

---

## Core Features

- **Authentication & Isolation**: Email/password registration and login, server-side password hashing (`bcryptjs` in Express, `argon2-cffi` in Flask), session revocation on logout and password change, and strict user ownership checks on every document, folder, and OCR endpoint.
- **AES-256-GCM Encrypted Storage**: Uploaded files and extracted OCR records are encrypted using per-user HKDF subkeys and authenticated encryption (`AES-256-GCM`) before writing to disk or SQLite.
- **In-App Document Preview**:
  - **PDF**: Embedded `pdfjs-dist` canvas renderer with Next/Previous page navigation, Zoom In/Out, Fit to Screen, and Full-Screen viewing.
  - **Images (`JPG`, `JPEG`, `PNG`, `WEBP`, `GIF`)**: High-resolution viewer with Zoom In/Out, Rotate Left/Right (`90°`), Reset, and Full-Screen viewing.
  - **DOCX**: Safe in-app rendering using `mammoth` + `DOMPurify` sanitization.
  - **Text / CSV / Markdown**: Monospace inline viewer.
- **Private Local OCR & Smart Extraction**:
  - Runs **Tesseract OCR (`tesseract.js` WebAssembly + local English traineddata)** locally inside the application without sending sensitive documents to third-party OCR APIs.
  - Supports digital PDFs, scanned PDFs (automatically rasterizes PDF pages before OCR), images, and DOCX files.
  - Smart parser detects and validates **Aadhaar numbers** (12-digit Verhoeff checksum + UIDAI context validation), **PAN numbers** (`ABCDE1234F` format), **Names**, **Father's Names**, **Dates of Birth**, **Roll/Registration/Certificate Numbers**, and **Dates**.
  - **One-Click Copy**: Individual `Copy` buttons next to every detected field, `Copy All Text`, inline field editing, editable OCR text with `Save & Re-parse`, `Re-run OCR`, `Scan Pages (OCR)` for scanned PDFs, and `Delete OCR Data`.
- **Dashboard, Folders & PWA**: Overview KPI metrics, storage quota meter, drag-and-drop multi-file upload, custom folders & categories, live filename search, Light/Dark themes, and installable PWA support.

---

## Database & Migration

The SQLite schema (`data/vault.db`) automatically creates and migrates tables on startup, including the encrypted OCR storage table:

- `users`, `sessions`, `folders`, `documents`
- `document_ocr` (`document_id`, `user_id`, `encrypted_payload` BLOB, `engine`, `page_count`, `detected_type`, `field_count`, `created_at`, `updated_at`)

If upgrading an existing `data/vault.db`, restarting `server.ts` or `backend_flask/app.py` automatically runs `CREATE TABLE IF NOT EXISTS document_ocr (...)` without altering existing user accounts or documents.

---

## Running & Testing Locally

### Option A: Full-Stack Node.js + React (Live Default)

1. **Install dependencies**
   ```bash
   npm install
   ```

2. **Configure environment variables**
   Copy `.env.example` to `.env` and set a strong secret for `VAULT_MASTER_KEY` (at least 32 characters):
   ```bash
   cp .env.example .env
   ```

3. **Start the development server**
   ```bash
   npm run dev
   ```
   Open `http://localhost:3000` in your browser.

4. **Production build & start**
   ```bash
   npm run build
   NODE_ENV=production npm start
   ```

---

### Option B: Python Flask Backend

1. **Install Tesseract OCR binary (for server-side Flask OCR)**
   - Ubuntu/Debian: `sudo apt-get install tesseract-ocr`
   - macOS: `brew install tesseract`

2. **Create and activate a Python virtual environment**
   ```bash
   cd backend_flask
   python3 -m venv venv
   source venv/bin/activate
   pip install -r requirements.txt
   ```

3. **Set the encryption master key and start Flask**
   ```bash
   export VAULT_MASTER_KEY="replace-with-a-long-random-secret-key"
   export PORT=5000
   python app.py
   ```

---

## Testing Checklist

1. **PDF Preview & Controls**: Open a multi-page PDF and verify Next/Previous page, Zoom In/Out, Fit Screen, and Full Screen.
2. **Image Preview Controls**: Open a JPG/PNG and verify Zoom In/Out, Rotate Left/Right, Reset, and Full Screen.
3. **DOCX Preview**: Upload a `.docx` file and click Preview to verify formatted in-app rendering and extracted text.
4. **Aadhaar & PAN Smart Extraction + Copy**: Upload a sample Aadhaar or PAN image/PDF, wait for automatic OCR, verify detected fields and validation notes, edit a typo if needed, and click individual `Copy` buttons and `Copy All Text`.
5. **Scanned PDF OCR**: Click `Scan Pages (OCR)` on a scanned PDF to convert pages to canvas images and extract text via local Tesseract OCR.
6. **OCR Persistence & Deletion**: Close and reopen Preview to confirm encrypted OCR loads instantly from SQLite, then test `Delete OCR Data`.
7. **Access Isolation**: Register a second account and verify it receives `404` when attempting to access another user's `/api/documents/:id/content` or `/api/documents/:id/ocr`.
