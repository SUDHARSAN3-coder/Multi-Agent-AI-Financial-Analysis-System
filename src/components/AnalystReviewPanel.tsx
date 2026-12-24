import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { submitDisagreementReview } from '../lib/api.ts';
import type { DisagreementGroup, ExecutionResult } from '../types/marketpulse.ts';

interface AnalystReviewPanelProps {
  execution: ExecutionResult;
  onUpdated: (patch: Partial<ExecutionResult>) => void;
}

export function AnalystReviewPanel({ execution, onUpdated }: AnalystReviewPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ id: string; text: string; isError?: boolean } | null>(null);

  const disagreements: DisagreementGroup[] = execution.evidence_verification?.disagreements || [];
  if (!disagreements.length) return null;

  const getGroupId = (group: DisagreementGroup, idx: number) =>
    group.disagreement_id || group.id || `disagreement-${idx}`;

  const handleReview = async (groupId: string, nextStatus: 'reviewed' | 'open') => {
    setBusyId(groupId);
    setFeedback(null);
    try {
      const updated = await submitDisagreementReview(execution.execution_id, {
        disagreement_id: groupId,
        status: nextStatus,
        note: notes[groupId] || '',
      });
      onUpdated({
        evidence_verification: updated.evidence_verification,
        analyst_reviews: updated.analyst_reviews,
        analyst_explanations: updated.analyst_explanations,
      });
      setFeedback({
        id: groupId,
        text: nextStatus === 'reviewed' ? 'Marked as reviewed.' : 'Reopened for verification.',
      });
    } catch (err) {
      setFeedback({
        id: groupId,
        text: err instanceof Error ? err.message : 'Unable to save review update.',
        isError: true,
      });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="rounded-lg border border-line bg-surface">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full flex items-center justify-between gap-4 px-5 py-3.5 text-left hover:bg-subtle/60 transition-colors cursor-pointer"
      >
        <div>
          <span className="text-[14px] font-semibold text-ink">
            Analyst Data Verification &amp; Review
          </span>
          <span className="ml-2 text-[12.5px] text-ink-muted">
            {disagreements.length} item{disagreements.length === 1 ? '' : 's'} flagged for verification
          </span>
        </div>
        {expanded ? (
          <ChevronDown className="h-4 w-4 text-ink-muted shrink-0" />
        ) : (
          <ChevronRight className="h-4 w-4 text-ink-muted shrink-0" />
        )}
      </button>

      {expanded && (
        <div className="border-t border-line divide-y divide-line">
          {disagreements.map((group, idx) => {
            const groupId = getGroupId(group, idx);
            const isReviewed =
              (group.review_status || group.group_review?.status || group.status) === 'reviewed';
            const affected = group.affected_items || [];
            return (
              <div key={groupId} className="p-5 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <h3 className="text-[14px] font-semibold text-ink">
                      {group.title || 'Conflicting or incomplete value'}
                    </h3>
                    {group.summary && (
                      <p className="text-[13px] text-ink-secondary">{group.summary}</p>
                    )}
                  </div>
                  <span
                    className={`text-[12px] font-semibold ${
                      isReviewed ? 'text-positive' : 'text-warning'
                    }`}
                  >
                    {isReviewed ? 'Reviewed' : 'Open'}
                  </span>
                </div>

                {affected.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-[12.5px] border-collapse">
                      <thead>
                        <tr className="border-b border-line text-ink-muted">
                          <th className="py-1.5 pr-4 font-medium">Metric</th>
                          <th className="py-1.5 pr-4 font-medium">Period</th>
                          <th className="py-1.5 pr-4 font-medium">Scope</th>
                          <th className="py-1.5 pr-4 font-medium text-right">Value</th>
                          <th className="py-1.5 font-medium">Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {affected.slice(0, 12).map((item, itemIdx) => (
                          <tr key={item.item_id || itemIdx}>
                            <td className="py-1.5 pr-4 font-medium text-ink">
                              {String(item.metric || 'Metric').replace(/_/g, ' ')}
                            </td>
                            <td className="py-1.5 pr-4 text-ink-secondary">{item.period || '—'}</td>
                            <td className="py-1.5 pr-4 text-ink-secondary capitalize">
                              {item.reporting_scope || '—'}
                            </td>
                            <td className="py-1.5 pr-4 text-right num text-ink">
                              {item.original_value ?? '—'} {item.currency || ''} {item.unit || ''}
                            </td>
                            <td className="py-1.5 text-ink-muted">
                              {item.issue_label || item.status || 'Needs review'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <div className="flex flex-col sm:flex-row sm:items-center gap-2 pt-1">
                  <input
                    type="text"
                    placeholder="Add optional verification note…"
                    value={notes[groupId] || ''}
                    onChange={(e) =>
                      setNotes((prev) => ({ ...prev, [groupId]: e.target.value }))
                    }
                    className="flex-1 rounded-md border border-line bg-surface px-3 py-1.5 text-[12.5px] text-ink focus:border-accent"
                  />
                  <button
                    type="button"
                    disabled={busyId === groupId}
                    onClick={() => handleReview(groupId, isReviewed ? 'open' : 'reviewed')}
                    className="rounded-md border border-line-strong bg-surface px-3 py-1.5 text-[12.5px] font-semibold text-ink hover:bg-subtle disabled:opacity-50 cursor-pointer shrink-0"
                  >
                    {busyId === groupId
                      ? 'Saving…'
                      : isReviewed
                        ? 'Reopen Item'
                        : 'Mark as Reviewed'}
                  </button>
                </div>

                {feedback && feedback.id === groupId && (
                  <p
                    className={`text-[12px] font-medium ${
                      feedback.isError ? 'text-danger' : 'text-positive'
                    }`}
                  >
                    {feedback.text}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
