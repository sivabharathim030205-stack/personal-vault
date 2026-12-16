import hashlib
import hmac
import io
import json
import os
import re
import secrets
import sqlite3
import uuid
from datetime import datetime, timedelta, timezone
from functools import wraps
from pathlib import Path

from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from dotenv import load_dotenv
from flask import Flask, Response, g, jsonify, make_response, request
from flask_cors import CORS
from werkzeug.utils import secure_filename

load_dotenv()

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
STORAGE_ROOT = BASE_DIR / "vault_storage"
DATA_DIR.mkdir(parents=True, exist_ok=True)
STORAGE_ROOT.mkdir(parents=True, exist_ok=True)

DB_PATH = DATA_DIR / "vault.db"
MASTER_KEY_FILE = DATA_DIR / ".master.key"
MAX_FILE_BYTES = 25 * 1024 * 1024
SESSION_TTL = timedelta(days=7)

ALLOWED_EXTENSIONS = {
    "pdf": ("application/pdf", "pdf"),
    "jpg": ("image/jpeg", "image"),
    "jpeg": ("image/jpeg", "image"),
    "png": ("image/png", "image"),
    "webp": ("image/webp", "image"),
    "gif": ("image/gif", "image"),
    "docx": ("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "office"),
    "doc": ("application/msword", "office"),
    "xlsx": ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "office"),
    "xls": ("application/vnd.ms-excel", "office"),
    "pptx": ("application/vnd.openxmlformats-officedocument.presentationml.presentation", "office"),
    "csv": ("text/csv", "text"),
    "txt": ("text/plain", "text"),
    "md": ("text/markdown", "text"),
}

VALID_CATEGORIES = {"Identity", "Financial", "Medical", "Work", "Legal", "Personal", "Other"}
VALID_COLORS = {"indigo", "blue", "violet", "slate", "emerald", "amber"}
DEFAULT_FOLDERS = [
    ("Identity & Legal", "indigo"),
    ("Financial & Tax", "blue"),
    ("Medical Records", "violet"),
    ("Work & Contracts", "slate"),
]

ph = PasswordHasher()
app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_FILE_BYTES * 10
CORS(app, supports_credentials=True)


def load_master_key() -> bytes:
    env_key = (os.getenv("VAULT_MASTER_KEY") or "").strip()
    if len(env_key) >= 16:
        return hashlib.sha256(env_key.encode("utf-8")).digest()
    if MASTER_KEY_FILE.exists():
        raw = MASTER_KEY_FILE.read_text(encoding="utf-8").strip()
        if re.fullmatch(r"[0-9a-fA-F]{64}", raw):
            return bytes.fromhex(raw)
    key = secrets.token_bytes(32)
    MASTER_KEY_FILE.write_text(key.hex(), encoding="utf-8")
    os.chmod(MASTER_KEY_FILE, 0o600)
    return key


MASTER_KEY = load_master_key()


def derive_user_key(user_id: str) -> bytes:
    hkdf = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=user_id.encode("utf-8"),
        info=b"ciphervault-aes256gcm-v1",
    )
    return hkdf.derive(MASTER_KEY)


def encrypt_buffer(plaintext: bytes, user_id: str, doc_id: str) -> bytes:
    iv = os.urandom(12)
    aesgcm = AESGCM(derive_user_key(user_id))
    aad = f"{user_id}:{doc_id}".encode("utf-8")
    ct_and_tag = aesgcm.encrypt(iv, plaintext, aad)
    # Match Node format: [12-byte IV][16-byte Tag][Ciphertext]
    ciphertext, tag = ct_and_tag[:-16], ct_and_tag[-16:]
    return iv + tag + ciphertext


def decrypt_buffer(payload: bytes, user_id: str, doc_id: str) -> bytes:
    if len(payload) < 28:
        raise ValueError("Corrupted encrypted payload")
    iv, tag, ciphertext = payload[:12], payload[12:28], payload[28:]
    aesgcm = AESGCM(derive_user_key(user_id))
    aad = f"{user_id}:{doc_id}".encode("utf-8")
    return aesgcm.decrypt(iv, ciphertext + tag, aad)


def get_db() -> sqlite3.Connection:
    if "db" not in g:
        conn = sqlite3.connect(DB_PATH)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        g.db = conn
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    conn = g.pop("db", None)
    if conn is not None:
        conn.close()


def init_db():
    conn = sqlite3.connect(DB_PATH)
    conn.executescript(
        """
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          full_name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          storage_quota_bytes INTEGER NOT NULL DEFAULT 524288000,
          theme_preference TEXT NOT NULL DEFAULT 'dark',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS folders (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          color TEXT NOT NULL DEFAULT 'indigo',
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS documents (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
          category TEXT NOT NULL DEFAULT 'Personal',
          original_name TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          extension TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          storage_path TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS document_ocr (
          document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          encrypted_payload BLOB NOT NULL,
          engine TEXT NOT NULL DEFAULT 'tesseract-ocr',
          page_count INTEGER NOT NULL DEFAULT 1,
          detected_type TEXT NOT NULL DEFAULT 'general',
          field_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        """
    )
    conn.close()


init_db()


def hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def safe_storage_path(user_id: str, doc_id: str) -> tuple[str, Path]:
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", user_id) or not re.fullmatch(r"[a-zA-Z0-9_-]+", doc_id):
        raise ValueError("Invalid identifier")
    user_dir = (STORAGE_ROOT / user_id).resolve()
    if STORAGE_ROOT.resolve() not in user_dir.parents:
        raise ValueError("Invalid storage directory")
    user_dir.mkdir(parents=True, exist_ok=True)
    target = (user_dir / f"{doc_id}.enc").resolve()
    if user_dir not in target.parents:
        raise ValueError("Invalid storage path")
    return f"{user_id}/{doc_id}.enc", target


def validate_magic_bytes(ext: str, buf: bytes) -> bool:
    if not buf:
        return False
    if ext == "pdf":
        return buf.startswith(b"%PDF-")
    if ext == "png":
        return buf.startswith(b"\x89PNG\r\n\x1a\n")
    if ext in ("jpg", "jpeg"):
        return buf.startswith(b"\xff\xd8\xff")
    if ext == "gif":
        return buf.startswith((b"GIF87a", b"GIF89a"))
    if ext == "webp":
        return len(buf) >= 12 and buf[:4] == b"RIFF" and buf[8:12] == b"WEBP"
    if ext in ("docx", "xlsx", "pptx"):
        return buf.startswith(b"PK\x03\x04")
    if ext in ("doc", "xls"):
        return buf.startswith(b"\xd0\xcf\x11\xe0")
    if ext in ("txt", "md", "csv"):
        return b"\x00" not in buf[:4096]
    return False


def require_auth(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        auth_header = request.headers.get("Authorization", "")
        token = auth_header[7:].strip() if auth_header.startswith("Bearer ") else None
        if not token:
            token = request.cookies.get("vault_session")
        if not token:
            return jsonify({"error": "Authentication required."}), 401

        token_hash = hash_token(token)
        now_iso = datetime.now(timezone.utc).isoformat()
        row = get_db().execute(
            """
            SELECT u.id, u.email, u.full_name, u.storage_quota_bytes, u.theme_preference, u.created_at
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ? AND s.expires_at > ?
            """,
            (token_hash, now_iso),
        ).fetchone()
        if not row:
            return jsonify({"error": "Session expired or invalid."}), 401
        g.user = {
            "id": row["id"],
            "email": row["email"],
            "fullName": row["full_name"],
            "storageQuotaBytes": row["storage_quota_bytes"],
            "themePreference": "light" if row["theme_preference"] == "light" else "dark",
            "createdAt": row["created_at"],
        }
        g.token_hash = token_hash
        return fn(*args, **kwargs)

    return wrapper


@app.post("/api/auth/register")
def register():
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    full_name = (data.get("fullName") or "").strip()
    password = data.get("password") or ""

    if not re.match(r"^[^\s@]+@[^\s@]+\.[^\s@]+$", email):
        return jsonify({"error": "Please enter a valid email address."}), 400
    if len(full_name) < 2 or len(full_name) > 80:
        return jsonify({"error": "Full name must be between 2 and 80 characters."}), 400
    if len(password) < 8 or len(password) > 128:
        return jsonify({"error": "Password must be between 8 and 128 characters."}), 400

    conn = get_db()
    if conn.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone():
        return jsonify({"error": "An account with this email already exists."}), 409

    user_id = str(uuid.uuid4())
    now_iso = datetime.now(timezone.utc).isoformat()
    pw_hash = ph.hash(password)
    conn.execute(
        """
        INSERT INTO users (id, email, full_name, password_hash, storage_quota_bytes, theme_preference, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (user_id, email, full_name, pw_hash, 524288000, "dark", now_iso, now_iso),
    )
    for name, color in DEFAULT_FOLDERS:
        conn.execute(
            "INSERT INTO folders (id, user_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)",
            (str(uuid.uuid4()), user_id, name, color, now_iso),
        )

    raw_token = secrets.token_hex(32)
    expires_at = (datetime.now(timezone.utc) + SESSION_TTL).isoformat()
    conn.execute(
        "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
        (hash_token(raw_token), user_id, expires_at, now_iso),
    )
    conn.commit()

    resp = make_response(
        jsonify(
            {
                "token": raw_token,
                "user": {
                    "id": user_id,
                    "email": email,
                    "fullName": full_name,
                    "storageQuotaBytes": 524288000,
                    "themePreference": "dark",
                    "createdAt": now_iso,
                },
            }
        ),
        201,
    )
    resp.set_cookie("vault_session", raw_token, httponly=True, samesite="Lax", max_age=7 * 86400)
    return resp


@app.post("/api/auth/login")
def login():
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    password = data.get("password") or ""
    conn = get_db()
    row = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
    if not row:
        return jsonify({"error": "Invalid email or password."}), 401
    try:
        ph.verify(row["password_hash"], password)
    except VerifyMismatchError:
        return jsonify({"error": "Invalid email or password."}), 401

    raw_token = secrets.token_hex(32)
    now_iso = datetime.now(timezone.utc).isoformat()
    expires_at = (datetime.now(timezone.utc) + SESSION_TTL).isoformat()
    conn.execute(
        "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
        (hash_token(raw_token), row["id"], expires_at, now_iso),
    )
    conn.commit()

    resp = make_response(
        jsonify(
            {
                "token": raw_token,
                "user": {
                    "id": row["id"],
                    "email": row["email"],
                    "fullName": row["full_name"],
                    "storageQuotaBytes": row["storage_quota_bytes"],
                    "themePreference": "light" if row["theme_preference"] == "light" else "dark",
                    "createdAt": row["created_at"],
                },
            }
        )
    )
    resp.set_cookie("vault_session", raw_token, httponly=True, samesite="Lax", max_age=7 * 86400)
    return resp


@app.post("/api/auth/logout")
def logout():
    auth_header = request.headers.get("Authorization", "")
    token = auth_header[7:].strip() if auth_header.startswith("Bearer ") else request.cookies.get("vault_session")
    if token:
        conn = get_db()
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (hash_token(token),))
        conn.commit()
    resp = make_response(jsonify({"ok": True}))
    resp.delete_cookie("vault_session")
    return resp


@app.get("/api/auth/me")
@require_auth
def me():
    return jsonify({"user": g.user})


@app.get("/api/documents")
@require_auth
def list_documents():
    user_id = g.user["id"]
    rows = get_db().execute(
        """
        SELECT d.*, f.name AS folder_name
        FROM documents d
        LEFT JOIN folders f ON f.id = d.folder_id AND f.user_id = d.user_id
        WHERE d.user_id = ?
        ORDER BY d.created_at DESC
        """,
        (user_id,),
    ).fetchall()

    docs = []
    total_bytes = 0
    category_counts = {}
    type_counts = {"all": len(rows), "pdf": 0, "image": 0, "office": 0, "text": 0}
    for r in rows:
        total_bytes += r["size_bytes"]
        category_counts[r["category"]] = category_counts.get(r["category"], 0) + 1
        grp = ALLOWED_EXTENSIONS.get(r["extension"], ("", "office"))[1]
        type_counts[grp] = type_counts.get(grp, 0) + 1
        docs.append(
            {
                "id": r["id"],
                "folderId": r["folder_id"],
                "folderName": r["folder_name"],
                "category": r["category"],
                "originalName": r["original_name"],
                "mimeType": r["mime_type"],
                "extension": r["extension"],
                "fileGroup": grp,
                "sizeBytes": r["size_bytes"],
                "sha256": r["sha256"],
                "createdAt": r["created_at"],
                "updatedAt": r["updated_at"],
            }
        )

    return jsonify(
        {
            "documents": docs,
            "stats": {
                "totalDocuments": len(rows),
                "totalBytes": total_bytes,
                "quotaBytes": g.user["storageQuotaBytes"],
                "categoryCounts": category_counts,
                "typeCounts": type_counts,
            },
        }
    )


@app.post("/api/documents/upload")
@require_auth
def upload_documents():
    files = request.files.getlist("files")
    if not files:
        return jsonify({"error": "Please select at least one file."}), 400

    user_id = g.user["id"]
    folder_id = (request.form.get("folderId") or "").strip() or None
    category = request.form.get("category") or "Personal"
    if category not in VALID_CATEGORIES:
        category = "Personal"

    conn = get_db()
    created = []
    for f in files:
        clean_name = secure_filename(f.filename or "document") or "document"
        ext = Path(clean_name).suffix.lstrip(".").lower()
        if ext not in ALLOWED_EXTENSIONS:
            return jsonify({"error": f"Unsupported file type .{ext}"}), 400
        raw = f.read()
        if len(raw) > MAX_FILE_BYTES or not validate_magic_bytes(ext, raw):
            return jsonify({"error": f"File {clean_name} failed validation."}), 400

        doc_id = str(uuid.uuid4())
        rel_path, abs_path = safe_storage_path(user_id, doc_id)
        abs_path.write_bytes(encrypt_buffer(raw, user_id, doc_id))
        digest = hashlib.sha256(raw).hexdigest()
        now_iso = datetime.now(timezone.utc).isoformat()
        mime, grp = ALLOWED_EXTENSIONS[ext]

        conn.execute(
            """
            INSERT INTO documents (id, user_id, folder_id, category, original_name, mime_type, extension, size_bytes, sha256, storage_path, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (doc_id, user_id, folder_id, category, clean_name, mime, ext, len(raw), digest, rel_path, now_iso, now_iso),
        )
        created.append({"id": doc_id, "originalName": clean_name, "sizeBytes": len(raw), "fileGroup": grp})
    conn.commit()
    return jsonify({"documents": created}), 201


@app.get("/api/documents/<doc_id>/content")
@require_auth
def get_document_content(doc_id: str):
    row = get_db().execute(
        "SELECT * FROM documents WHERE id = ? AND user_id = ?", (doc_id, g.user["id"])
    ).fetchone()
    if not row:
        return jsonify({"error": "Document not found."}), 404
    abs_path = (STORAGE_ROOT / row["storage_path"]).resolve()
    if STORAGE_ROOT.resolve() not in abs_path.parents or not abs_path.exists():
        return jsonify({"error": "Encrypted file missing."}), 404
    plaintext = decrypt_buffer(abs_path.read_bytes(), g.user["id"], row["id"])
    if not hmac.compare_digest(hashlib.sha256(plaintext).hexdigest(), row["sha256"]):
        return jsonify({"error": "Integrity check failed."}), 500
    disp = "attachment" if request.args.get("download") == "1" else "inline"
    resp = Response(plaintext, mimetype=row["mime_type"])
    resp.headers["Content-Disposition"] = f'{disp}; filename="{secure_filename(row["original_name"])}"'
    resp.headers["Cache-Control"] = "no-store, private"
    return resp


@app.delete("/api/documents/<doc_id>")
@require_auth
def delete_doc(doc_id: str):
    conn = get_db()
    row = conn.execute(
        "SELECT id, storage_path FROM documents WHERE id = ? AND user_id = ?", (doc_id, g.user["id"])
    ).fetchone()
    if not row:
        return jsonify({"error": "Document not found."}), 404
    abs_path = (STORAGE_ROOT / row["storage_path"]).resolve()
    if STORAGE_ROOT.resolve() in abs_path.parents and abs_path.exists():
        abs_path.unlink()
    conn.execute("DELETE FROM documents WHERE id = ? AND user_id = ?", (doc_id, g.user["id"]))
    conn.commit()
    return jsonify({"ok": True})


_VERHOEFF_D = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
    [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
    [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
    [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
    [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
    [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
    [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
    [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
    [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
]
_VERHOEFF_P = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
    [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
    [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
    [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
    [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
    [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
    [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
]


def is_valid_verhoeff(digits: str) -> bool:
    if not re.fullmatch(r"[2-9]\d{11}", digits):
        return False
    c = 0
    for i, ch in enumerate(reversed(digits)):
        c = _VERHOEFF_D[c][_VERHOEFF_P[i % 8][int(ch)]]
    return c == 0


def extract_smart_information_py(raw_text: str) -> dict:
    text = raw_text.replace("\r\n", "\n")
    lower = text.lower()
    has_aadhaar_ctx = bool(
        re.search(r"\b(aadhaar|aadhar|uidai|unique identification|government of india|yob|year of birth)\b", lower)
    )
    has_pan_ctx = bool(
        re.search(r"\b(permanent account number|income tax department|govt\.?\s*of\s*india|pan|father'?s name)\b", lower)
    )
    fields = []
    seen = set()

    def push(key: str, label: str, value: str, verified: bool, confidence: str, note: str = ""):
        val = value.strip()
        if not val:
            return
        dedupe = f"{key}::{val.lower()}"
        if dedupe in seen:
            return
        seen.add(dedupe)
        item = {"id": f"{key}-{len(fields)+1}", "key": key, "label": label, "value": val, "verified": verified, "confidence": confidence}
        if note:
            item["note"] = note
        fields.append(item)

    for pan in re.findall(r"\b[A-Z]{5}[0-9]{4}[A-Z]\b", text.upper()):
        if pan[3] in "PCHFATBLJG":
            push("pan_number", "PAN Number", pan, True, "high", "Valid 10-character PAN format")

    for m in re.finditer(r"(?<!\d)([2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4})(?!\d)", text):
        digits = re.sub(r"\D", "", m.group(1))
        if len(digits) != 12:
            continue
        ctx = text[max(0, m.start() - 32) : m.end() + 16]
        if re.search(r"(?:\+91|phone|mobile|tel|vid|order|invoice|account|ref)", ctx, re.I):
            continue
        formatted = f"{digits[:4]} {digits[4:8]} {digits[8:]}"
        if is_valid_verhoeff(digits):
            push("aadhaar_number", "Aadhaar Number", formatted, True, "high", "Verhoeff checksum verified")
        elif has_aadhaar_ctx:
            push("aadhaar_number", "Aadhaar Number", formatted, False, "review", "Checksum mismatch — review OCR digits")

    for m in re.finditer(r"(?:date\s*of\s*birth|d\.?o\.?b\.?|birth\s*date)[^0-9]{0,16}(\d{2}[\/\-.]\d{2}[\/\-.]\d{4})", text, re.I):
        push("dob", "Date of Birth", m.group(1).replace("-", "/").replace(".", "/"), True, "high")

    for m in re.finditer(r"(?:father'?s?\s*name|s/o|d/o|w/o)\s*[:\-]?\s*([A-Za-z.\s']{3,60})", text, re.I):
        push("father_name", "Father's Name", m.group(1).strip(), True, "high")

    for m in re.finditer(r"(?:^|\b)(?:candidate\s*name|student\s*name|holder\s*name|full\s*name|name)\s*[:\-]\s*([A-Za-z.\s']{3,60})", text, re.I | re.M):
        if "father" not in m.group(0).lower():
            push("name", "Name", m.group(1).strip(), True, "high")
            break

    detected = "aadhaar" if has_aadhaar_ctx else ("pan" if has_pan_ctx else "general")
    return {"detectedType": detected, "fields": fields}


def run_server_ocr(plaintext: bytes, ext: str) -> tuple[str, int, str]:
    if ext in ("txt", "md", "csv"):
        return plaintext.decode("utf-8", errors="replace").strip(), 1, "utf8-text"
    if ext == "docx":
        import docx  # python-docx
        document = docx.Document(io.BytesIO(plaintext))
        text = "\n".join(p.text for p in document.paragraphs if p.text.strip())
        return text.strip(), 1, "python-docx"
    if ext in ("jpg", "jpeg", "png", "webp", "gif"):
        import pytesseract
        from PIL import Image
        img = Image.open(io.BytesIO(plaintext))
        return pytesseract.image_to_string(img, lang="eng").strip(), 1, "pytesseract"
    if ext == "pdf":
        import fitz  # PyMuPDF
        import pytesseract
        from PIL import Image
        pdf_doc = fitz.open(stream=plaintext, filetype="pdf")
        page_count = len(pdf_doc)
        digital_text = "\n\n".join(page.get_text() for page in pdf_doc).strip()
        if len(re.sub(r"\s+", "", digital_text)) >= 25:
            return digital_text, page_count, "pymupdf-text"
        ocr_pages = []
        for page in pdf_doc[:15]:
            pix = page.get_pixmap(dpi=200)
            img = Image.open(io.BytesIO(pix.tobytes("png")))
            ocr_pages.append(pytesseract.image_to_string(img, lang="eng").strip())
        return "\n\n--- Page Break ---\n\n".join(p for p in ocr_pages if p), page_count, "pymupdf-tesseract"
    return "", 1, "unsupported"


def encrypt_ocr_json(payload_json: str, user_id: str, doc_id: str) -> bytes:
    iv = os.urandom(12)
    aesgcm = AESGCM(derive_user_key(user_id))
    aad = f"{user_id}:{doc_id}:ocr".encode("utf-8")
    ct_and_tag = aesgcm.encrypt(iv, payload_json.encode("utf-8"), aad)
    return iv + ct_and_tag[-16:] + ct_and_tag[:-16]


def decrypt_ocr_json(payload: bytes, user_id: str, doc_id: str) -> str:
    iv, tag, ct = payload[:12], payload[12:28], payload[28:]
    aesgcm = AESGCM(derive_user_key(user_id))
    aad = f"{user_id}:{doc_id}:ocr".encode("utf-8")
    return aesgcm.decrypt(iv, ct + tag, aad).decode("utf-8")


@app.get("/api/documents/<doc_id>/ocr")
@require_auth
def get_doc_ocr(doc_id: str):
    row = get_db().execute(
        "SELECT * FROM document_ocr WHERE document_id = ? AND user_id = ?", (doc_id, g.user["id"])
    ).fetchone()
    if not row:
        return jsonify({"exists": False, "ocr": None})
    parsed = json.loads(decrypt_ocr_json(bytes(row["encrypted_payload"]), g.user["id"], doc_id))
    return jsonify(
        {
            "exists": True,
            "ocr": {
                "documentId": doc_id,
                "rawText": parsed.get("rawText", ""),
                "fields": parsed.get("fields", []),
                "detectedType": row["detected_type"],
                "engine": row["engine"],
                "pageCount": row["page_count"],
                "createdAt": row["created_at"],
                "updatedAt": row["updated_at"],
            },
        }
    )


@app.post("/api/documents/<doc_id>/ocr")
@require_auth
def create_doc_ocr(doc_id: str):
    conn = get_db()
    doc = conn.execute(
        "SELECT * FROM documents WHERE id = ? AND user_id = ?", (doc_id, g.user["id"])
    ).fetchone()
    if not doc:
        return jsonify({"error": "Document not found."}), 404

    data = request.get_json(silent=True) or {}
    if isinstance(data.get("rawText"), str):
        raw_text = data["rawText"][:500000]
        engine = str(data.get("engine") or "tesseract-ocr")[:48]
        page_count = int(data.get("pageCount") or 1)
    else:
        abs_path = (STORAGE_ROOT / doc["storage_path"]).resolve()
        plaintext = decrypt_buffer(abs_path.read_bytes(), g.user["id"], doc["id"])
        raw_text, page_count, engine = run_server_ocr(plaintext, doc["extension"])

    smart = extract_smart_information_py(raw_text)
    encrypted = encrypt_ocr_json(
        json.dumps({"rawText": raw_text, "fields": smart["fields"]}), g.user["id"], doc_id
    )
    now_iso = datetime.now(timezone.utc).isoformat()
    conn.execute(
        """
        INSERT INTO document_ocr (document_id, user_id, encrypted_payload, engine, page_count, detected_type, field_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(document_id) DO UPDATE SET
          encrypted_payload = excluded.encrypted_payload,
          engine = excluded.engine,
          page_count = excluded.page_count,
          detected_type = excluded.detected_type,
          field_count = excluded.field_count,
          updated_at = excluded.updated_at
        """,
        (doc_id, g.user["id"], encrypted, engine, page_count, smart["detectedType"], len(smart["fields"]), now_iso, now_iso),
    )
    conn.commit()
    return jsonify(
        {
            "ocr": {
                "documentId": doc_id,
                "rawText": raw_text,
                "fields": smart["fields"],
                "detectedType": smart["detectedType"],
                "engine": engine,
                "pageCount": page_count,
                "createdAt": now_iso,
                "updatedAt": now_iso,
            }
        }
    )


@app.put("/api/documents/<doc_id>/ocr")
@require_auth
def update_doc_ocr(doc_id: str):
    conn = get_db()
    doc = conn.execute(
        "SELECT id FROM documents WHERE id = ? AND user_id = ?", (doc_id, g.user["id"])
    ).fetchone()
    if not doc:
        return jsonify({"error": "Document not found."}), 404
    data = request.get_json(silent=True) or {}
    raw_text = str(data.get("rawText") or "")[:500000]
    if data.get("reparse") or not isinstance(data.get("fields"), list):
        smart = extract_smart_information_py(raw_text)
        fields = smart["fields"]
        detected_type = smart["detectedType"]
    else:
        fields = data["fields"][:60]
        detected_type = "general"
    encrypted = encrypt_ocr_json(json.dumps({"rawText": raw_text, "fields": fields}), g.user["id"], doc_id)
    now_iso = datetime.now(timezone.utc).isoformat()
    conn.execute(
        """
        INSERT INTO document_ocr (document_id, user_id, encrypted_payload, engine, page_count, detected_type, field_count, created_at, updated_at)
        VALUES (?, ?, ?, 'manual-edit', 1, ?, ?, ?, ?)
        ON CONFLICT(document_id) DO UPDATE SET
          encrypted_payload = excluded.encrypted_payload,
          detected_type = excluded.detected_type,
          field_count = excluded.field_count,
          updated_at = excluded.updated_at
        """,
        (doc_id, g.user["id"], encrypted, detected_type, len(fields), now_iso, now_iso),
    )
    conn.commit()
    return jsonify({"ocr": {"documentId": doc_id, "rawText": raw_text, "fields": fields, "detectedType": detected_type, "engine": "manual-edit", "pageCount": 1, "createdAt": now_iso, "updatedAt": now_iso}})


@app.delete("/api/documents/<doc_id>/ocr")
@require_auth
def delete_doc_ocr(doc_id: str):
    conn = get_db()
    conn.execute("DELETE FROM document_ocr WHERE document_id = ? AND user_id = ?", (doc_id, g.user["id"]))
    conn.commit()
    return jsonify({"ok": True})


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.getenv("PORT", "5000")), debug=False)
