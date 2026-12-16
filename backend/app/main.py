from __future__ import annotations

import hashlib
import json
import os
import uuid
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .storage import (
    BOOKS_DIR,
    connection,
    initialize_database,
    json_load,
    local_device_id,
    now_iso,
)

MAX_UPLOAD_BYTES = int(os.environ.get("MAX_UPLOAD_MB", "500")) * 1024 * 1024
STATIC_DIR = Path("/app/static")

app = FastAPI(title="Virgola Reader", version="0.1.0", docs_url=None, redoc_url=None)


@app.on_event("startup")
def startup() -> None:
    initialize_database()
    local_device_id()


class ReadingStateWrite(BaseModel):
    page_index: int = Field(ge=0)
    zoom: float = Field(ge=0.4, le=4.0)
    layout: Literal["auto", "single", "double"]


class AnnotationWrite(BaseModel):
    page_index: int = Field(ge=0)
    kind: Literal["ink", "highlight", "text", "image"]
    payload: dict[str, Any]
    style: dict[str, Any] = Field(default_factory=dict)


def require_book(book_id: str) -> dict[str, Any]:
    try:
        uuid.UUID(book_id)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Libro non trovato") from exc

    with connection() as conn:
        row = conn.execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Libro non trovato")
    return dict(row)


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "virgola-reader"}


@app.get("/api/meta")
def metadata() -> dict[str, Any]:
    return {
        "device_id": local_device_id(),
        "sync_enabled": False,
        "offline_first": True,
        "version": app.version,
    }


@app.get("/api/books")
def list_books() -> list[dict[str, Any]]:
    with connection() as conn:
        rows = conn.execute(
            """
            SELECT id, title, original_name, size_bytes, sha256, added_at
            FROM books ORDER BY added_at DESC
            """
        ).fetchall()
    return [dict(row) for row in rows]


@app.post("/api/books", status_code=201)
async def import_book(file: UploadFile = File(...)) -> dict[str, Any]:
    original_name = Path(file.filename or "libro.pdf").name
    if Path(original_name).suffix.lower() != ".pdf":
        raise HTTPException(status_code=415, detail="È possibile importare soltanto file PDF")

    book_id = str(uuid.uuid4())
    stored_name = f"{book_id}.pdf"
    destination = BOOKS_DIR / stored_name
    temporary = BOOKS_DIR / f".{book_id}.upload"
    digest = hashlib.sha256()
    size = 0
    header = b""

    try:
        with temporary.open("wb") as target:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail=f"PDF troppo grande (limite {MAX_UPLOAD_BYTES // (1024 * 1024)} MB)",
                    )
                if len(header) < 5:
                    header += chunk[: 5 - len(header)]
                digest.update(chunk)
                target.write(chunk)

        if header != b"%PDF-":
            raise HTTPException(status_code=415, detail="Il file non sembra essere un PDF valido")
        if size == 0:
            raise HTTPException(status_code=400, detail="Il file è vuoto")

        sha256 = digest.hexdigest()
        with connection() as conn:
            duplicate = conn.execute(
                "SELECT id, title, original_name, size_bytes, sha256, added_at FROM books WHERE sha256 = ?",
                (sha256,),
            ).fetchone()
            if duplicate:
                temporary.unlink(missing_ok=True)
                return {**dict(duplicate), "duplicate": True}

            title = Path(original_name).stem.strip() or "Libro senza titolo"
            added_at = now_iso()
            temporary.replace(destination)
            conn.execute(
                """
                INSERT INTO books (id, title, original_name, stored_name, size_bytes, sha256, added_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (book_id, title, original_name, stored_name, size, sha256, added_at),
            )

        return {
            "id": book_id,
            "title": title,
            "original_name": original_name,
            "size_bytes": size,
            "sha256": sha256,
            "added_at": added_at,
            "duplicate": False,
        }
    except HTTPException:
        temporary.unlink(missing_ok=True)
        raise
    except OSError as exc:
        temporary.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail="Impossibile salvare il PDF") from exc
    finally:
        await file.close()


@app.get("/api/books/{book_id}/file")
def book_file(book_id: str) -> FileResponse:
    book = require_book(book_id)
    file_path = BOOKS_DIR / book["stored_name"]
    if not file_path.is_file():
        raise HTTPException(status_code=404, detail="File PDF non trovato sul disco")
    safe_name = quote(book["original_name"])
    return FileResponse(
        file_path,
        media_type="application/pdf",
        headers={"Content-Disposition": f"inline; filename*=UTF-8''{safe_name}"},
    )


@app.get("/api/books/{book_id}/reading-state")
def get_reading_state(book_id: str) -> dict[str, Any]:
    require_book(book_id)
    with connection() as conn:
        row = conn.execute(
            "SELECT page_index, zoom, layout, updated_at FROM reading_state WHERE book_id = ?",
            (book_id,),
        ).fetchone()
    if row is None:
        return {"book_id": book_id, "page_index": 0, "zoom": 1.0, "layout": "auto", "updated_at": None}
    return {"book_id": book_id, **dict(row)}


@app.put("/api/books/{book_id}/reading-state")
def save_reading_state(book_id: str, data: ReadingStateWrite) -> dict[str, Any]:
    require_book(book_id)
    timestamp = now_iso()
    with connection() as conn:
        conn.execute(
            """
            INSERT INTO reading_state (book_id, page_index, zoom, layout, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(book_id) DO UPDATE SET
                page_index = excluded.page_index,
                zoom = excluded.zoom,
                layout = excluded.layout,
                updated_at = excluded.updated_at
            """,
            (book_id, data.page_index, data.zoom, data.layout, timestamp),
        )
    return {
        "book_id": book_id,
        "page_index": data.page_index,
        "zoom": data.zoom,
        "layout": data.layout,
        "updated_at": timestamp,
    }


@app.get("/api/books/{book_id}/annotations")
def list_annotations(book_id: str, include_deleted: bool = False) -> list[dict[str, Any]]:
    require_book(book_id)
    clause = "" if include_deleted else "AND deleted_at IS NULL"
    with connection() as conn:
        rows = conn.execute(
            f"""
            SELECT * FROM annotations
            WHERE book_id = ? {clause}
            ORDER BY page_index, created_at
            """,
            (book_id,),
        ).fetchall()

    result: list[dict[str, Any]] = []
    for row in rows:
        item = dict(row)
        item["payload"] = json_load(item.pop("payload_json"))
        item["style"] = json_load(item.pop("style_json"))
        item["user_confirmed"] = bool(item["user_confirmed"])
        result.append(item)
    return result


@app.put("/api/books/{book_id}/annotations/{annotation_id}")
def write_annotation(book_id: str, annotation_id: str, data: AnnotationWrite) -> dict[str, Any]:
    require_book(book_id)
    try:
        uuid.UUID(annotation_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="ID annotazione non valido") from exc

    timestamp = now_iso()
    device_id = local_device_id()
    payload_json = json.dumps(data.payload, ensure_ascii=False, separators=(",", ":"))
    style_json = json.dumps(data.style, ensure_ascii=False, separators=(",", ":"))

    with connection() as conn:
        existing = conn.execute(
            "SELECT * FROM annotations WHERE id = ? AND book_id = ?",
            (annotation_id, book_id),
        ).fetchone()

        if existing and existing["deleted_at"] is not None:
            raise HTTPException(
                status_code=409,
                detail="Annotazione eliminata localmente: non può essere ricreata automaticamente",
            )

        if existing:
            revision = int(existing["revision"]) + 1
            created_at = existing["created_at"]
            event_type = "updated"
            conn.execute(
                """
                UPDATE annotations
                SET page_index = ?, kind = ?, payload_json = ?, style_json = ?,
                    updated_at = ?, revision = ?
                WHERE id = ? AND book_id = ?
                """,
                (
                    data.page_index, data.kind, payload_json, style_json,
                    timestamp, revision, annotation_id, book_id,
                ),
            )
        else:
            revision = 1
            created_at = timestamp
            event_type = "created"
            conn.execute(
                """
                INSERT INTO annotations (
                    id, book_id, page_index, kind, payload_json, style_json,
                    created_at, updated_at, origin_device_id, revision
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    annotation_id, book_id, data.page_index, data.kind,
                    payload_json, style_json, created_at, timestamp, device_id, revision,
                ),
            )

        conn.execute(
            """
            INSERT INTO annotation_events (
                event_id, annotation_id, book_id, event_type, revision,
                payload_json, device_id, occurred_at, deletion_scope, user_confirmed
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)
            """,
            (
                str(uuid.uuid4()), annotation_id, book_id, event_type, revision,
                json.dumps(
                    {
                        "page_index": data.page_index,
                        "kind": data.kind,
                        "payload": data.payload,
                        "style": data.style,
                    },
                    ensure_ascii=False,
                    separators=(",", ":"),
                ),
                device_id, timestamp,
            ),
        )

    return {
        "id": annotation_id,
        "book_id": book_id,
        "page_index": data.page_index,
        "kind": data.kind,
        "payload": data.payload,
        "style": data.style,
        "created_at": created_at,
        "updated_at": timestamp,
        "origin_device_id": device_id,
        "revision": revision,
        "deleted_at": None,
        "deletion_scope": "device_only",
        "user_confirmed": False,
    }


@app.delete("/api/books/{book_id}/annotations/{annotation_id}")
def delete_annotation(book_id: str, annotation_id: str) -> dict[str, Any]:
    require_book(book_id)
    timestamp = now_iso()
    device_id = local_device_id()

    with connection() as conn:
        existing = conn.execute(
            "SELECT * FROM annotations WHERE id = ? AND book_id = ?",
            (annotation_id, book_id),
        ).fetchone()

        if existing is None:
            raise HTTPException(status_code=404, detail="Annotazione non trovata")
        if existing["deleted_at"] is not None:
            return {"deleted": True, "scope": "device_only", "already_deleted": True}

        revision = int(existing["revision"]) + 1
        snapshot = {
            "page_index": existing["page_index"],
            "kind": existing["kind"],
            "payload": json_load(existing["payload_json"]),
            "style": json_load(existing["style_json"]),
        }
        conn.execute(
            """
            UPDATE annotations
            SET deleted_at = ?, updated_at = ?, revision = ?,
                deletion_scope = 'device_only', user_confirmed = 0
            WHERE id = ? AND book_id = ?
            """,
            (timestamp, timestamp, revision, annotation_id, book_id),
        )
        conn.execute(
            """
            INSERT INTO annotation_events (
                event_id, annotation_id, book_id, event_type, revision,
                payload_json, device_id, occurred_at, deletion_scope, user_confirmed
            ) VALUES (?, ?, ?, 'deleted', ?, ?, ?, ?, 'device_only', 0)
            """,
            (
                str(uuid.uuid4()), annotation_id, book_id, revision,
                json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")),
                device_id, timestamp,
            ),
        )

    return {"deleted": True, "scope": "device_only", "user_confirmed": False}


if STATIC_DIR.is_dir():
    app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="frontend")
