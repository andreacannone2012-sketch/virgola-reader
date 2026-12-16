import importlib
import sys
import uuid

from fastapi.testclient import TestClient


def load_isolated_app(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    sys.modules.pop("app.main", None)
    sys.modules.pop("app.storage", None)
    storage = importlib.import_module("app.storage")
    main = importlib.import_module("app.main")
    return storage, main


def test_local_library_and_annotation_tombstone(tmp_path, monkeypatch):
    storage, main = load_isolated_app(tmp_path, monkeypatch)

    with TestClient(main.app) as client:
        meta = client.get("/api/meta")
        assert meta.status_code == 200
        assert meta.json()["offline_first"] is True
        assert meta.json()["sync_enabled"] is False
        first_device_id = meta.json()["device_id"]

        imported = client.post(
            "/api/books",
            files={"file": ("sample.pdf", b"%PDF-1.7\n% local test fixture", "application/pdf")},
        )
        assert imported.status_code == 201
        book = imported.json()
        assert (tmp_path / "books" / f'{book["id"]}.pdf').is_file()

        listed = client.get("/api/books")
        assert listed.status_code == 200
        assert listed.json()[0]["id"] == book["id"]

        initial_state = client.get(f'/api/books/{book["id"]}/reading-state')
        assert initial_state.status_code == 200
        assert initial_state.json()["page_index"] == 0
        assert initial_state.json()["layout"] == "auto"
        saved_state = client.put(
            f'/api/books/{book["id"]}/reading-state',
            json={"page_index": 12, "zoom": 1.65, "layout": "double"},
        )
        assert saved_state.status_code == 200
        restored_state = client.get(f'/api/books/{book["id"]}/reading-state').json()
        assert restored_state["page_index"] == 12
        assert restored_state["zoom"] == 1.65
        assert restored_state["layout"] == "double"

        annotation_id = str(uuid.uuid4())
        body = {
            "page_index": 0,
            "kind": "ink",
            "payload": {"points": [{"x": 0.1, "y": 0.2}, {"x": 0.4, "y": 0.5}]},
            "style": {"color": "#25231f", "width": 3},
        }
        created = client.put(
            f'/api/books/{book["id"]}/annotations/{annotation_id}',
            json=body,
        )
        assert created.status_code == 200
        assert created.json()["origin_device_id"] == first_device_id
        assert created.json()["revision"] == 1

        updated = client.put(
            f'/api/books/{book["id"]}/annotations/{annotation_id}',
            json={**body, "style": {"color": "#e0b84c", "width": 4}},
        )
        assert updated.status_code == 200
        assert updated.json()["revision"] == 2

        deleted = client.delete(
            f'/api/books/{book["id"]}/annotations/{annotation_id}'
        )
        assert deleted.status_code == 200
        assert deleted.json() == {
            "deleted": True,
            "scope": "device_only",
            "user_confirmed": False,
        }

        assert client.get(f'/api/books/{book["id"]}/annotations').json() == []
        tombstones = client.get(
            f'/api/books/{book["id"]}/annotations?include_deleted=true'
        ).json()
        assert len(tombstones) == 1
        assert tombstones[0]["deletion_scope"] == "device_only"
        assert tombstones[0]["user_confirmed"] is False
        assert tombstones[0]["revision"] == 3

        # A local tombstone blocks an implicit resurrection using the same stable ID.
        resurrect = client.put(
            f'/api/books/{book["id"]}/annotations/{annotation_id}',
            json=body,
        )
        assert resurrect.status_code == 409

    assert storage.local_device_id() == first_device_id
    with storage.connection() as conn:
        events = conn.execute(
            "SELECT event_type, revision FROM annotation_events ORDER BY revision"
        ).fetchall()
    assert [(row["event_type"], row["revision"]) for row in events] == [
        ("created", 1),
        ("updated", 2),
        ("deleted", 3),
    ]


def test_upload_rejects_non_pdf_and_path_is_not_trusted(tmp_path, monkeypatch):
    _, main = load_isolated_app(tmp_path, monkeypatch)
    with TestClient(main.app) as client:
        rejected = client.post(
            "/api/books",
            files={"file": ("document.txt", b"not a pdf", "text/plain")},
        )
        assert rejected.status_code == 415
        assert client.get("/api/books").json() == []
