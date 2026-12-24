// documents.js — MarketPulse document metadata management
import { getSessions, getSessionById } from './sessions.js';
import { saveSessions, generateId, nowISO } from './storage.js';


export function addDocument(sessionId, input) {
  const session = getSessionById(sessionId);
  if (!session) return null;

  const doc = {
    id: generateId(),
    sessionId: sessionId,

    title: input.title || '',
    company: input.company || '',
    documentType: input.documentType || 'other',
    fiscalYear: input.fiscalYear || '',
    fiscalPeriod: input.fiscalPeriod || 'FY',

    fileName: input.fileName || '',
    fileSize: input.fileSize || 0,
    fileMimeType: input.fileMimeType || '',
    source: input.source || '',

    addedAt: nowISO(),
    status: 'ready',
    notes: input.notes || '',

    // AI financial analysis
    analysis: input.analysis || '',

    // Evidence quality evaluation results
    evaluation: input.evaluation || null,
    evaluationStatus: input.evaluationStatus || 'unknown',

    // RAG information
    ragStatus: input.ragStatus || 'unknown',
    indexedChunks: input.indexedChunks ?? 0,
    retrievedChunks: input.retrievedChunks ?? 0
  };

  if (!session.documents) {
    session.documents = [];
  }

  session.documents.push(doc);
  session.updatedAt = nowISO();

  saveSessions(getSessions());

  return doc;
}

export function deleteDocument(sessionId, documentId) {
  const session = getSessionById(sessionId);
  if (!session || !session.documents) return false;
  const idx = session.documents.findIndex(d => d.id === documentId);
  if (idx === -1) return false;
  session.documents.splice(idx, 1);
  session.updatedAt = nowISO();
  saveSessions(getSessions());
  return true;
}

export function getDocuments(sessionId) {
  const session = getSessionById(sessionId);
  if (!session) return [];
  return session.documents || [];
}

export function formatFileSize(bytes) {
  if (!bytes || bytes === 0) return '—';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

export function getDocumentTypeLabel(type) {
  const labels = {
    'annual_report': 'Annual Report',
    '10-K': 'SEC 10-K',
    '10-Q': 'SEC 10-Q',
    'earnings_transcript': 'Earnings Transcript',
    'xlsx': 'Excel (XLSX)',
    'csv': 'CSV',
    'other': 'Other'
  };
  return labels[type] || type;
}

export function getDocumentTypeFromMime(mime) {
  if (mime === 'application/pdf') return 'other';
  if (mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
  if (mime === 'text/csv') return 'csv';
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'other';
  return 'other';
}

export function getStatusBadgeClass(status) {
  const map = {
    pending: 'badge-pending',
    ready: 'badge-ready',
    processing: 'badge-processing',
    error: 'badge-error'
  };
  return map[status] || 'badge-pending';
}
