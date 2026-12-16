from __future__ import annotations

import json
import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

DATA_DIR = Path(os.environ.get("DATA_DIR", "/data")).resolve()
BOOKS_DIR = DATA_DIR / "books"
DB_PATH = DATA_DIR / "virgola-reader.sqlite3"
DEVICE_FILE = DATA_DIR / "device.json"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def ensure_data_dir() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    BOOKS_DIR.mkdir(parents=True, exist_ok=True)


def local_device_id() -> str:
    ensure_data_dir()
    if DEVICE_FILE.exists():
        try:
            stored = json.loads(DEVICE_FILE.read_text(encoding="utf-8"))
            if isinstance(stored.get("device_id"), str):
                uuid.UUID(stored["device_id"])
                return stored["device_id"]
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            pass

    device_id = str(uuid.uuid4())
    temporary = DEVICE_FILE.with_suffix(".tmp")
    temporary.write_text(json.dumps({"device_id": device_id}), encoding="utf-8")
    temporary.replace(DEVICE_FILE)
    return device_id


@contextmanager
def connection() -> Iterator[sqlite3.Connection]:
    ensure_data_dir()
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def initialize_database() -> None:
    with connection() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS books (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                original_name TEXT NOT NULL,
                stored_name TEXT NOT NULL UNIQUE,
                size_bytes INTEGER NOT NULL,
                sha256 TEXT NOT NULL,
                added_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_books_added_at
                ON books(added_at DESC);

            CREATE TABLE IF NOT EXISTS reading_state (
                book_id TEXT PRIMARY KEY REFERENCES books(id),
                page_index INTEGER NOT NULL DEFAULT 0 CHECK(page_index >= 0),
                zoom REAL NOT NULL DEFAULT 1.0 CHECK(zoom >= 0.4 AND zoom <= 4.0),
                layout TEXT NOT NULL DEFAULT 'auto' CHECK(layout IN ('auto', 'single', 'double')),
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS annotations (
                id TEXT PRIMARY KEY,
                book_id TEXT NOT NULL REFERENCES books(id),
                page_index INTEGER NOT NULL CHECK(page_index >= 0),
                kind TEXT NOT NULL CHECK(kind IN ('ink', 'highlight', 'text', 'image')),
                payload_json TEXT NOT NULL,
                style_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                origin_device_id TEXT NOT NULL,
                revision INTEGER NOT NULL DEFAULT 1,
                deleted_at TEXT,
                deletion_scope TEXT NOT NULL DEFAULT 'device_only'
                    CHECK(deletion_scope IN ('device_only', 'all_devices')),
                user_confirmed INTEGER NOT NULL DEFAULT 0
                    CHECK(user_confirmed IN (0, 1))
            );

            CREATE INDEX IF NOT EXISTS idx_annotations_book_page
                ON annotations(book_id, page_index, deleted_at);

            CREATE TABLE IF NOT EXISTS annotation_events (
                event_id TEXT PRIMARY KEY,
                annotation_id TEXT NOT NULL,
                book_id TEXT NOT NULL,
                event_type TEXT NOT NULL CHECK(event_type IN ('created', 'updated', 'deleted')),
                revision INTEGER NOT NULL,
                payload_json TEXT NOT NULL,
                device_id TEXT NOT NULL,
                occurred_at TEXT NOT NULL,
                deletion_scope TEXT,
                user_confirmed INTEGER NOT NULL DEFAULT 0
            );

            CREATE INDEX IF NOT EXISTS idx_annotation_events_book
                ON annotation_events(book_id, occurred_at);
            """
        )


def json_load(value: str) -> Any:
    return json.loads(value)
