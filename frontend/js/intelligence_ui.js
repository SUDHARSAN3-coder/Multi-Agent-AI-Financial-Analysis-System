/* MarketPulse Financial Intelligence UI
 * - Clean investor-facing interface (zero internal orchestration/workflow panels)
 * - Strictly verified financial displays ("Verified data unavailable." when unverified/conflicting)
 * - Distinct, page-specific financial briefs tailored for Overview, Financial Analysis, Financial Health,
 *   Risk Intelligence, Research & Insights, and Reports
 * - Analyst Data Verification & Review panel preserving original extracted records
 */
(function () {
  const originalNavigate = window.navigate;
  const originalCompact = window.compactExecution;

  const VERIFIED_STATUSES = new Set(['validated', 'verified', 'normalized', 'calculated_from_validated']);
  const REJECTED_STATUSES = new Set(['rejected', 'unverified', 'needs_review', 'review_required', 'failed', 'error']);

  // Keep only financial data fields in browser state (strip internal workflow/trace metadata)
  window.compactExecution = function (data) {
    const base = typeof originalCompact === 'function' ? originalCompact(data) : { ...data };
    const clean = {
      ...base,
      document_metadata: data.document_metadata || base.document_metadata || {},
      document_warnings: data.document_warnings || base.document_warnings || [],
      normalization_status: data.normalization_status || base.normalization_status || null,
      normalization: data.normalization ? {
        status: data.normalization.status,
        original_records_count: data.normalization.original_records_count ?? 0,
        normalized_records_count: data.normalization.normalized_records_count ?? 0,
        alias_merges: data.normalization.alias_merges || [],
        warnings: (data.normalization.warnings || []).slice(0, 30),
        conflicts: (data.normalization.conflicts || []).slice(0, 30),
      } : (base.normalization || null),
      financial_analysis_status: data.financial_analysis_status || base.financial_analysis_status || null,
      financial_analysis: data.financial_analysis || base.financial_analysis || null,
      risk_analysis: data.risk_analysis || base.risk_analysis || null,
      evidence_verification: data.evidence_verification || base.evidence_verification || null,
      synthesis: data.synthesis || base.synthesis || null,
      rag_metadata: data.rag_metadata || base.rag_metadata || null,
      embedded_chunks: data.embedded_chunks ?? base.embedded_chunks ?? 0,
      analyst_reviews: data.analyst_reviews || base.analyst_reviews || [],
      analyst_explanations: data.analyst_explanations || base.analyst_explanations || null,
      retrieval_evaluation: data.retrieval_evaluation || base.retrieval_evaluation || null,
      red_flags: data.red_flags ? {
        ...(base.red_flags || {}),
        ...data.red_flags,
        suppressed_boilerplate: data.red_flags.suppressed_boilerplate || [],
      } : (base.red_flags || null),
    };
    delete clean.workflow;
    delete clean.agent_trace;
    delete clean.document_agent;
    return clean;
  };

  function isVerifiedMetric(m) {
    if (!m || typeof m !== 'object') return false;
    const val = Number(m.value);
    if (!Number.isFinite(val)) return false;
    const status = String(m.validation_status || '').toLowerCase().trim();
    if (!VERIFIED_STATUSES.has(status) || REJECTED_STATUSES.has(status)) return false;
    if (m.footnote_contaminated || m.unit_ambiguous || m.has_duplicate_conflict) return false;
    const scope = String(m.reporting_scope || 'unknown').toLowerCase().trim();
    if (!['consolidated', 'standalone'].includes(scope)) return false;
    if (!String(m.unit || '').trim()) return false;
    if (!String(m.source || '').trim()) return false;
    return true;
  }
  window.mpIsVerifiedMetric = isVerifiedMetric;

  function getVerifiedMetrics(exec) {
    const all = (exec?.validated_extraction?.metrics || exec?.extraction?.metrics || []);
    return {
      verified: all.filter(isVerifiedMetric),
      excluded: all.filter((m) => !isVerifiedMetric(m)),
      total: all.length,
    };
  }
  window.mpGetVerifiedMetrics = getVerifiedMetrics;

  function getPrimaryScopeAndLatest(verified) {
    if (!verified.length) return { primaryScope: 'unknown', latestPeriod: null, byName: {} };
    const scopes = [...new Set(verified.map((m) => String(m.reporting_scope || '').toLowerCase()).filter((s) => s === 'consolidated' || s === 'standalone'))];
    const primaryScope = scopes.includes('consolidated') ? 'consolidated' : (scopes[0] || 'unknown');
    const scoped = verified.filter((m) => String(m.reporting_scope || '').toLowerCase() === primaryScope);
    const periodSort = (p) => {
      const m = String(p || '').match(/(20\d{2})/);
      return m ? Number(m[1]) : 0;
    };
    const periods = [...new Set(scoped.map((m) => m.period).filter(Boolean))].sort((a, b) => periodSort(a) - periodSort(b));
    const latestPeriod = periods[periods.length - 1] || null;
    const latest = latestPeriod ? scoped.filter((m) => m.period === latestPeriod) : scoped;
    const byName = {};
    for (const item of latest) {
      const k = String(item.name || '').toLowerCase();
      if (!byName[k]) byName[k] = item;
    }
    return { primaryScope, latestPeriod, byName, periods };
  }

  function fmtMoneyVal(m) {
    if (!m) return null;
    const raw = m.original_value ?? m.value;
    const n = Number(raw);
    const numStr = Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: 2 }) : String(raw);
    return [numStr, m.currency || '', m.unit || ''].filter(Boolean).join(' ').trim();
  }

  function findGrowth(exec, keys) {
    const list = exec?.financial_analysis?.growth_metrics || [];
    return list.find((g) => keys.includes(String(g.metric || '').toLowerCase())) || null;
  }

  function findVerifiedRatio(exec, keys, scope = null, period = null) {
    const list = (exec?.financial_analysis?.ratios || []).filter((r) => r.calculation_status !== 'NEEDS_REVIEW' && !r.anomaly_detected);
    return list.find((r) => keys.includes(r.name) && (!scope || r.reporting_scope === scope) && (!period || r.period === period))
      || list.find((r) => keys.includes(r.name))
      || null;
  }

  function confBar(pct) {
    const n = Math.max(0, Math.min(100, Number(pct) || 0));
    const cls = n >= 80 ? 'high' : n >= 55 ? 'mid' : 'low';
    return `<span class="mp-conf-wrap"><span class="mp-conf-bar ${cls}"><span style="width:${n}%"></span></span>${n}% conf</span>`;
  }

  // Concise page-specific financial intelligence brief (replaces repetitive A-F dumps)
  function renderFinancialBrief(expl) {
    if (!expl) return '';
    const b = expl.brief || null;
    const headline = b?.headline || expl.sections?.A?.text || 'Verified data unavailable.';
    const bullets = Array.isArray(b?.bullets) ? b.bullets.filter(Boolean) : [];
    const strengths = Array.isArray(b?.strengths) ? b.strengths.filter(Boolean) : [];
    const weaknesses = Array.isArray(b?.weaknesses) ? b.weaknesses.filter(Boolean) : [];
    const nextSteps = Array.isArray(b?.investigate_next) ? b.investigate_next.filter(Boolean) : [];
    const status = b?.data_status === 'unavailable' ? 'unavailable' : 'validated';

    const cols = [];
    if (strengths.length) {
      cols.push(`<div class="mp-brief-col str"><h4>Strengths</h4><ul>${strengths.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>`);
    }
    if (weaknesses.length) {
      cols.push(`<div class="mp-brief-col wk"><h4>Weaknesses / Watchpoints</h4><ul>${weaknesses.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>`);
    }
    if (nextSteps.length) {
      cols.push(`<div class="mp-brief-col"><h4>What to Investigate Next</h4><ul>${nextSteps.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>`);
    }

    return `<section class="mp-brief-card">
      <div class="mp-brief-head">
        <div>
          <h3>${esc(expl.title || 'Financial Summary')}</h3>
          ${expl.context ? `<small>${esc(expl.context)}</small>` : ''}
        </div>
        <span class="mp-badge ${status}">${status === 'validated' ? 'Verified' : 'Unavailable'}</span>
      </div>
      <p class="mp-brief-summary">${esc(headline)}</p>
      ${bullets.length ? `<ul class="mp-brief-bullets">${bullets.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}
      ${cols.length ? `<div class="mp-brief-cols">${cols.join('')}</div>` : ''}
    </section>`;
  }
  window.mpRenderFinancialBrief = renderFinancialBrief;
  // Backward-compatible alias for existing callers (e.g. website_audit.js)
  window.mpRenderAFExplanation = function (expl) {
    return renderFinancialBrief(expl);
  };

  function render8PartCard(item, openByDefault = false) {
    const fw = item.framework || {};
    const ep = item.epistemic || {};
    const sev = String(item.severity || fw.severity || 'informational').toLowerCase();
    const status = String(item.validation_status || 'validated').toLowerCase();
    const clsKey = String(item.finding_classification || '').toLowerCase();
    const clsLabel = item.finding_classification_label || '';
    return `<details class="mp-explain-card" ${openByDefault ? 'open' : ''}>
      <summary>
        <div class="mp-explain-title">
          <strong>${esc(item.title || 'Finding')}</strong>
          <small>${esc(item.category ? item.category.replaceAll('_', ' ') : 'analysis')}${item.period ? ` · ${esc(item.period)}` : ''}${item.reporting_scope && item.reporting_scope !== 'unknown' ? ` · ${esc(item.reporting_scope)}` : ''}</small>
        </div>
        <div class="mp-explain-meta">
          ${clsLabel ? `<span class="mp-badge ${esc(clsKey)}">${esc(clsLabel)}</span>` : ''}
          <span class="mp-badge ${esc(sev)}">${esc(sev)}</span>
          <span class="mp-badge ${esc(status)}">${esc(status.replaceAll('_', ' '))}</span>
          ${confBar(item.confidence)}
        </div>
      </summary>
      <div class="mp-explain-body">
        <div class="mp-explain-cell"><span class="mp-cell-label">What happened</span>${esc(fw.what || '—')}</div>
        <div class="mp-explain-cell"><span class="mp-cell-label">Supporting evidence</span>${esc(fw.evidence || 'Evidence unavailable')}</div>
        <div class="mp-explain-cell"><span class="mp-cell-label">Why it matters</span>${esc(fw.why_it_matters || '—')}</div>
        <div class="mp-explain-cell"><span class="mp-cell-label">Recommended action</span>${esc(fw.recommended_action || '—')}</div>
        <div class="mp-explain-cell"><span class="mp-cell-label">Monitoring</span>${esc(fw.monitoring || '—')}</div>
        <div class="mp-explain-cell"><span class="mp-cell-label">Limitations &amp; confidence</span>${esc(fw.limitations_and_confidence || '—')}</div>
        <div class="mp-explain-epistemic">
          <div><span class="mp-badge fact">Verified facts</span> ${(ep.verified_facts || []).length ? (ep.verified_facts || []).map((f) => `${esc(f.name)}: ${esc(f.original_value)} ${esc(f.currency)} ${esc(f.unit)} (${f.page ? `p.${esc(f.page)}` : esc(f.sheet || 'source')})`).join(' · ') : 'None directly attached'}</div>
          ${(ep.calculated_results || []).length ? `<div><span class="mp-badge calc">Calculated</span> ${(ep.calculated_results || []).map((c) => `${esc(c.formula)} = <strong>${esc(c.value)}</strong>`).join(' · ')}</div>` : ''}
          <div><span class="mp-badge interp">Interpretation</span> ${esc(ep.analyst_interpretation || '—')}</div>
          ${(ep.hypotheses || []).length ? `<div><span class="mp-badge hypo">To verify</span> ${esc(ep.hypotheses.join(' · '))}</div>` : ''}
        </div>
      </div>
    </details>`;
  }

  // Track expanded verification groups & filters across re-renders
  const expandedDisagreements = new Set();
  const disagreementTypeFilter = {};

  function formatItemLocation(item) {
    const loc = item.page !== null && item.page !== undefined
      ? `p.${item.page}`
      : item.sheet
        ? `sheet "${item.sheet}"`
        : 'source';
    return `${item.source || 'Document'} · ${loc}`;
  }

  function renderDataReviewPanel(verification, executionId = null) {
    const list = verification?.disagreements || [];
    if (!list.length) return '';
    const allReviewed = list.every((d) => d.status === 'reviewed');
    const execId = executionId || currentExecution?.execution_id || '';

    const groupsHtml = list.map((d) => {
      const items = Array.isArray(d.affected_items) ? d.affected_items : [];
      const bd = d.breakdown || {};
      const activeFilter = disagreementTypeFilter[d.id] || 'all';
      const filteredItems = activeFilter === 'all'
        ? items
        : activeFilter === 'reviewed'
          ? items.filter((i) => i.status === 'reviewed')
          : activeFilter === 'open'
            ? items.filter((i) => i.status !== 'reviewed')
            : items.filter((i) => i.issue_type === activeFilter);
      const isOpen = expandedDisagreements.has(d.id);
      const groupReviewed = d.status === 'reviewed';
      const conflicts = bd.conflicting_values ?? items.filter((i) => i.issue_type === 'conflicting_value').length;
      const unverified = bd.unverified_tokens ?? items.filter((i) => i.issue_type === 'unverified_token').length;
      const groupTitle = d.title || 'Data Verification Item';

      const filterPills = items.length ? `<div class="mp-filter-row" style="margin:6px 0">
        <button type="button" class="mp-filter-btn ${activeFilter === 'all' ? 'active' : ''}" data-dis-filter="${esc(d.id)}:all">All (${items.length})</button>
        ${conflicts ? `<button type="button" class="mp-filter-btn ${activeFilter === 'conflicting_value' ? 'active' : ''}" data-dis-filter="${esc(d.id)}:conflicting_value">Conflicts (${conflicts})</button>` : ''}
        ${unverified ? `<button type="button" class="mp-filter-btn ${activeFilter === 'unverified_token' ? 'active' : ''}" data-dis-filter="${esc(d.id)}:unverified_token">Unverified (${unverified})</button>` : ''}
        <button type="button" class="mp-filter-btn ${activeFilter === 'open' ? 'active' : ''}" data-dis-filter="${esc(d.id)}:open">Open (${items.filter((i) => i.status !== 'reviewed').length})</button>
        <button type="button" class="mp-filter-btn ${activeFilter === 'reviewed' ? 'active' : ''}" data-dis-filter="${esc(d.id)}:reviewed">Reviewed (${items.filter((i) => i.status === 'reviewed').length})</button>
      </div>` : '';

      const itemsTable = filteredItems.length
        ? `<div class="mp-disagree-items"><div class="tablewrap"><table><thead><tr><th>TYPE &amp; STATUS</th><th>METRIC / ORIGINAL VALUE</th><th>PERIOD &amp; SCOPE</th><th>SOURCE &amp; EVIDENCE</th><th>ANALYST REVIEW</th></tr></thead><tbody>
          ${filteredItems.map((item) => {
            const comp = Array.isArray(item.competing_values) && item.competing_values.length > 1
              ? `<div class="mp-competing">Competing values: ${item.competing_values.map((c) => `${esc(c.value)} ${esc(c.currency || '')}${c.unit ? ` ${esc(c.unit)}` : ''}${c.page ? ` (p.${esc(c.page)})` : ''}`).join(' vs ')}</div>`
              : '';
            const audit = item.reviewed_at
              ? `<div class="mp-audit-meta">✓ ${esc(item.status === 'reviewed' ? 'Reviewed' : 'Reopened')} by ${esc(item.reviewed_by || 'Analyst')} · ${esc(new Date(item.reviewed_at).toLocaleString())}${item.review_note ? ` — "${esc(item.review_note)}"` : ''}</div>`
              : '';
            return `<tr>
              <td><span class="mp-badge ${esc(item.issue_type || 'unverified_token')}">${esc(item.issue_label || item.issue_type || 'Flagged')}</span><div style="margin-top:4px"><span class="mp-badge ${esc(item.status || 'open')}">${esc(item.status || 'open')}</span></div></td>
              <td><strong>${esc(String(item.metric || '').replaceAll('_', ' '))}</strong><div style="margin-top:2px">Original: <strong>${esc(item.original_value ?? '—')}</strong> ${esc(item.currency || '')} ${esc(item.unit || '')}</div>${comp}</td>
              <td>${esc(item.period || 'Unspecified')}<br><small class="muted">${esc(item.reporting_scope || 'unknown')}</small></td>
              <td><strong>${esc(formatItemLocation(item))}</strong><div style="font-size:11px;color:#546478;margin-top:2px">${esc(item.reason || '')}</div>${item.evidence ? `<div style="font-size:10.5px;color:#6c7b8f;margin-top:2px">${esc(String(item.evidence).slice(0, 180))}</div>` : ''}</td>
              <td>${execId ? `<div class="mp-item-note">
                <input type="text" placeholder="Optional note…" data-review-note="${esc(d.id)}|${esc(item.item_id)}" value="${esc(item.review_note || '')}" aria-label="Analyst note for ${esc(item.metric)}">
                <button type="button" class="btn" style="padding:5px 9px;font-size:11px" data-review-btn data-exec="${esc(execId)}" data-dis="${esc(d.id)}" data-item="${esc(item.item_id)}" data-next-status="${item.status === 'reviewed' ? 'open' : 'reviewed'}">${item.status === 'reviewed' ? 'Reopen' : 'Mark reviewed'}</button>
              </div>` : ''}${audit}</td>
            </tr>`;
          }).join('')}
        </tbody></table></div></div>`
        : '<p class="muted" style="margin:6px 0">No items match this filter.</p>';

      return `<details class="mp-disagree-group" data-dis-id="${esc(d.id)}" ${isOpen ? 'open' : ''}>
        <summary>
          <div style="min-width:0;flex:1">
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:4px">
              <span class="mp-badge ${esc(d.severity)}">${esc(d.severity)}</span>
              <span class="mp-badge ${esc(d.status || 'open')}">${esc(String(d.status || 'open').replaceAll('_', ' '))}</span>
              <strong>${esc(groupTitle)}</strong>
            </div>
            <div style="font-size:12.5px;color:#3d2f1d">${esc(d.summary)}</div>
          </div>
          <div style="font-size:11px;color:#725a3c;white-space:nowrap">${items.length ? `${esc(d.reviewed_count ?? 0)}/${items.length} reviewed · Inspect ▾` : 'Details ▾'}</div>
        </summary>
        <div class="mp-disagree-detail-body">
          ${d.cause ? `<p style="margin:0 0 6px"><strong>Reason:</strong> ${esc(d.cause)}</p>` : ''}
          <p style="margin:0 0 6px"><strong>Recommended check:</strong> ${esc(d.action_required || 'Review cited items against source document.')}</p>
          ${d.scope_note ? `<div class="mp-disagree-scope-info"><strong>Consolidated vs Standalone:</strong> ${esc(d.scope_note)}</div>` : ''}
          ${execId ? `<div class="mp-disagree-toolbar">
            <input type="text" placeholder="Optional analyst note (original extracted values are preserved)…" data-review-note="${esc(d.id)}|__GROUP__" aria-label="Group analyst review note">
            <button type="button" class="btn ${groupReviewed ? '' : 'primary'}" data-review-btn data-exec="${esc(execId)}" data-dis="${esc(d.id)}" data-item="" data-next-status="${groupReviewed ? 'open' : 'reviewed'}">${groupReviewed ? 'Reopen group' : 'Mark group reviewed'}</button>
          </div>` : ''}
          ${filterPills}
          ${itemsTable}
        </div>
      </details>`;
    }).join('');

    return `<details class="mp-disagree-box ${allReviewed ? 'all-clear' : ''}">
      <summary style="cursor:pointer;list-style:none">
        <div class="mp-disagree-head" style="margin-bottom:0">
          <h3>Analyst Data Verification &amp; Review (${list.length})</h3>
          <span class="mp-badge ${allReviewed ? 'reviewed' : 'review_required'}">${allReviewed ? 'All reviewed' : `${list.filter((d) => d.status !== 'reviewed').length} open · click to inspect`}</span>
        </div>
      </summary>
      <div style="font-size:11.5px;color:#5f4a2f;margin:8px 0 6px">Unverified or conflicting items are excluded from normal financial displays. Original source figures are preserved intact.</div>
      ${groupsHtml}
    </details>`;
  }
  window.mpRenderDisagreements = renderDataReviewPanel;

  function renderEvaluationBreakdown(evaluation, retrievalEval = null, { showRunButton = false, execId = '' } = {}) {
    const scoreRows = evaluation?.category_scores
      ? [['Overall verification score', evaluation.overall_score], ...Object.entries(evaluation.category_scores)]
      : [];
    const counts = evaluation?.counts || {};
    const listBlock = (title, items) => (items && items.length)
      ? `<div style="margin-top:10px"><h4 style="margin:6px 0;font-size:12px">${esc(title)}</h4><ul style="margin:0;padding-left:18px;font-size:12px;color:#3d4f66">${items.map((x) => `<li>${esc(typeof x === 'string' ? x : JSON.stringify(x))}</li>`).join('')}</ul></div>`
      : '';
    const deductions = (evaluation?.deductions || []).map((item) => `${item.category}: -${item.points} pts — ${item.reason}`);

    const retrievalBlock = retrievalEval
      ? `<div style="margin-top:14px;padding:12px 14px;background:#f4f8ff;border:1px solid #d5e2fb;border-radius:9px">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
            <strong style="font-size:12.5px">Measured Search Evaluation (Top-${esc(retrievalEval.top_k || 5)} · ${esc(retrievalEval.mode || 'hybrid')})</strong>
            <span class="mp-badge validated">Actual measurement</span>
          </div>
          <div class="mp-eval-grid">
            <div class="mp-eval-card"><div class="label">Recall@${esc(retrievalEval.top_k || 5)}</div><div class="val">${esc(retrievalEval.average_recall_at_k ?? '—')}</div><div class="sub">${esc(retrievalEval.total_cases ?? 0)} test quer${retrievalEval.total_cases === 1 ? 'y' : 'ies'}</div></div>
            <div class="mp-eval-card"><div class="label">Precision@${esc(retrievalEval.top_k || 5)}</div><div class="val">${esc(retrievalEval.average_precision_at_k ?? '—')}</div><div class="sub">Relevant hits in top-K</div></div>
            <div class="mp-eval-card"><div class="label">MRR</div><div class="val">${esc(retrievalEval.mrr ?? '—')}</div><div class="sub">Mean Reciprocal Rank</div></div>
          </div>
        </div>`
      : `<div style="margin-top:14px;padding:12px 14px;background:#f7f9fc;border:1px dashed #ccd6e4;border-radius:9px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
          <div>
            <strong style="font-size:12.5px">Search Quality Evaluation (Recall@K · Precision@K · MRR)</strong>
            <div class="muted" style="font-size:11.5px;margin-top:2px">Not yet run for this document.</div>
          </div>
          ${showRunButton && execId ? `<button type="button" class="btn primary" id="mpRunRetrievalEval" data-exec="${esc(execId)}">Run search evaluation</button>` : '<span class="mp-badge unavailable">Not yet run</span>'}
        </div>`;

    return `<div style="margin-top:14px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
        <h3 style="margin:0;font-size:14px">Data Quality &amp; Citation Breakdown</h3>
        <span class="mp-badge ${evaluation?.overall_score !== undefined ? 'validated' : 'unavailable'}">${esc(evaluation?.verdict || 'Unavailable')}</span>
      </div>
      ${scoreRows.length
        ? `<div class="mp-eval-grid">${scoreRows.map(([label, score]) => `<div class="mp-eval-card"><div class="label">${esc(String(label).replaceAll('_', ' '))}</div><div class="val">${esc(score ?? 0)}<small style="font-size:12px;font-weight:500;color:#6c7b8f">/100</small></div><div class="sub">Measured</div></div>`).join('')}</div>`
        : '<p class="muted">No quality scores computed for this document.</p>'}
      ${evaluation?.counts ? `<div class="grid" style="margin-top:8px">
        <div class="card" style="padding:10px 12px"><div class="label" style="font-size:10.5px;color:#65768b">Verified metrics</div><strong>${esc(counts.accepted_metrics ?? 0)}</strong></div>
        <div class="card" style="padding:10px 12px"><div class="label" style="font-size:10.5px;color:#65768b">Rejected metrics</div><strong>${esc(counts.rejected_metrics ?? 0)}</strong></div>
        <div class="card" style="padding:10px 12px"><div class="label" style="font-size:10.5px;color:#65768b">Flagged for review</div><strong>${esc(counts.review_required_metrics ?? 0)}</strong></div>
        <div class="card" style="padding:10px 12px"><div class="label" style="font-size:10.5px;color:#65768b">Risk findings cited</div><strong>${esc(counts.supported_risk_findings ?? 0)}/${esc(counts.risk_findings ?? 0)}</strong></div>
      </div>` : ''}
      ${listBlock('Failed checks', evaluation?.failed_checks)}
      ${listBlock('Quality warnings', evaluation?.warnings)}
      ${listBlock('Score deductions', deductions)}
      ${retrievalBlock}
    </div>`;
  }
  window.mpRenderEvaluationBreakdown = renderEvaluationBreakdown;

  function renderKpiCard(label, valueText, subText = '', change = null) {
    const missing = !valueText;
    const chgHtml = change !== null && change !== undefined && Number.isFinite(Number(change))
      ? `<span class="chg ${Number(change) >= 0 ? 'pos' : 'neg'}">${Number(change) >= 0 ? '+' : ''}${esc(change)}% YoY</span>`
      : '';
    return `<article class="mp-kpi-card ${missing ? 'missing' : ''}">
      <div class="k">${esc(label)}</div>
      <div class="v ${missing ? 'unavail' : ''}">${missing ? 'Verified data unavailable.' : esc(valueText)}</div>
      <div class="s">${chgHtml}${subText ? `<span>${esc(subText)}</span>` : ''}</div>
    </article>`;
  }

  function renderInteractiveMetricBars(verifiedMetrics) {
    const targets = ['revenue', 'operating_revenue', 'operating_expenses', 'ebitda', 'ebit', 'operating_profit', 'profit_before_tax', 'profit_after_tax', 'net_profit', 'operating_cash_flow', 'total_debt'];
    const filtered = verifiedMetrics.filter((m) => targets.includes(String(m.name || '').toLowerCase()) && Number.isFinite(Number(m.value))).slice(0, 12);
    if (!filtered.length) return '<div class="panel"><div class="panelhead"><h2>Key Financial Magnitudes</h2></div><p class="muted">Verified data unavailable.</p></div>';
    const maxVal = Math.max(1, ...filtered.map((m) => Math.abs(Number(m.value))));
    return `<div class="panel"><div class="panelhead"><h2>Key Financial Magnitudes</h2><span class="muted">Verified figures only · hover bars for source citation</span></div>
      ${filtered.map((m) => {
        const pct = Math.max(2, Math.round((Math.abs(Number(m.value)) / maxVal) * 100));
        const color = Number(m.value) < 0 ? '#df6b73' : '#4268e8';
        const loc = m.page ? `p.${m.page}` : m.sheet || 'source';
        return `<div class="barrow" title="${esc(`${m.name}: ${m.original_value ?? m.value} ${m.currency} ${m.unit} (${m.period}, ${m.reporting_scope}) [${loc}]`)}">
          <span>${esc(String(m.name).replaceAll('_', ' '))}<br><small class="muted">${esc(m.period)}</small></span>
          <div class="bar"><span style="width:${pct}%;background:${color}"></span></div>
          <strong style="text-align:right;font-size:11px">${esc(m.original_value ?? m.value)}<br><small class="muted">${esc(loc)}</small></strong>
        </div>`;
      }).join('')}
    </div>`;
  }

  function renderRatioCard(r) {
    return `<article class="mp-ratio-card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap">
        <strong style="font-size:12px">${esc(r.label)}</strong>
        <span class="mp-badge calc">${esc(r.period)}</span>
      </div>
      <div class="mp-rval">${esc(r.value)}<small style="font-size:13px;color:var(--muted)"> ${esc(r.unit)}</small></div>
      <div class="mp-rformula">${esc(r.formula)}</div>
      <p class="muted" style="margin:6px 0">${esc(r.interpretation)}</p>
      <div style="margin-top:6px;display:flex;justify-content:space-between;align-items:center">
        <span class="mp-badge validated">${esc(r.reporting_scope)}</span>
        ${confBar(r.confidence)}
      </div>
    </article>`;
  }

  function buildExecutionSelector() {
    const list = typeof window.mpGetHistory === 'function' ? window.mpGetHistory() : [];
    if (!list.length) return '';
    const selectedId = currentExecution?.execution_id || '';
    const options = list.map((item) => `<option value="${esc(item.execution_id)}" ${item.execution_id === selectedId ? 'selected' : ''}>${esc(item.filename)} · ${esc(item.upload_timestamp ? new Date(item.upload_timestamp).toLocaleDateString() : 'saved')}</option>`).join('');
    return `<div class="panel" style="margin-bottom:14px;padding:12px 16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap"><label for="analysisExecution" style="font-size:12px;font-weight:600">Company report</label><select id="analysisExecution" style="padding:8px 10px;max-width:100%;min-width:250px;border:1px solid var(--line);border-radius:8px;background:#fff">${options}</select></div>`;
  }

  // 1. OVERVIEW — executive financial KPIs, health summary, strengths & weaknesses
  window.overview = function () {
    const exec = currentExecution;
    if (!exec) {
      return head('Overview', 'Executive financial snapshot grounded exclusively in verified filings.', `<button class="btn primary" onclick="navigate('Research Workspace')">Upload Report</button>`) +
        '<div class="panel"><p class="muted">Verified data unavailable. Upload a PDF, XLSX, or CSV financial statement in Research Workspace to view verified KPIs, health, risks, and comparisons.</p></div>';
    }
    const { verified, excluded } = getVerifiedMetrics(exec);
    const { primaryScope, latestPeriod, byName } = getPrimaryScopeAndLatest(verified);
    const company = exec.analyst_explanations?.company_name || exec.document_metadata?.company_name || exec.filename || 'Company';

    const rev = byName.operating_revenue || byName.revenue;
    const pat = byName.profit_after_tax || byName.net_profit;
    const ebitda = byName.ebitda;
    const eps = byName.eps;
    const assets = byName.total_assets;
    const liab = byName.total_liabilities;
    const debt = byName.total_debt;
    const cash = byName.cash_and_equivalents || byName.cash_and_cash_equivalents;
    const revG = findGrowth(exec, ['operating_revenue', 'revenue']);
    const patG = findGrowth(exec, ['profit_after_tax', 'net_profit']);
    const ebitdaM = findVerifiedRatio(exec, ['ebitda_margin'], primaryScope, latestPeriod);

    const kpiGrid = `<section class="mp-kpi-grid">
      ${renderKpiCard('Revenue', fmtMoneyVal(rev), rev ? `${rev.period} · ${rev.reporting_scope}` : '', revG?.percentage_change ?? null)}
      ${renderKpiCard('Net Profit', fmtMoneyVal(pat), pat ? `${pat.period} · ${pat.reporting_scope}` : '', patG?.percentage_change ?? null)}
      ${renderKpiCard('EBITDA', fmtMoneyVal(ebitda), ebitdaM ? `Margin: ${ebitdaM.value}%` : (ebitda ? ebitda.period : ''), null)}
      ${renderKpiCard('EPS', fmtMoneyVal(eps), eps ? `${eps.period} · ${eps.reporting_scope}` : '', null)}
      ${renderKpiCard('Total Assets', fmtMoneyVal(assets), assets ? `${assets.period} · ${assets.reporting_scope}` : '', null)}
      ${renderKpiCard('Total Liabilities', fmtMoneyVal(liab), liab ? `${liab.period} · ${liab.reporting_scope}` : '', null)}
      ${renderKpiCard('Total Debt', fmtMoneyVal(debt), debt ? `${debt.period} · ${debt.reporting_scope}` : '', null)}
      ${renderKpiCard('Cash & Equivalents', fmtMoneyVal(cash), cash ? `${cash.period} · ${cash.reporting_scope}` : '', null)}
    </section>`;

    const banner = `<section class="mp-exec-banner">
      <h2>${esc(company)} · ${esc(latestPeriod || 'Verified Financial Snapshot')}</h2>
      <p>${esc(exec.synthesis?.headline || (verified.length ? `${verified.length} verified financial metric(s) available (${primaryScope} scope).` : 'Verified data unavailable.'))}</p>
      <p style="font-size:12px;opacity:.9">${esc(exec.synthesis?.risk_summary || '')}${excluded.length ? ` · ${excluded.length} unverified/conflicting item(s) withheld from display.` : ''}</p>
      ${(exec.synthesis?.key_highlights || []).length ? `<div class="mp-exec-highlights">${exec.synthesis.key_highlights.map((h) => `<span class="mp-exec-chip">${esc(h)}</span>`).join('')}</div>` : ''}
    </section>`;

    const risks = (exec.risk_analysis?.findings_8part || []).filter((r) => r.finding_classification !== 'EXTRACTION_DATA_ISSUE').slice(0, 2);
    const topRisksHtml = risks.length
      ? `<div class="panel"><div class="panelhead"><h2>Priority Financial Risks</h2><button class="btn" onclick="navigate('Risk Intelligence')">View all risks →</button></div>${risks.map((r) => render8PartCard(r)).join('')}</div>`
      : '';

    return head('Overview', `Executive financial snapshot for ${esc(company)}.`, `<button class="btn" onclick="navigate('Financial Analysis')">Statements</button> <button class="btn" onclick="navigate('Company Comparison')">Compare</button> <button class="btn primary" onclick="navigate('Reports')">Reports</button>`) +
      buildExecutionSelector() +
      banner +
      kpiGrid +
      renderFinancialBrief(exec.analyst_explanations?.overview) +
      renderInteractiveMetricBars(verified) +
      topRisksHtml +
      renderDataReviewPanel(exec.evidence_verification, exec.execution_id);
  };

  // 2. FINANCIAL ANALYSIS — P&L performance, expenses, cash flow movements & verified tables
  function renderUpgradedFinancialAnalysis() {
    const exec = currentExecution;
    const selector = buildExecutionSelector();
    if (!exec) {
      return head('Financial Analysis', 'Verified revenue, operating expenses, profitability, and cash flow statements.') +
        selector +
        '<div class="panel"><p class="muted">Verified data unavailable. Upload a PDF, XLSX, or CSV in Research Workspace.</p></div>';
    }
    const { verified, excluded } = getVerifiedMetrics(exec);
    const { latestPeriod, byName } = getPrimaryScopeAndLatest(verified);
    const fa = exec.financial_analysis || {};
    const growth = fa.growth_metrics || [];
    const notCalculated = Array.isArray(fa.not_calculated) ? fa.not_calculated : [];
    const suppressedCount = (exec.red_flags?.suppressed_boilerplate || []).length;

    const rev = byName.operating_revenue || byName.revenue;
    const opex = byName.operating_expenses || byName.total_expenses;
    const ebit = byName.operating_profit || byName.ebit;
    const ebitda = byName.ebitda;
    const pbt = byName.profit_before_tax;
    const pat = byName.profit_after_tax || byName.net_profit;
    const ocf = byName.operating_cash_flow;
    const icf = byName.investing_cash_flow;
    const fcfFin = byName.financing_cash_flow;

    const stmtGrid = `<section class="mp-kpi-grid">
      ${renderKpiCard('Revenue', fmtMoneyVal(rev), rev ? `${rev.period} · ${rev.reporting_scope}` : '')}
      ${renderKpiCard('Operating Expenses', fmtMoneyVal(opex), opex ? `${opex.period} · ${opex.reporting_scope}` : '')}
      ${renderKpiCard('Operating Profit', fmtMoneyVal(ebit), ebit ? `${ebit.period} · ${ebit.reporting_scope}` : '')}
      ${renderKpiCard('EBITDA', fmtMoneyVal(ebitda), ebitda ? `${ebitda.period} · ${ebitda.reporting_scope}` : '')}
      ${renderKpiCard('Profit Before Tax', fmtMoneyVal(pbt), pbt ? `${pbt.period} · ${pbt.reporting_scope}` : '')}
      ${renderKpiCard('Net Profit', fmtMoneyVal(pat), pat ? `${pat.period} · ${pat.reporting_scope}` : '')}
      ${renderKpiCard('Operating Cash Flow', fmtMoneyVal(ocf), ocf ? `${ocf.period} · ${ocf.reporting_scope}` : '')}
      ${renderKpiCard('Investing Cash Flow', fmtMoneyVal(icf), icf ? `${icf.period} · ${icf.reporting_scope}` : '')}
      ${renderKpiCard('Financing Cash Flow', fmtMoneyVal(fcfFin), fcfFin ? `${fcfFin.period} · ${fcfFin.reporting_scope}` : '')}
    </section>`;

    const growthTable = growth.length
      ? `<div class="panel"><h2>Period-over-Period Movement</h2><div class="tablewrap"><table><thead><tr><th>METRIC</th><th>PREVIOUS</th><th>CURRENT</th><th>CHANGE %</th><th>SCOPE</th><th>FORMULA</th></tr></thead><tbody>${growth.map((g) => `<tr>
          <td><strong>${esc(g.metric.replaceAll('_', ' '))}</strong></td>
          <td>${esc(g.previous_value)} <small class="muted">${esc(g.previous_period)}</small></td>
          <td>${esc(g.current_value)} <small class="muted">${esc(g.current_period)}</small></td>
          <td><span class="mp-badge ${g.percentage_change >= 0 ? 'validated' : 'high'}">${g.percentage_change >= 0 ? '+' : ''}${esc(g.percentage_change)}%</span></td>
          <td>${esc(g.reporting_scope)}</td>
          <td><small>${esc(g.formula)}</small></td>
        </tr>`).join('')}</tbody></table></div></div>`
      : '';

    const metricRows = verified.length
      ? `<div class="panel"><h2>Verified Statement Figures (${verified.length})</h2><div class="tablewrap"><table><thead><tr><th>METRIC</th><th>VALUE</th><th>CURRENCY / UNIT</th><th>PERIOD / SCOPE</th><th>SOURCE &amp; PAGE</th></tr></thead><tbody>${verified.map((m) => `<tr>
          <td><strong>${esc(String(m.name).replaceAll('_', ' '))}</strong>${m.section_heading ? `<br><small class="muted">${esc(m.section_heading)}</small>` : ''}</td>
          <td><strong>${esc(m.original_value ?? m.value)}</strong></td>
          <td>${esc([m.currency, m.unit].filter(Boolean).join(' · ') || '—')}</td>
          <td>${esc(m.period)}<br><small class="muted">${esc(m.reporting_scope)}</small></td>
          <td>${esc(m.source)}${m.page ? ` · p.${esc(m.page)}` : m.sheet ? ` · ${esc(m.sheet)}` : ''}<br>${confBar(Math.round((m.extraction_confidence || 0.85) * 100))}</td>
        </tr>`).join('')}</tbody></table></div></div>`
      : '<div class="panel"><h2>Verified Statement Figures</h2><p class="muted">Verified data unavailable.</p></div>';

    const withheldNote = (notCalculated.length || excluded.length)
      ? `<details class="mp-notcalc-box">
          <summary>
            <strong>Withheld / Unverified Items (${excluded.length + notCalculated.length})</strong>
            <span class="mp-badge partial">Analyst review only</span>
          </summary>
          <p class="muted" style="font-size:11.5px;margin:8px 0">Excluded from normal financial displays because of missing units, unknown scope, footnotes, conflicting figures, or implausible swings.</p>
          ${notCalculated.length ? `<div class="tablewrap"><table><thead><tr><th>INDICATOR</th><th>PERIOD / SCOPE</th><th>REASON</th></tr></thead><tbody>${notCalculated.map((n) => `<tr><td><strong>${esc(String(n.metric_name || '').replaceAll('_', ' '))}</strong></td><td>${esc(n.period || '—')} · ${esc(n.reporting_scope || 'unknown')}</td><td>${esc(n.reason || 'Safety check failed')}</td></tr>`).join('')}</tbody></table></div>` : ''}
        </details>`
      : '';

    const boilerplateNote = suppressedCount
      ? `<div class="notice" style="margin:12px 0"><strong>Audit screening note:</strong> ${suppressedCount} generic or negated material-weakness sentence(s) were filtered out as non-alerts.</div>`
      : '';

    return head('Financial Analysis', `Revenue, expenses, profitability, and cash flow statements${latestPeriod ? ` · ${esc(latestPeriod)}` : ''} for ${esc(exec.filename || 'selected report')}.`, reportButtons('complete') + ' ' + reportButtons('extraction', ['pdf', 'csv', 'json'])) +
      selector +
      stmtGrid +
      renderFinancialBrief(exec.analyst_explanations?.statements) +
      boilerplateNote +
      renderInteractiveMetricBars(verified) +
      growthTable +
      metricRows +
      withheldNote +
      renderDataReviewPanel(exec.evidence_verification, exec.execution_id);
  }
  window.mpRenderUpgradedFinancialAnalysis = renderUpgradedFinancialAnalysis;

  // 3. FINANCIAL HEALTH — verified ratios grouped cleanly with clear interpretation
  window.financialHealth = function () {
    const exec = currentExecution;
    if (!exec) {
      return head('Financial Health', 'Liquidity, solvency, profitability, return, and efficiency indicators.') +
        '<div class="panel"><p class="muted">Verified data unavailable. Upload a PDF, XLSX, or CSV in Research Workspace.</p></div>';
    }
    const safeRatios = (exec.financial_analysis?.ratios || []).filter((r) => r.calculation_status !== 'NEEDS_REVIEW' && !r.anomaly_detected);
    const groups = [
      ['Liquidity', [
        { name: 'current_ratio', label: 'Current Ratio' },
        { name: 'quick_ratio', label: 'Quick Ratio' },
        { name: 'cash_conversion_ratio', label: 'Cash Conversion (OCF/PAT)' },
      ]],
      ['Solvency & Leverage', [
        { name: 'debt_to_equity_ratio', label: 'Debt-to-Equity' },
        { name: 'interest_coverage_ratio', label: 'Interest Coverage' },
      ]],
      ['Profitability Margins', [
        { name: 'gross_margin', label: 'Gross Profit Margin' },
        { name: 'operating_margin', label: 'Operating Profit Margin' },
        { name: 'ebitda_margin', label: 'EBITDA Margin' },
        { name: 'net_profit_margin', label: 'Net Profit Margin' },
      ]],
      ['Returns & Efficiency', [
        { name: 'return_on_equity', label: 'ROE' },
        { name: 'return_on_assets', label: 'ROA' },
        { name: 'return_on_capital_employed', label: 'ROCE' },
        { name: 'asset_turnover', label: 'Asset Turnover' },
      ]],
    ];

    const sectionsHtml = groups.map(([title, items]) => {
      const cards = items.map((it) => {
        const found = safeRatios.find((r) => r.name === it.name);
        if (found) return renderRatioCard(found);
        return `<article class="mp-ratio-card" style="background:#fafbfc;border-style:dashed;opacity:.85">
          <strong style="font-size:12px">${esc(it.label)}</strong>
          <div class="mp-rval" style="font-size:13px;color:#7a889a;font-weight:500">Verified data unavailable.</div>
          <p class="muted" style="font-size:11px;margin:4px 0">Requires verified, unit- and scope-matched statement inputs.</p>
        </article>`;
      }).join('');
      return `<div class="panel"><h2>${esc(title)}</h2><div class="mp-ratio-grid">${cards}</div></div>`;
    }).join('');

    return head('Financial Health', `Verified ratio scorecard and plain-language health interpretation for ${esc(exec.filename || '')}.`) +
      buildExecutionSelector() +
      renderFinancialBrief(exec.analyst_explanations?.ratios) +
      sectionsHtml;
  };

  // 4. RISK INTELLIGENCE — confirmed financial risks vs ambiguous disclosures vs extraction/data issues
  let riskFilter = 'all';
  function renderUpgradedRiskIntelligence() {
    const exec = currentExecution;
    if (!exec) {
      return head('Risk Intelligence', 'Liquidity, leverage, profitability, cash flow, concentration, and audit disclosure screening.') +
        '<div class="panel"><p class="muted">Verified data unavailable. Upload a source document in Research Workspace.</p></div>';
    }
    const allFindings = exec.risk_analysis?.findings_8part || exec.red_flags?.findings_8part || [];
    const confirmedCount = allFindings.filter((f) => f.finding_classification === 'CONFIRMED_RISK' || !f.finding_classification).length;
    const ambiguousCount = allFindings.filter((f) => f.finding_classification === 'AMBIGUOUS_DISCLOSURE').length;
    const dataIssueCount = allFindings.filter((f) => f.finding_classification === 'EXTRACTION_DATA_ISSUE').length;

    const visible = riskFilter === 'all'
      ? allFindings
      : ['confirmed_risk', 'ambiguous_disclosure', 'extraction_data_issue'].includes(riskFilter)
        ? allFindings.filter((f) => String(f.finding_classification || 'CONFIRMED_RISK').toLowerCase() === riskFilter)
        : allFindings.filter((f) => String(f.severity).toLowerCase() === riskFilter);

    const levels = ['high', 'medium', 'low', 'informational'];
    const sevCounts = Object.fromEntries(levels.map((l) => [l, allFindings.filter((f) => String(f.severity).toLowerCase() === l).length]));
    const maxCount = Math.max(1, ...Object.values(sevCounts));
    const colors = { high: '#df6b73', medium: '#d98b20', low: '#4268e8', informational: '#8091a8' };

    return head('Risk Intelligence', `Distinguishing confirmed financial risks, ambiguous disclosures, and data issues for ${esc(exec.filename || '')}.`, reportButtons('red_flag', ['pdf', 'json'])) +
      buildExecutionSelector() +
      renderFinancialBrief(exec.analyst_explanations?.risk) +
      `<div class="panel"><div class="panelhead"><h2>Risk Classification Summary</h2><span class="mp-badge ${sevCounts.high ? 'high' : 'validated'}">${allFindings.length} finding(s)</span></div>
        <div class="mp-kpi-grid" style="margin-top:6px">
          ${renderKpiCard('Confirmed Risks', String(confirmedCount), 'Financial & audit findings')}
          ${renderKpiCard('Ambiguous Disclosures', String(ambiguousCount), 'Requires reading context')}
          ${renderKpiCard('Extraction / Data Issues', String(dataIssueCount), 'Not company distress')}
          ${renderKpiCard('High Severity', String(sevCounts.high), 'Priority review')}
        </div>
        <div class="grid" style="margin-top:10px">${levels.map((l) => `<div class="card" style="padding:12px"><div class="label" style="text-transform:capitalize">${esc(l)} · ${sevCounts[l]}</div><div style="height:8px;background:#edf1f6;border-radius:6px;margin-top:8px"><div style="height:8px;width:${Math.round((sevCounts[l] / maxCount) * 100)}%;background:${colors[l]};border-radius:6px"></div></div></div>`).join('')}</div>
      </div>` +
      `<div class="panel"><div class="panelhead"><h2>Findings Breakdown</h2></div>
        <div class="mp-filter-row">
          <button type="button" class="mp-filter-btn ${riskFilter === 'all' ? 'active' : ''}" data-risk-filter="all">All (${allFindings.length})</button>
          <button type="button" class="mp-filter-btn ${riskFilter === 'confirmed_risk' ? 'active' : ''}" data-risk-filter="confirmed_risk">Confirmed risks (${confirmedCount})</button>
          <button type="button" class="mp-filter-btn ${riskFilter === 'ambiguous_disclosure' ? 'active' : ''}" data-risk-filter="ambiguous_disclosure">Ambiguous (${ambiguousCount})</button>
          <button type="button" class="mp-filter-btn ${riskFilter === 'extraction_data_issue' ? 'active' : ''}" data-risk-filter="extraction_data_issue">Data issues (${dataIssueCount})</button>
          <button type="button" class="mp-filter-btn ${riskFilter === 'high' ? 'active' : ''}" data-risk-filter="high">High (${sevCounts.high})</button>
        </div>
        ${visible.length ? visible.map((f, idx) => render8PartCard(f, idx === 0)).join('') : '<div class="empty">No findings match this filter.</div>'}
      </div>` +
      renderDataReviewPanel(exec.evidence_verification, exec.execution_id);
  }
  window.riskIntelligence = renderUpgradedRiskIntelligence;

  function refreshCurrentViewAfterReview() {
    if (page === 'Overview') view.innerHTML = window.overview();
    else if (page === 'Financial Analysis') view.innerHTML = renderUpgradedFinancialAnalysis();
    else if (page === 'Risk Intelligence') view.innerHTML = renderUpgradedRiskIntelligence();
    else if (page === 'Financial Health') view.innerHTML = window.financialHealth();
    else if (page === 'Reports' && typeof window.mpRefreshReportsView === 'function') {
      window.mpRefreshReportsView();
      return;
    }
    bindIntelligenceEvents();
    bindReportButtons();
  }

  function bindIntelligenceEvents() {
    document.querySelectorAll('[data-risk-filter]').forEach((btn) => {
      btn.onclick = () => {
        riskFilter = btn.dataset.riskFilter;
        view.innerHTML = renderUpgradedRiskIntelligence();
        bindIntelligenceEvents();
        bindReportButtons();
      };
    });

    document.querySelectorAll('details.mp-disagree-group').forEach((det) => {
      det.addEventListener('toggle', () => {
        const id = det.dataset.disId;
        if (!id) return;
        if (det.open) expandedDisagreements.add(id);
        else expandedDisagreements.delete(id);
      });
    });

    document.querySelectorAll('[data-dis-filter]').forEach((btn) => {
      btn.onclick = () => {
        const [disId, filterVal] = btn.dataset.disFilter.split(':');
        disagreementTypeFilter[disId] = filterVal;
        expandedDisagreements.add(disId);
        refreshCurrentViewAfterReview();
      };
    });

    document.querySelectorAll('[data-review-btn]').forEach((btn) => {
      btn.onclick = async () => {
        const execId = btn.dataset.exec;
        const disId = btn.dataset.dis;
        const itemId = btn.dataset.item || null;
        const nextStatus = btn.dataset.nextStatus || 'reviewed';
        const noteKey = `${disId}|${itemId || '__GROUP__'}`;
        const noteInput = document.querySelector(`[data-review-note="${CSS.escape(noteKey)}"]`);
        const note = noteInput ? noteInput.value.trim() : '';
        btn.disabled = true;
        const oldText = btn.textContent;
        btn.textContent = 'Saving…';
        try {
          const res = await fetch(`/api/documents/${encodeURIComponent(execId)}/disagreements/review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ disagreement_id: disId, item_id: itemId, status: nextStatus, note }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
          if (currentExecution && currentExecution.execution_id === execId) {
            currentExecution.evidence_verification = data.evidence_verification;
            currentExecution.analyst_reviews = data.analyst_reviews;
            if (data.analyst_explanations) currentExecution.analyst_explanations = data.analyst_explanations;
          }
          expandedDisagreements.add(disId);
          if (typeof window.mpInvalidateReportPreview === 'function') window.mpInvalidateReportPreview();
          toast(nextStatus === 'reviewed' ? 'Marked as reviewed (original value preserved).' : 'Reopened for analyst review.');
          refreshCurrentViewAfterReview();
        } catch (err) {
          toast(`Review save failed: ${err.message}`);
          btn.disabled = false;
          btn.textContent = oldText;
        }
      };
    });
  }
  window.mpBindIntelligenceEvents = bindIntelligenceEvents;

  // Hook navigation cleanly (map legacy 'AI Agents' -> 'Overview', 'AI Research Chat' -> 'Research & Insights')
  window.navigate = function (name) {
    if (name === 'AI Agents') name = 'Overview';
    if (name === 'AI Research Chat') name = 'Research & Insights';
    originalNavigate(name);
    if (name === 'Overview' || name === 'Financial Health') {
      bindIntelligenceEvents();
    } else if (name === 'Financial Analysis') {
      view.innerHTML = renderUpgradedFinancialAnalysis();
      bindReportButtons();
      bindIntelligenceEvents();
    } else if (name === 'Risk Intelligence') {
      view.innerHTML = renderUpgradedRiskIntelligence();
      bindReportButtons();
      bindIntelligenceEvents();
    }
  };
})();
