import { useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import { FileUp, FolderPlus, Pencil, Search, Trash2, Check, X } from 'lucide-react';
import {
  createSession,
  deleteSession,
  updateSession,
  uploadDocument,
} from '../lib/api.ts';
import type {
  ExecutionHistoryItem,
  ExecutionResult,
  ResearchSession,
} from '../types/marketpulse.ts';

interface ResearchWorkspacePageProps {
  sessions: ResearchSession[];
  executions: ExecutionHistoryItem[];
  activeExecutionId: string | null;
  onSessionsChanged: () => Promise<void>;
  onUploadComplete: (result: ExecutionResult) => Promise<void>;
  onSelectExecution: (executionId: string) => void;
}

export function ResearchWorkspacePage({
  sessions,
  executions,
  activeExecutionId,
  onSessionsChanged,
  onUploadComplete,
  onSelectExecution,
}: ResearchWorkspacePageProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<{ text: string; isError?: boolean } | null>(null);
  const [targetSessionId, setTargetSessionId] = useState<string>('');

  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [creating, setCreating] = useState(false);
  const [sessionError, setSessionError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const handleUploadFile = async (file: File | undefined) => {
    if (!file || uploading) return;
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    if (!['pdf', 'xlsx', 'csv'].includes(ext)) {
      setUploadStatus({
        text: ext === 'xls'
          ? 'Legacy binary .xls format is not supported. Please convert to .xlsx or .csv.'
          : 'Only PDF, XLSX, and CSV financial documents are supported.',
        isError: true,
      });
      return;
    }
    setUploading(true);
    setUploadStatus({ text: `Analyzing ${file.name}…` });
    try {
      const result = await uploadDocument(file, targetSessionId || null);
      await onUploadComplete(result);
      setUploadStatus({
        text: result.duplicate_upload
          ? `${file.name} matched an existing filing; saved verified results were opened.`
          : `${file.name} uploaded and analyzed.`,
      });
    } catch (err) {
      setUploadStatus({
        text: err instanceof Error ? err.message : 'Upload failed. Please try again.',
        isError: true,
      });
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    void handleUploadFile(file);
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    void handleUploadFile(e.target.files?.[0]);
  };

  const handleCreateSession = async (e: FormEvent) => {
    e.preventDefault();
    if (creating) return;
    const trimmed = newName.trim();
    if (!trimmed) {
      setSessionError('Enter a session name.');
      return;
    }
    setCreating(true);
    setSessionError('');
    try {
      await createSession(trimmed, newDesc.trim());
      setNewName('');
      setNewDesc('');
      await onSessionsChanged();
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : 'Could not create session.');
    } finally {
      setCreating(false);
    }
  };

  const startEdit = (s: ResearchSession) => {
    setEditingId(s.id);
    setEditName(s.name);
    setEditDesc(s.description || '');
    setConfirmDeleteId(null);
  };

  const saveEdit = async (id: string) => {
    if (!editName.trim()) return;
    try {
      await updateSession(id, { name: editName.trim(), description: editDesc.trim() || null });
      setEditingId(null);
      await onSessionsChanged();
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : 'Could not update session.');
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteSession(id);
      setConfirmDeleteId(null);
      if (targetSessionId === id) setTargetSessionId('');
      await onSessionsChanged();
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : 'Could not delete session.');
    }
  };

  const filteredSessions = sessions.filter((s) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      String(s.description || '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      {/* Document Upload Dropzone */}
      <section className="rounded-lg border border-line bg-surface p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-[15.5px] font-semibold text-ink">Upload Financial Document</h2>
            <p className="text-[13px] text-ink-muted">
              Supports annual reports (PDF), spreadsheets (XLSX), and financial statements (CSV) up to 25 MB.
            </p>
          </div>
          {sessions.length > 0 && (
            <div className="flex items-center gap-2">
              <label htmlFor="upload-session-select" className="text-[12.5px] font-medium text-ink-secondary">
                Assign to session
              </label>
              <select
                id="upload-session-select"
                value={targetSessionId}
                onChange={(e) => setTargetSessionId(e.target.value)}
                className="rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-ink"
              >
                <option value="">None</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={handleDrop}
          className={`rounded-lg border-2 border-dashed px-6 py-10 text-center transition-colors ${
            dragActive
              ? 'border-accent bg-accent-soft'
              : 'border-line-strong bg-canvas hover:border-accent/60'
          }`}
        >
          <FileUp className="mx-auto h-7 w-7 text-ink-muted mb-2.5" />
          <p className="text-[14px] font-medium text-ink">
            Drag and drop a PDF, XLSX, or CSV file here
          </p>
          <p className="mt-1 text-[12.5px] text-ink-muted">
            Values are extracted, verified, and stored with page or sheet citations.
          </p>
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.xlsx,.csv"
            onChange={handleFileChange}
            className="sr-only"
            id="mp-file-upload"
          />
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="mt-4 inline-flex items-center gap-2 rounded-md bg-accent px-4 py-2 text-[13px] font-semibold text-white hover:bg-accent-hover disabled:opacity-60 cursor-pointer"
          >
            {uploading ? 'Processing Filing…' : 'Choose File'}
          </button>
        </div>

        {uploadStatus && (
          <p
            role={uploadStatus.isError ? 'alert' : 'status'}
            className={`text-[13px] font-medium ${
              uploadStatus.isError ? 'text-danger' : 'text-positive'
            }`}
          >
            {uploadStatus.text}
          </p>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Research Sessions CRUD */}
        <section className="rounded-lg border border-line bg-surface p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold text-ink">Research Sessions</h2>
            <span className="text-[12px] text-ink-muted num">{sessions.length} total</span>
          </div>

          <form onSubmit={handleCreateSession} className="space-y-2.5">
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                aria-label="New session name"
                placeholder="New session name (e.g., FY2025 IT Services)"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                className="flex-1 rounded-md border border-line bg-surface px-3 py-2 text-[13px] text-ink"
              />
              <button
                type="submit"
                disabled={creating}
                className="inline-flex items-center justify-center gap-1.5 rounded-md bg-btn-primary px-3.5 py-2 text-[13px] font-semibold text-btn-primary-ink hover:bg-btn-primary-hover disabled:opacity-60 cursor-pointer shrink-0"
              >
                <FolderPlus className="h-4 w-4" />
                {creating ? 'Creating…' : 'Create'}
              </button>
            </div>
            <input
              type="text"
              aria-label="Optional session description"
              placeholder="Optional research note or scope"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              className="w-full rounded-md border border-line bg-surface px-3 py-2 text-[12.5px] text-ink"
            />
          </form>

          {sessionError && (
            <p role="alert" className="text-[12.5px] font-medium text-danger">
              {sessionError}
            </p>
          )}

          {sessions.length > 0 && (
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                aria-label="Filter research sessions"
                placeholder="Filter sessions…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full rounded-md border border-line bg-canvas pl-8 pr-3 py-1.5 text-[12.5px] text-ink"
              />
            </div>
          )}

          {filteredSessions.length === 0 ? (
            <p className="text-[13px] text-ink-muted py-4 text-center">
              {sessions.length === 0 ? 'No sessions created yet.' : 'No matching sessions found.'}
            </p>
          ) : (
            <ul className="divide-y divide-line">
              {filteredSessions.map((s) => (
                <li key={s.id} className="py-3">
                  {editingId === s.id ? (
                    <div className="space-y-2">
                      <input
                        type="text"
                        aria-label="Edit session name"
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        className="w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-[13px] text-ink"
                      />
                      <input
                        type="text"
                        aria-label="Edit session description"
                        value={editDesc}
                        onChange={(e) => setEditDesc(e.target.value)}
                        placeholder="Description"
                        className="w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-ink"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void saveEdit(s.id)}
                          className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-[12px] font-semibold text-white cursor-pointer"
                        >
                          <Check className="h-3.5 w-3.5" /> Save
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="inline-flex items-center gap-1 rounded-md border border-line px-2.5 py-1 text-[12px] font-medium text-ink-secondary cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" /> Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate text-[13.5px] font-semibold text-ink">{s.name}</div>
                        {s.description && (
                          <div className="mt-0.5 text-[12.5px] text-ink-muted">{s.description}</div>
                        )}
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {confirmDeleteId === s.id ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleDelete(s.id)}
                              className="rounded-md bg-danger px-2 py-1 text-[11.5px] font-semibold text-white cursor-pointer"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded-md border border-line px-2 py-1 text-[11.5px] font-medium text-ink-secondary cursor-pointer"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              aria-label={`Rename session ${s.name}`}
                              onClick={() => startEdit(s)}
                              className="rounded-md p-1.5 text-ink-muted hover:bg-subtle hover:text-ink cursor-pointer"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              aria-label={`Delete session ${s.name}`}
                              onClick={() => setConfirmDeleteId(s.id)}
                              className="rounded-md p-1.5 text-ink-muted hover:bg-danger-soft hover:text-danger cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Uploaded Filings */}
        <section className="rounded-lg border border-line bg-surface p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold text-ink">Uploaded Filings</h2>
            <span className="text-[12px] text-ink-muted num">{executions.length} total</span>
          </div>

          {executions.length === 0 ? (
            <p className="text-[13px] text-ink-muted py-4 text-center">
              No filings uploaded yet. Use the upload panel above to analyze a report.
            </p>
          ) : (
            <ul className="divide-y divide-line">
              {executions.map((item) => {
                const isActive = item.execution_id === activeExecutionId;
                return (
                  <li key={item.execution_id} className="py-3 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate text-[13.5px] font-semibold text-ink">
                        {item.filename}
                      </div>
                      <div className="text-[12px] text-ink-muted">
                        {item.upload_timestamp
                          ? new Date(item.upload_timestamp).toLocaleString()
                          : 'Saved filing'}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onSelectExecution(item.execution_id)}
                      className={`rounded-md px-3 py-1.5 text-[12px] font-semibold cursor-pointer shrink-0 ${
                        isActive
                          ? 'bg-accent-soft text-accent-text'
                          : 'border border-line-strong text-ink hover:bg-subtle'
                      }`}
                    >
                      {isActive ? 'Active' : 'Open'}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
