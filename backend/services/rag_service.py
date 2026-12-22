"""ChromaDB indexing and retrieval with an explicitly configured embedding model."""

from __future__ import annotations

import hashlib
import os
from functools import lru_cache

DB_PATH = os.getenv("CHROMA_DB_PATH", r"D:\MarketPulse-vector-db")
COLLECTION_NAME = os.getenv("CHROMA_COLLECTION_NAME", "financial_documents_all_minilm_l6_v2_v1")
EMBEDDING_MODEL_NAME = os.getenv(
    "EMBEDDING_MODEL_NAME", "sentence-transformers/all-MiniLM-L6-v2"
)
# Increment this value if preprocessing or embedding behavior changes.
EMBEDDING_MODEL_VERSION = os.getenv("EMBEDDING_MODEL_VERSION", "1")
EMBEDDING_DEVICE = os.getenv("EMBEDDING_DEVICE", "cpu")

_client = None
_collection = None


@lru_cache(maxsize=1)
def _get_embedding_function():
    """Create one explicit Sentence Transformers embedding function per process."""
    from chromadb.utils.embedding_functions import SentenceTransformerEmbeddingFunction

    return SentenceTransformerEmbeddingFunction(
        model_name=EMBEDDING_MODEL_NAME,
        device=EMBEDDING_DEVICE,
    )


def _get_collection():
    """Load Chroma and its configured embedding function only when needed."""
    global _client, _collection
    if _collection is None:
        import chromadb

        _client = chromadb.PersistentClient(path=DB_PATH)
        _collection = _client.get_or_create_collection(
            name=COLLECTION_NAME,
            embedding_function=_get_embedding_function(),
            metadata={
                "hnsw:space": "cosine",
                "embedding_model": EMBEDDING_MODEL_NAME,
                "embedding_model_version": EMBEDDING_MODEL_VERSION,
            },
        )
    return _collection


def _make_chunks(text, chunk_size=1200, overlap=200):
    text = str(text).strip()
    if not text:
        return []

    chunks = []
    start = 0

    while start < len(text):
        end = min(start + chunk_size, len(text))
        piece = text[start:end].strip()

        if piece:
            chunks.append(piece)

        if end >= len(text):
            break

        start = end - overlap

    return chunks


def _document_sections(extracted):
    """
    Build vector-indexable narrative sections only.

    Structured financial tables are deliberately excluded from Chroma text
    chunks. They remain available in extracted["tables"] for the structured
    retrieval layer that will be added next.
    """
    sections = []

    if extracted.get("pages"):
        for page in extracted["pages"]:
            narrative = page.get("semantic_text")
            if narrative is None:
                # Backward compatibility for documents extracted before v2.
                narrative = page.get("text", "")
            if str(narrative).strip():
                sections.append((f"Page {page['page']}", narrative))

    elif extracted.get("semantic_content"):
        sections.append(("Document narrative", extracted["semantic_content"]))

    elif extracted.get("sheets") or extracted.get("rows") or extracted.get("tables"):
        # Older extraction payloads may not include semantic_content. Do not
        # silently flatten financial rows into embeddings.
        sections.append((
            "Structured data index",
            "This document contains structured financial tables. "
            "Use structured table retrieval for exact row and column values."
        ))

    else:
        sections.append(("Document", extracted.get("content", "")))

    return sections


def index_document(extracted, document_id):
    sections = _document_sections(extracted)

    ids, documents, metadatas = [], [], []

    for section_name, section_text in sections:
        for index, chunk in enumerate(_make_chunks(section_text)):
            chunk_id = hashlib.sha256(
                f"{document_id}:{section_name}:{index}".encode("utf-8")
            ).hexdigest()

            ids.append(chunk_id)
            documents.append(chunk)
            metadatas.append({
                "document_id": str(document_id),
                "source": str(extracted.get("filename", "unknown")),
                "section": str(section_name),
                "chunk": int(index),
                "embedding_model": EMBEDDING_MODEL_NAME,
                "embedding_model_version": EMBEDDING_MODEL_VERSION,
            })

    if not documents:
        raise ValueError("No text chunks available for vector indexing.")

    _get_collection().upsert(
        ids=ids,
        documents=documents,
        metadatas=metadatas,
    )

    return {
        "indexed_chunks": len(documents),
        "collection": COLLECTION_NAME,
        "embedding_model": EMBEDDING_MODEL_NAME,
        "embedding_model_version": EMBEDDING_MODEL_VERSION,
    }


def retrieve_context(query, document_id, top_k=6):
    collection = _get_collection()
    available = collection.count()
    if available <= 0:
        return []
    result = collection.query(
        query_texts=[query],
        n_results=min(max(1, int(top_k)), available),
        where={"document_id": str(document_id)},
    )

    documents = result.get("documents", [[]])[0]
    metadatas = result.get("metadatas", [[]])[0]

    return [
        {
            "text": text,
            "source": metadata.get("source"),
            "section": metadata.get("section"),
            "chunk": metadata.get("chunk"),
        }
        for text, metadata in zip(documents, metadatas)
    ]
