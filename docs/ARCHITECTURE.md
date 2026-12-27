# MarketPulse Architecture

MarketPulse preserves its existing **React 19 + TypeScript + Tailwind v4** frontend and **Node.js + Express + LangGraph.js** runtime (port `3000`) while adding a local **Python + FastAPI + LangGraph + PostgreSQL (`NUMERIC`)** backend package under `python_backend/` for Windows execution.

## Core Data-Integrity Separation
1. **Original source files** — Immutable uploads (`data/uploads/`).
2. **Parsed source & Table IR** — `StructuredTableIR`, `TableCellIR`, page coordinates, multi-page continuation links, parser provenance.
3. **Searchable chunks & embeddings** — 4 strategies (`narrative`, `table`, `observation`, `evidence`). Embeddings are retrieval indexes only, never authoritative numeric values.
4. **Authoritative structured records** — PostgreSQL `financial_observations` with exact `NUMERIC(24, 6)` and uniqueness constraint `(company_id, document_id, metric_code, financial_year, statement_type)`.
5. **Deterministic validation & calculations** — `parseDecimalSafe()` / Python `Decimal`, zero float drift, explicit `VERIFIED` / `MISSING` / `NEEDS_REVIEW` status.
6. **AI interpretations** — Grounded strictly in verified records and cited evidence (`auditGeneratedClaims`).

## Vector Database Strategy
Primary vector strategy: **PostgreSQL + pgvector** (unified with relational `financial_observations` and `tsvector` GIN full-text search so there is one source of truth and zero dual-database sync drift). ChromaDB is optional only when PostgreSQL/pgvector is unavailable.

## LangGraph Upload Workflow
```mermaid
flowchart TD
    A([START]) --> B[Validate Upload]
    B --> C[Classify Document]
    C --> D[Parse Document]
    D --> E{Scanned Page?}
    E -- Yes --> F[OCR]
    E -- No --> G[Reconstruct Tables]
    F --> G
    G --> H[Extract Metadata]
    H --> I[Build Structured IR]
    I --> J{Parsing Quality Passed?}
    J -- No --> K[Alternate Parser / Review Queue]
    K --> D
    J -- Yes --> L[Table-Aware Chunking]
    L --> M[Generate Embeddings]
    M --> N[Index BM25/FTS and Vector Search]
    N --> O[Extraction Agent]
    O --> P[Decimal-Safe Normalization]
    P --> Q[Validation Agent]
    Q --> R{Validation Passed?}
    R -- No --> S[Review Queue / Bounded Retry]
    S --> O
    R -- Yes --> T[(PostgreSQL: financial_observations)]
    T --> U[Red Flag Agent]
    U --> V[(PostgreSQL: risk_findings)]
    V --> W[Update Processing Status]
    W --> X([END])
```

## LangGraph Research Workflow (Intent-Routed)
```mermaid
flowchart TD
    A([START]) --> B[Understand Query]
    B --> C[Retrieve Structured Data]
    C --> D[Retrieve Document Evidence]
    D --> E{Specialist Needed?}
    E -- Extraction --> F[Extraction Agent]
    E -- Risk --> G[Red Flag Agent]
    E -- Compare --> H[Comparison Agent]
    E -- Report --> I[Report Agent]
    E -- No --> J[Verify Evidence]
    F --> J
    G --> J
    H --> J
    I --> J
    J --> K[Compose Source-Grounded Answer]
    K --> L([END])
```

## Data Lineage
`Original PDF -> Parsed page/table/cell -> Raw numeric text -> Extractor output -> Decimal-safe normalized observation -> Validation gate -> PostgreSQL NUMERIC row -> API response -> Dashboard display`
