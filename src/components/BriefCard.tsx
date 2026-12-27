import type { AnalystSectionExplanation } from '../types/marketpulse.ts';

interface BriefCardProps {
  explanation?: AnalystSectionExplanation | null;
  fallbackHeadline?: string;
}

export function BriefCard({ explanation, fallbackHeadline }: BriefCardProps) {
  const brief = explanation?.brief;
  const headline = brief?.headline || fallbackHeadline;
  if (!headline) return null;

  const bullets = brief?.bullets || [];
  const strengths = brief?.strengths || [];
  const weaknesses = brief?.weaknesses || [];
  const nextChecks = brief?.investigate_next || [];
  const evidenceItems = brief?.evidence_items || [];

  return (
    <section
      aria-label={explanation?.title || 'Analyst Summary'}
      className="rounded-lg border border-line bg-surface p-5 space-y-4"
    >
      <div className="space-y-1">
        <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
          {explanation?.title || 'Analyst Brief'}
          {explanation?.context ? ` · ${explanation.context}` : ''}
        </div>
        <h2 className="text-[15.5px] font-semibold text-ink leading-snug">{headline}</h2>
      </div>

      {bullets.length > 0 && (
        <ul className="space-y-1.5 text-[13.5px] text-ink-secondary list-disc pl-5">
          {bullets.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}

      {(strengths.length > 0 || weaknesses.length > 0) && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-line">
          {strengths.length > 0 && (
            <div>
              <h3 className="text-[12px] font-semibold text-positive uppercase tracking-wider mb-1.5">
                Strengths
              </h3>
              <ul className="space-y-1 text-[13px] text-ink-secondary list-disc pl-4">
                {strengths.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ul>
            </div>
          )}
          {weaknesses.length > 0 && (
            <div>
              <h3 className="text-[12px] font-semibold text-danger uppercase tracking-wider mb-1.5">
                Watchpoints
              </h3>
              <ul className="space-y-1 text-[13px] text-ink-secondary list-disc pl-4">
                {weaknesses.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {nextChecks.length > 0 && (
        <div className="pt-3 border-t border-line">
          <h3 className="text-[12px] font-semibold text-ink-muted uppercase tracking-wider mb-1.5">
            Next Checks
          </h3>
          <ul className="space-y-1 text-[13px] text-ink-secondary list-disc pl-4">
            {nextChecks.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        </div>
      )}

      {evidenceItems.length > 0 && (
        <details className="pt-2 border-t border-line">
          <summary className="text-[12.5px] font-medium text-accent-text cursor-pointer hover:underline">
            View source evidence ({evidenceItems.length})
          </summary>
          <ul className="mt-2 space-y-1 text-[12px] text-ink-muted num list-disc pl-4">
            {evidenceItems.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
