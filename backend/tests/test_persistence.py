import pytest
from fastapi.testclient import TestClient

from backend.database.connection import configure_database, init_db
from backend.database.base import Base
from backend.main import app
from backend.database import connection

@pytest.fixture()
def client(tmp_path):
    db_file = tmp_path / "test_marketpulse.db"
    configure_database(f"sqlite:///{db_file.as_posix()}")
    Base.metadata.drop_all(bind=connection.engine)
    init_db()
    with TestClient(app) as test_client:
        yield test_client
    Base.metadata.drop_all(bind=connection.engine)
    connection.engine.dispose()

def test_session_and_document_crud(client):
    response = client.post("/api/sessions", json={
        "name": "Reliance Research",
        "description": "Quarterly financial research"
    })
    assert response.status_code == 201
    session = response.json()
    session_id = session["id"]

    assert client.get("/api/sessions").status_code == 200
    assert client.get(f"/api/sessions/{session_id}").json()["name"] == "Reliance Research"

    doc_response = client.post(f"/api/sessions/{session_id}/documents", json={
        "title": "Q3 Results",
        "company": "Reliance Industries",
        "documentType": "annual_report",
        "fileName": "reliance_q3.pdf",
        "fileSize": 12345,
        "fileMimeType": "application/pdf"
    })
    assert doc_response.status_code == 201
    document = doc_response.json()
    assert document["sessionId"] == session_id
    assert len(client.get(f"/api/sessions/{session_id}/documents").json()) == 1

    update = client.patch(f"/api/sessions/{session_id}", json={"name": "Reliance Updated"})
    assert update.status_code == 200
    assert update.json()["name"] == "Reliance Updated"

    assert client.delete(f"/api/documents/{document['id']}").status_code == 204
    assert client.delete(f"/api/sessions/{session_id}").status_code == 204
    assert client.get(f"/api/sessions/{session_id}").status_code == 404

def test_missing_session_and_invalid_document(client):
    assert client.get("/api/sessions/not-real").status_code == 404
    response = client.post("/api/sessions/not-real/documents", json={"fileName": "x.pdf"})
    assert response.status_code == 404
    response = client.post("/api/sessions", json={"name": ""})
    assert response.status_code == 422
