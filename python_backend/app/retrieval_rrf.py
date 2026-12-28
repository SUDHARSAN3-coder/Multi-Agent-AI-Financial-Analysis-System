"""Hybrid retrieval: metadata filtering + BM25 + semantic cosine + Reciprocal Rank Fusion (RRF) + reranker hook.

All scoring is pure Python stdlib so unit tests run cleanly without external services.
"""
from __future__ import annotations

import math
import re
from collections import Counter
from typing import Callable, Optional

STOPWORDS = {
    "the", "and", "for", "that", "with", "this", "from", "are", "was", "were",
    "have", "has", "had", "not", "but", "our", "their", "its", "which", "into",
    "of", "in", "on", "to", "a", "an", "is", "as", "by", "at",
}

TOKEN_RE = re.compile(r"[a-z0-9]+(?:\.[0-9]+)?", re.IGNORECASE)


def tokenize(text: str) -> list[str]:
    cleaned = re.sub(r"(?<=\d),(?=\d)", "", str(text or ""))
    return [t.lower() for t in TOKEN_RE.findall(cleaned) if len(t) > 1 and t.lower() not in STOPWORDS]


def apply_metadata_filters(chunks: list[dict[str, object]], filters: Optional[dict[str, object]] = None) -> list[dict[str, object]]:
    if not filters:
        return list(chunks)
    out: list[dict[str, object]] = []
    for ch in chunks:
        if filters.get("document_id") and ch.get("document_id") != filters["document_id"]:
            continue
        if filters.get("company_name"):
            target = str(filters["company_name"]).lower()
            actual = str(ch.get("company_name") or "").lower()
            if target not in actual:
                continue
        if filters.get("statement_type") and str(ch.get("statement_type") or "").lower() != str(filters["statement_type"]).lower():
            continue
        if filters.get("chunk_type") and str(ch.get("chunk_type") or "").lower() != str(filters["chunk_type"]).lower():
            continue
        if filters.get("table_id") and ch.get("table_id") != filters["table_id"]:
            continue
        if filters.get("period"):
            target_p = str(filters["period"]).replace(" ", "").upper()
            periods = [str(p).replace(" ", "").upper() for p in (ch.get("periods") or [])]
            if not any(target_p in p for p in periods):
                continue
        out.append(ch)
    return out


def bm25_rank(query: str, chunks: list[dict[str, object]], k1: float = 1.5, b: float = 0.75) -> list[tuple[str, float]]:
    q_tokens = tokenize(query)
    if not q_tokens or not chunks:
        return [(str(ch["chunk_id"]), 0.0) for ch in chunks]

    doc_tokens = [tokenize(str(ch.get("text") or "")) for ch in chunks]
    doc_lens = [len(dt) for dt in doc_tokens]
    avgdl = sum(doc_lens) / max(1, len(doc_lens))
    df: Counter[str] = Counter()
    for dt in doc_tokens:
        for tok in set(dt):
            df[tok] += 1

    n_docs = len(chunks)
    scored: list[tuple[str, float]] = []
    for ch, dt, dl in zip(chunks, doc_tokens, doc_lens):
        tf = Counter(dt)
        score = 0.0
        for tok in q_tokens:
            f = tf.get(tok, 0)
            if f == 0:
                continue
            idf = math.log(1.0 + (n_docs - df[tok] + 0.5) / (df[tok] + 0.5))
            denom = f + k1 * (1.0 - b + b * dl / max(1.0, avgdl))
            score += idf * (f * (k1 + 1.0)) / denom
        scored.append((str(ch["chunk_id"]), round(score, 6)))
    scored.sort(key=lambda pair: pair[1], reverse=True)
    return scored


def cosine_similarity(a: list[float], b: list[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na == 0.0 or nb == 0.0:
        return 0.0
    return dot / (na * nb)


def reciprocal_rank_fusion(
    rankings: list[list[tuple[str, float]]],
    k: int = 60,
    weights: Optional[list[float]] = None,
) -> list[tuple[str, float]]:
    if not rankings:
        return []
    w = weights if weights and len(weights) == len(rankings) else [1.0] * len(rankings)
    fused: dict[str, float] = {}
    for ranking, weight in zip(rankings, w):
        for rank_idx, (chunk_id, _score) in enumerate(ranking, start=1):
            fused[chunk_id] = fused.get(chunk_id, 0.0) + weight * (1.0 / (k + rank_idx))
    ordered = sorted(fused.items(), key=lambda pair: pair[1], reverse=True)
    return [(cid, round(sc, 6)) for cid, sc in ordered]


def hybrid_search(
    query: str,
    chunks: list[dict[str, object]],
    *,
    query_embedding: Optional[list[float]] = None,
    filters: Optional[dict[str, object]] = None,
    top_k: int = 8,
    reranker: Optional[Callable[[str, list[dict[str, object]]], list[float]]] = None,
) -> list[dict[str, object]]:
    filtered = apply_metadata_filters(chunks, filters)
    if not filtered:
        return []

    by_id = {str(ch["chunk_id"]): ch for ch in filtered}
    bm25_scores = bm25_rank(query, filtered)
    bm25_map = dict(bm25_scores)

    rankings = [bm25_scores]
    weights = [1.0]
    sem_map: dict[str, float] = {}

    if query_embedding:
        sem_list: list[tuple[str, float]] = []
        for ch in filtered:
            emb = ch.get("embedding")
            sim = cosine_similarity(query_embedding, emb) if isinstance(emb, list) else 0.0
            sem_map[str(ch["chunk_id"])] = round(sim, 6)
            sem_list.append((str(ch["chunk_id"]), sim))
        sem_list.sort(key=lambda pair: pair[1], reverse=True)
        rankings.append(sem_list)
        weights.append(1.1)

    fused = reciprocal_rank_fusion(rankings, weights=weights)
    candidates = []
    for cid, rrf_score in fused[: max(top_k * 2, top_k)]:
        item = dict(by_id[cid])
        item["retrieval_scores"] = {
            "bm25": bm25_map.get(cid, 0.0),
            "semantic": sem_map.get(cid),
            "rrf": rrf_score,
            "rerank": None,
        }
        candidates.append(item)

    if reranker and candidates:
        rerank_scores = reranker(query, candidates)
        if len(rerank_scores) == len(candidates):
            for item, rs in zip(candidates, rerank_scores):
                scores = dict(item["retrieval_scores"])
                scores["rerank"] = round(float(rs), 6)
                item["retrieval_scores"] = scores
            candidates.sort(key=lambda x: x["retrieval_scores"]["rerank"] or 0.0, reverse=True)

    return candidates[:top_k]
