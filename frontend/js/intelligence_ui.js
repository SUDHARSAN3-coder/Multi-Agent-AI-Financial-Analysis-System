/* MarketPulse Multi-Agent Intelligence UI Enhancement
 * Upgrades Overview, Financial Analysis, Financial Health, Risk Intelligence,
 * AI Agents & Monitoring, Company Comparison, and Settings with:
 * - Universal 8-Part Explanation Framework expandable cards
 * - Epistemic separation badges (Verified Fact / Calculated / Interpretation / Hypothesis / Recommendation)
 * - Cross-agent disagreement alerts & 9-agent execution trace
 * - Interactive semantic/hybrid RAG search & retrieval diagnostics
 */
(function () {
  const originalNavigate = window.navigate;
  const originalCompact = window.compactExecution;

  // Ensure new intelligence fields survive compactExecution()
  window.compactExecution = function (data) {
    const base = typeof originalCompact === 'function' ? originalCompact(data) : { ...data };
    return {
      ...base,
      document_metadata: data.document_metadata || base.document_metadata || {},
      document_warnings: data.document_warnings || base.document_warnings || [],
      document_agent: data.document_agent || base.document_agent || null,
      financial_analysis_status: data.financial_analysis_status || base.financial_analysis_status || null,
      financial_analysis: data.financial_analysis || base.financial_analysis || null,
      risk_analysis: data.risk_analysis || base.risk_analysis || null,
      evidence_verification: data.evidence_verification || base.evidence_verification || null,
      synthesis: data.synthesis || base.synthesis || null,
      agent_trace: data.agent_trace || base.agent_trace || [],
      rag_metadata: data.rag_metadata || base.rag_metadata || null,
      embedded_chunks: data.embedded_chunks ?? base.embedded_chunks ?? 0,
      stage_errors: data.stage_errors || base.stage_errors || [],
    };
  };

  // Add "AI Agents" navigation item directly into sidebar (if not already present)
  function ensureAgentsNavButton() {
    const navEl = document.getElementById('nav');
    if (!navEl) return;
    if (navEl.querySelector('[data-page="AI Agents"]')) return;
    if (typeof sections !== 'undefined' && Array.isArray(sections) && !sections.some((s) => s[0] === 'AI Agents')) {
      sections.splice(5, 0, ['AI Agents', '⬢']);
    }
    const btn = document.createElement('button');
    btn.innerHTML = '<span class="ico">⬢</span>AI Agents';
    btn.dataset.page = 'AI Agents';
    btn.onclick = () => window.navigate('AI Agents');
    const settingsBtn = navEl.querySelector('[data-page="Settings"]');
    if (settingsBtn) navEl.insertBefore(btn, settingsBtn);
    else navEl.append(btn);
  }
  ensureAgentsNavButton();

  function confBar(pct) {
    const n = Math.max(0, Math.min(100, Number(pct) || 0));
    const cls = n >= 80 ? 'high' : n >= 55 ? 'mid' : 'low';
    return `<span class="mp-conf-wrap"><span class="mp-conf-bar ${cls}"><span style="width:${n}%"></span></span>${n}% conf</span>`;
  }

  function render8PartCard(item, openByDefault = false) {
    const fw = item.framework || {};
    const ep = item.epistemic || {};
    const sev = String(item.severity || fw.severity || 'informational').toLowerCase();
    const status = String(item.validation_status || 'validated').toLowerCase();
    return `<details class="mp-explain-card" ${openByDefault ? 'open' : ''}>
      <summary>
        <div class="mp-explain-title">
          <strong>${esc(item.title || 'Finding')}</strong>
          <small>${esc(item.category ? item.category.replaceAll('_', ' ') : 'analysis')}${item.period ? ` · ${esc(item.period)}` : ''}${item.reporting_scope && item.reporting_scope !== 'unknown' ? ` · ${esc(item.reporting_scope)}` : ''}</small>
        </div>
        <div class="mp-explain-meta">
          <span class="mp-badge ${esc(sev)}">${esc(sev)}</span>
          <span class="mp-badge ${esc(status)}">${esc(status.replaceAll('_', ' '))}</span>
          ${confBar(item.confidence)}
        </div>
      </summary>
      <div class="mp-explain-body">
        <div class="mp-explain-cell"><span class="mp-cell-label">1 · What happened</span>${esc(fw.what || '—')}</div>
        <div class="mp-explain-cell"><span class="mp-cell-label">2 · Supporting evidence</span>${esc(fw.evidence || 'Evidence unavailable')}</div>
        <div class="mp-explain-cell"><span class="mp-cell-label">3 · Why it happened</span>${esc(fw.why || 'Requires further disclosure review')}</div>
        <div class="mp-explain-cell"><span class="mp-cell-label">4 · Why it matters</span>${esc(fw.why_it_matters || '—')}</div>
        <div class="mp-explain-cell"><span class="mp-cell-label">5 · Severity assessment</span><span class="mp-badge ${esc(sev)}">${esc(fw.severity || sev)}</span></div>
        <div class="mp-explain-cell"><span class="mp-cell-label">6 · Recommended action</span>${esc(fw.recommended_action || '—')}</div>
        <div class="mp-explain-cell"><span class="mp-cell-label">7 · Monitoring plan</span>${esc(fw.monitoring || '—')}</div>
        <div class="mp-explain-cell"><span class="mp-cell-label">8 · Limitations & confidence</span>${esc(fw.limitations_and_confidence || '—')}</div>
        <div class="mp-explain-epistemic">
          <div><span class="mp-badge fact">Verified facts</span> ${(ep.verified_facts || []).length ? (ep.verified_facts || []).map((f) => `${esc(f.name)}: ${esc(f.original_value)} ${esc(f.currency)} ${esc(f.unit)} (${f.page ? `p.${esc(f.page)}` : esc(f.sheet || 'source')})`).join(' · ') : 'None directly attached'}</div>
          ${(ep.calculated_results || []).length ? `<div><span class="mp-badge calc">Calculated</span> ${(ep.calculated_results || []).map((c) => `${esc(c.formula)} = <strong>${esc(c.value)}</strong>`).join(' · ')}</div>` : ''}
          <div><span class="mp-badge interp">Interpretation</span> ${esc(ep.analyst_interpretation || '—')}</div>
          ${(ep.hypotheses || []).length ? `<div><span class="mp-badge hypo">Hypotheses</span> ${esc(ep.hypotheses.join(' · '))}</div>` : ''}
          <div><span class="mp-badge rec">Recommendation</span> ${esc((ep.recommendations || []).join(' · ') || fw.recommended_action || '—')}</div>
        </div>
      </div>
    </details>`;
  }

  function renderDisagreements(verification) {
    const list = verification?.disagreements || [];
    if (!list.length) return '';
    return `<section class="mp-disagree-box">
      <h3>Cross-Agent Disagreements & Review Alerts (${list.length})</h3>
      ${list.map((d) => `<div class="mp-disagree-item">
        <span class="mp-badge ${esc(d.severity)}">${esc(d.severity)}</span>
        <strong>${esc((d.agents || []).join(' vs '))}</strong> — ${esc(d.summary)}
        <div style="margin-top:3px;font-size:11px"><strong>Action:</strong> ${esc(d.action_required)}</div>
      </div>`).join('')}
    </section>`;
  }

  function renderSynthesisBanner(exec) {
    const syn = exec?.synthesis;
    if (!syn) return '';
    const highlights = (syn.key_highlights || []).map((h) => `<span class="mp-exec-chip">${esc(h)}</span>`).join('');
    return `<section class="mp-exec-banner">
      <h2>Executive Intelligence Summary · ${esc(exec.filename || 'Latest analysis')}</h2>
      <p>${esc(syn.headline || '')}</p>
      <p style="font-size:12px;opacity:.92">${esc(syn.risk_summary || '')} · Citation coverage: <strong>${esc(syn.citation_coverage_percent ?? 0)}%</strong></p>
      ${highlights ? `<div class="mp-exec-highlights">${highlights}</div>` : ''}
    </section>`;
  }

  function renderInteractiveMetricBars(metrics) {
    const targets = ['revenue', 'operating_revenue', 'ebitda', 'ebit', 'profit_before_tax', 'profit_after_tax', 'operating_cash_flow', 'total_debt'];
    const filtered = metrics.filter((m) => targets.includes(m.name) && Number.isFinite(Number(m.value))).slice(0, 12);
    if (!filtered.length) return '';
    const maxVal = Math.max(1, ...filtered.map((m) => Math.abs(Number(m.value))));
    return `<div class="panel"><div class="panelhead"><h2>Key Financial Magnitudes</h2><span class="muted">Hover bars for exact source citation & confidence</span></div>
      ${filtered.map((m) => {
        const pct = Math.max(2, Math.round((Math.abs(Number(m.value)) / maxVal) * 100));
        const color = Number(m.value) < 0 ? '#df6b73' : '#4268e8';
        const loc = m.page ? `p.${m.page}` : m.sheet || 'source';
        return `<div class="barrow" title="${esc(`${m.name}: ${m.original_value} ${m.currency} ${m.unit} (${m.period}, ${m.reporting_scope}) [${loc}]`)}">
          <span>${esc(m.name.replaceAll('_', ' '))}<br><small class="muted">${esc(m.period)}</small></span>
          <div class="bar"><span style="width:${pct}%;background:${color}"></span></div>
          <strong style="text-align:right;font-size:11px">${esc(m.original_value ?? m.value)}<br><small class="muted">${esc(loc)}</small></strong>
        </div>`;
      }).join('')}
    </div>`;
  }

  // Upgrade Overview with Executive Banner & Disagreement Alert
  const prevOverview = window.overview;
  window.overview = function () {
    const base = typeof prevOverview === 'function' ? prevOverview() : '';
    if (!currentExecution) return base;
    const banner = renderSynthesisBanner(currentExecution);
    const disagree = renderDisagreements(currentExecution.evidence_verification);
    const risks = (currentExecution.risk_analysis?.findings_8part || currentExecution.red_flags?.findings_8part || []).slice(0, 2);
    const topFindings = risks.length
      ? `<div class="panel"><div class="panelhead"><h2>Priority 8-Part Findings</h2><button class="btn" onclick="navigate('Risk Intelligence')">View all risks →</button></div>${risks.map((r) => render8PartCard(r)).join('')}</div>`
      : '';
    return base.replace('<div class="grid">', `${banner}${disagree}<div class="grid">`) + topFindings;
  };

  function buildExecutionSelector() {
    const list = typeof window.mpGetHistory === 'function' ? window.mpGetHistory() : [];
    if (!list.length) return '';
    const selectedId = currentExecution?.execution_id || '';
    const options = list.map((item) => `<option value="${esc(item.execution_id)}" ${item.execution_id === selectedId ? 'selected' : ''}>${esc(item.filename)} · ${esc(item.upload_timestamp || item.status || 'saved result')}</option>`).join('');
    return `<div class="panel" style="margin-bottom:16px"><label for="analysisExecution">Analyzed document</label><select id="analysisExecution" style="margin-left:10px;padding:8px;max-width:100%;min-width:260px;border:1px solid var(--line);border-radius:8px">${options}</select></div>`;
  }

  // Upgrade Financial Analysis with Comprehensive Ratios + 8-Part Drawers + Magnitude Chart
  function renderUpgradedFinancialAnalysis() {
    const exec = currentExecution;
    const selector = buildExecutionSelector();
    if (!exec) {
      return head('Financial Analysis', 'Evidence-backed financial metrics, ratios, and 8-part explanations.') +
        selector +
        '<div class="panel"><p>No saved document analysis is available. Upload a PDF, XLSX, or CSV in Research Workspace.</p></div>';
    }
    const fa = exec.financial_analysis || {};
    const ratios = fa.ratios || [];
    const explained = fa.explained_findings || [];
    const growth = fa.growth_metrics || [];
    const missing = fa.missing_indicators || [];
    const metrics = (exec.validated_extraction || exec.extraction || {}).metrics || [];

    const ratioCards = ratios.length
      ? `<div class="mp-ratio-grid">${ratios.map((r) => `<article class="mp-ratio-card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
            <strong style="font-size:12px">${esc(r.label)}</strong>
            <span class="mp-badge calc">${esc(r.period)}</span>
          </div>
          <div class="mp-rval">${esc(r.value)}<small style="font-size:13px;color:var(--muted)"> ${esc(r.unit)}</small></div>
          <div class="mp-rformula">${esc(r.formula)}</div>
          <p class="muted" style="margin:6px 0">${esc(r.interpretation)}</p>
          <p style="font-size:10px;color:#6c7d94;margin:4px 0"><strong>Context:</strong> ${esc(r.industry_note || '')}</p>
          <div style="margin-top:6px;display:flex;justify-content:space-between;align-items:center">
            <span class="mp-badge validated">${esc(r.reporting_scope)}</span>
            ${confBar(r.confidence)}
          </div>
        </article>`).join('')}</div>`
      : '<p class="muted">Insufficient paired inputs to calculate comprehensive ratios.</p>';

    const growthTable = growth.length
      ? `<div class="panel"><h2>Period-over-Period Growth</h2><div class="tablewrap"><table><thead><tr><th>METRIC</th><th>PREVIOUS</th><th>CURRENT</th><th>CHANGE %</th><th>SCOPE</th><th>FORMULA</th></tr></thead><tbody>${growth.map((g) => `<tr>
          <td><strong>${esc(g.metric.replaceAll('_', ' '))}</strong></td>
          <td>${esc(g.previous_value)} <small class="muted">${esc(g.previous_period)}</small></td>
          <td>${esc(g.current_value)} <small class="muted">${esc(g.current_period)}</small></td>
          <td><span class="mp-badge ${g.percentage_change >= 0 ? 'validated' : 'high'}">${g.percentage_change >= 0 ? '+' : ''}${esc(g.percentage_change)}%</span></td>
          <td>${esc(g.reporting_scope)}</td>
          <td><small>${esc(g.formula)}</small></td>
        </tr>`).join('')}</tbody></table></div></div>`
      : '';

    const missingBox = missing.length
      ? `<div class="notice"><strong>Explicitly omitted indicators (no fabrication):</strong><ul style="margin:6px 0 0;padding-left:18px">${missing.map((m) => `<li><strong>${esc(m.indicator.replaceAll('_', ' '))}</strong> (${esc(m.period)}, ${esc(m.reporting_scope)}): ${esc(m.reason)}</li>`).join('')}</ul></div>`
      : '';

    const metricRows = metrics.length
      ? `<div class="panel"><h2>Validated Extracted Metrics (${metrics.length})</h2><div class="tablewrap"><table><thead><tr><th>METRIC</th><th>ORIGINAL VALUE</th><th>CURRENCY / UNIT</th><th>PERIOD / SCOPE</th><th>SOURCE & CONFIDENCE</th><th>STATUS</th></tr></thead><tbody>${metrics.map((m) => `<tr>
          <td><strong>${esc(m.name.replaceAll('_', ' '))}</strong>${m.section_heading ? `<br><small class="muted">${esc(m.section_heading)}</small>` : ''}</td>
          <td><strong>${esc(m.original_value ?? m.value)}</strong></td>
          <td>${esc([m.currency, m.unit].filter(Boolean).join(' · ') || '—')}</td>
          <td>${esc(m.period)}<br><small class="muted">${esc(m.reporting_scope)}</small></td>
          <td>${esc(m.source)}${m.page ? ` · p.${esc(m.page)}` : m.sheet ? ` · ${esc(m.sheet)}` : ''}<br>${confBar(Math.round((m.extraction_confidence || 0.85) * 100))}</td>
          <td><span class="mp-badge ${esc(m.validation_status || 'validated')}">${esc((m.validation_status || 'validated').replaceAll('_', ' '))}</span></td>
        </tr>`).join('')}</tbody></table></div></div>`
      : '';

    return head('Financial Analysis', `Comprehensive ratio, growth, and evidence-linked analysis for ${esc(exec.filename || 'latest upload')}.`, reportButtons('complete') + ' ' + reportButtons('extraction', ['pdf', 'csv', 'json'])) +
      selector +
      renderSynthesisBanner(exec) +
      renderDisagreements(exec.evidence_verification) +
      renderInteractiveMetricBars(metrics) +
      `<div class="panel"><div class="panelhead"><h2>Comprehensive Ratio Analysis (${ratios.length})</h2><span class="muted">Context-aware interpretations · zero blind thresholds</span></div>${ratioCards}${missingBox}</div>` +
      growthTable +
      (explained.length ? `<div class="panel"><h2>Expandable 8-Part Ratio Explanations</h2>${explained.slice(0, 12).map((e) => render8PartCard(e)).join('')}</div>` : '') +
      metricRows;
  }
  window.mpRenderUpgradedFinancialAnalysis = renderUpgradedFinancialAnalysis;

  // Upgrade Risk Intelligence with 10 categories, severity filter & 8-part cards
  let riskFilter = 'all';
  function renderUpgradedRiskIntelligence() {
    const exec = currentExecution;
    if (!exec) {
      return head('Risk Intelligence', '10-category evidence-linked risk screening with 8-part explanations.') +
        '<div class="panel"><p>Upload a source document in Research Workspace to generate risk findings.</p></div>';
    }
    const allFindings = exec.risk_analysis?.findings_8part || exec.red_flags?.findings_8part || [];
    const levels = ['high', 'medium', 'low', 'informational'];
    const counts = Object.fromEntries(levels.map((l) => [l, allFindings.filter((f) => String(f.severity).toLowerCase() === l).length]));
    const visible = riskFilter === 'all' ? allFindings : allFindings.filter((f) => String(f.severity).toLowerCase() === riskFilter);
    const maxCount = Math.max(1, ...Object.values(counts));
    const colors = { high: '#df6b73', medium: '#d98b20', low: '#4268e8', informational: '#8091a8' };

    return head('Risk Intelligence', `Liquidity, solvency, profitability, cash quality, debt, margins, concentration, and conflicting disclosures for ${esc(exec.filename || '')}.`, reportButtons('red_flag', ['pdf', 'json'])) +
      renderDisagreements(exec.evidence_verification) +
      `<div class="panel"><div class="panelhead"><h2>Risk Severity Distribution</h2><span class="mp-badge ${counts.high ? 'high' : 'validated'}">${allFindings.length} finding(s)</span></div>
        <div class="grid">${levels.map((l) => `<div class="card" style="padding:14px"><div class="label" style="text-transform:capitalize">${esc(l)} · ${counts[l]}</div><div style="height:10px;background:#edf1f6;border-radius:6px;margin-top:10px"><div style="height:10px;width:${Math.round((counts[l] / maxCount) * 100)}%;background:${colors[l]};border-radius:6px"></div></div></div>`).join('')}</div>
      </div>` +
      `<div class="panel"><div class="panelhead"><h2>8-Part Explained Risk Findings</h2></div>
        <div class="mp-filter-row">
          ${['all', 'high', 'medium', 'low', 'informational'].map((lvl) => `<button type="button" class="mp-filter-btn ${riskFilter === lvl ? 'active' : ''}" data-risk-filter="${lvl}">${lvl === 'all' ? `All (${allFindings.length})` : `${lvl.charAt(0).toUpperCase() + lvl.slice(1)} (${counts[lvl] || 0})`}</button>`).join('')}
        </div>
        ${visible.length ? visible.map((f, idx) => render8PartCard(f, idx === 0)).join('') : '<div class="empty">No findings match this severity filter.</div>'}
      </div>`;
  }

  // Dedicated AI Agents & Monitoring Page (9-agent trace, RAG stats, semantic search tester)
  let ragStatsCache = null;
  let ragStatsError = '';
  let searchResults = null;
  let searchError = '';
  let searchBusy = false;
  let searchDocScope = 'selected';

  function renderEvaluationBreakdown(evaluation) {
    if (!evaluation || !evaluation.category_scores) return '';
    const scoreRows = [['Overall technical score', evaluation.overall_score], ...Object.entries(evaluation.category_scores)];
    const counts = evaluation.counts || {};
    const countRows = [
      ['Expected metric categories', counts.expected_metric_categories],
      ['Accepted metrics', counts.accepted_metrics],
      ['Rejected metrics', counts.rejected_metrics],
      ['Review required', counts.review_required_metrics],
      ['Failed extraction batches', counts.failed_extraction_batches],
      ['Risk findings supported', `${counts.supported_risk_findings ?? 0}/${counts.risk_findings ?? 0}`],
    ];
    const scoreCards = scoreRows.map(([label, score]) =>
      `<div class="card metric"><div class="label">${esc(label.replaceAll('_', ' '))}</div><div class="value">${esc(score ?? 0)}<small>/100</small></div></div>`
    ).join('');
    const countCards = countRows.map(([label, value]) =>
      `<div class="activity"><span>${esc(label)}</span><strong>${esc(value ?? 0)}</strong></div>`
    ).join('');
    const listBlock = (title, items) => (items && items.length)
      ? `<div style="margin-top:10px"><h4 style="margin:6px 0">${esc(title)}</h4><ul style="margin:0;padding-left:18px;font-size:12px">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>`
      : '';
    const deductions = (evaluation.deductions || []).map((item) => `${item.category}: -${item.points} points. ${item.reason}`);
    return `<div class="panel">
      <div class="panelhead"><h2>Deterministic Evaluation Breakdown</h2><span class="mp-badge validated">${esc(evaluation.verdict || 'Unavailable')}</span></div>
      <p class="muted" style="margin-top:0">${esc(evaluation.formula || '')}</p>
      <div class="grid">${scoreCards}</div>
      <div style="margin-top:12px">${countCards}</div>
      ${listBlock('Failed checks', evaluation.failed_checks)}
      ${listBlock('Warnings', evaluation.warnings)}
      ${listBlock('Reasons for deductions', deductions)}
      <p class="muted" style="margin-top:10px">${esc(evaluation.disclaimer || 'Technical evaluation only; not investment advice or an audit opinion.')}</p>
    </div>`;
  }

  function renderAgentsMonitoringPage() {
    const exec = currentExecution;
    const trace = exec?.agent_trace || [];
    const rag = exec?.rag_metadata || ragStatsCache || {};
    const evalScore = exec?.evaluation?.overall_score;
    const totalChunks = ragStatsCache?.total_chunks ?? exec?.indexed_chunks ?? 0;
    const embeddedChunks = ragStatsCache?.embedded_chunks ?? exec?.embedded_chunks ?? 0;
    const apiKeyConfigured = ragStatsCache ? Boolean(ragStatsCache.embeddings_configured) : null;
    const lastEmbedStatus = searchResults?.embedding_status || rag?.embedding_status || rag?.vector_status || (apiKeyConfigured === false ? 'embeddings_unavailable' : 'not_checked');
    const lastEmbedError = searchResults?.embedding_error || rag?.embedding_error || '';
    const pgStored = ragStatsCache?.persistence || rag?.persistence || 'loading…';
    const semanticActive = searchResults ? Boolean(searchResults.semantic_search_active) : false;
    const hybridActive = Boolean(searchResults && searchResults.retrieval_mode === 'hybrid_vector_bm25_rrf');

    const statusBadge = (label, value, tone) =>
      `<div class="card" style="padding:10px 12px"><div class="label" style="font-size:10px">${esc(label)}</div><div style="margin-top:4px"><span class="mp-badge ${esc(tone)}">${esc(value)}</span></div></div>`;

    const ragStatusGrid = `<div class="grid" style="margin-bottom:14px">
      ${statusBadge('API Key Configured', apiKeyConfigured === null ? 'Loading…' : apiKeyConfigured ? 'Yes' : 'No', apiKeyConfigured ? 'validated' : 'bm25_lexical_only')}
      ${statusBadge('Embedding Request Status', String(lastEmbedStatus).replaceAll('_', ' '), lastEmbedStatus === 'ok' || lastEmbedStatus === 'embedded' ? 'validated' : lastEmbedStatus === 'partially_embedded' ? 'medium' : 'bm25_lexical_only')}
      ${statusBadge('Embeddings Generated', `${embeddedChunks} / ${totalChunks} chunks`, embeddedChunks > 0 && embeddedChunks === totalChunks ? 'validated' : embeddedChunks > 0 ? 'medium' : 'bm25_lexical_only')}
      ${statusBadge('PostgreSQL / pgvector Stored', pgStored, pgStored === 'postgresql_pgvector' ? 'validated' : 'bm25_lexical_only')}
      ${statusBadge('Semantic Retrieval Active', searchResults ? (semanticActive ? 'Active' : 'Inactive') : 'Run search', semanticActive ? 'validated' : 'bm25_lexical_only')}
      ${statusBadge('Hybrid Retrieval Active', searchResults ? (hybridActive ? 'Active' : 'Inactive') : 'Run search', hybridActive ? 'validated' : 'bm25_lexical_only')}
    </div>${lastEmbedError ? `<div class="notice" style="margin-bottom:12px">${esc(lastEmbedError)}</div>` : ''}${ragStatsError ? `<div class="notice" style="margin-bottom:12px">Could not load RAG statistics: ${esc(ragStatsError)}</div>` : ''}`;

    const traceCards = trace.length
      ? `<div class="mp-agent-grid">${trace.map((t) => `<article class="mp-agent-tile">
          <header><strong>${esc(t.agent.replaceAll('_', ' '))}</strong><span class="mp-badge ${esc(t.status)}">${esc(t.status)}</span></header>
          <div style="font-size:10px;color:#6c7b90">${esc(t.duration_ms)} ms</div>
          <p>${esc(t.detail || 'Completed')}</p>
        </article>`).join('')}</div>`
      : '<p class="muted">Upload or select a document to inspect the 9-agent sequential execution trace.</p>';

    const searchHtml = searchResults
      ? `<div style="margin-top:12px"><div class="muted" style="margin-bottom:8px">Mode: <span class="mp-badge ${esc(searchResults.vector_used ? 'validated' : 'bm25_lexical_only')}">${esc(searchResults.retrieval_mode)}</span> · vector_used: <strong>${esc(Boolean(searchResults.vector_used))}</strong> · semantic_search_active: <strong>${esc(Boolean(searchResults.semantic_search_active))}</strong> · embedding_status: <strong>${esc(searchResults.embedding_status || 'unknown')}</strong> · ${esc((searchResults.results || []).length)} result(s) from ${esc(searchResults.total_candidates ?? 0)} candidate(s)</div>
        ${searchResults.embedding_error ? `<div class="notice" style="margin-bottom:8px">${esc(searchResults.embedding_error)}</div>` : ''}
        ${(searchResults.results || []).map((c) => `<article class="mp-citation-card">
          <header><strong>${esc(c.source)} · ${esc(c.section)}</strong><span>Score: ${esc(c.score)}${c.cosine_similarity !== null ? ` · cos ${esc(c.cosine_similarity)}` : ''} · bm25 ${esc(c.bm25_score)}</span></header>
          <div>${esc(String(c.text || '').slice(0, 380))}${String(c.text || '').length > 380 ? '…' : ''}</div>
          <div class="muted" style="margin-top:4px">Scope: ${esc(c.reporting_scope)} · Type: ${esc(c.section_type)}${(c.periods || []).length ? ` · Periods: ${esc(c.periods.join(', '))}` : ''}</div>
        </article>`).join('') || '<p class="muted">No matching passages found.</p>'}</div>`
      : '';

    return head('AI Agents & Monitoring', 'Sequential 9-agent execution trace, deterministic evaluation, and truthful vector store diagnostics.', reportButtons('orchestrator', ['pdf', 'json'])) +
      `<div class="grid">
        <div class="card metric"><div class="label">Pipeline status</div><div class="value" style="font-size:20px">${esc(exec?.orchestration_status || 'Idle')}</div><div class="note">${esc(exec?.filename || 'No document loaded')}</div></div>
        <div class="card metric"><div class="label">Evaluation score</div><div class="value">${evalScore !== undefined ? `${esc(evalScore)}<small>/100</small>` : '—'}</div><div class="note">${esc(exec?.evaluation?.verdict || 'Awaiting document')}</div></div>
        <div class="card metric"><div class="label">Vector store chunks</div><div class="value">${esc(totalChunks)}</div><div class="note">${esc(embeddedChunks)} embedded · ${esc(pgStored)}</div></div>
        <div class="card metric"><div class="label">Disagreements</div><div class="value">${esc((exec?.evidence_verification?.disagreements || []).length)}</div><div class="note">${esc(exec?.evidence_verification?.citation_coverage_percent ?? 0)}% citation coverage</div></div>
      </div>` +
      renderDisagreements(exec?.evidence_verification) +
      renderEvaluationBreakdown(exec?.evaluation) +
      `<div class="panel"><div class="panelhead"><h2>9-Agent Execution Trace</h2><span class="muted">Document → Extraction → Validation → Financial Analysis → Risk → Research → Verification → Evaluation → Synthesis</span></div>${traceCards}</div>` +
      `<div class="panel"><div class="panelhead"><h2>Semantic / Hybrid Evidence Search</h2></div>
        ${ragStatusGrid}
        <form id="mpSearchForm" class="mp-search-box">
          <input id="mpSearchQuery" placeholder="Search revenue, EBITDA, debt covenants, auditor opinion…" required>
          <input id="mpSearchPeriod" placeholder="Period (optional)">
          <select id="mpSearchDocScope"><option value="selected" ${searchDocScope === 'selected' ? 'selected' : ''}>Selected document</option><option value="all" ${searchDocScope === 'all' ? 'selected' : ''}>All my documents</option></select>
          <select id="mpSearchScope"><option value="">Any scope</option><option value="consolidated">Consolidated</option><option value="standalone">Standalone</option></select>
          <select id="mpSearchMode"><option value="hybrid">Hybrid (RRF)</option><option value="vector">Dense Vector</option><option value="bm25">BM25 Lexical</option></select>
          <button class="btn primary" type="submit" ${searchBusy ? 'disabled' : ''}>${searchBusy ? 'Searching…' : 'Search'}</button>
        </form>
        ${searchError ? `<div class="notice">${esc(searchError)}</div>` : ''}
        ${searchHtml}
      </div>`;
  }

  async function refreshRagStats() {
    ragStatsError = '';
    try {
      const res = await fetch('/api/rag/stats');
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || body.message || `HTTP ${res.status}`);
      }
      ragStatsCache = await res.json();
    } catch (err) {
      ragStatsError = err.message || 'Unavailable';
    }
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

    const docScopeSelect = document.getElementById('mpSearchDocScope');
    if (docScopeSelect) {
      docScopeSelect.onchange = () => { searchDocScope = docScopeSelect.value; };
    }

    const searchForm = document.getElementById('mpSearchForm');
    if (searchForm) {
      searchForm.onsubmit = async (e) => {
        e.preventDefault();
        const query = document.getElementById('mpSearchQuery')?.value.trim();
        const period = document.getElementById('mpSearchPeriod')?.value.trim();
        const scope = document.getElementById('mpSearchScope')?.value;
        const mode = document.getElementById('mpSearchMode')?.value || 'hybrid';
        searchDocScope = document.getElementById('mpSearchDocScope')?.value || searchDocScope;
        if (!query) return;
        const filters = {};
        if (searchDocScope === 'selected' && currentExecution?.execution_id) {
          filters.document_id = currentExecution.execution_id;
        }
        if (period) filters.period = period;
        if (scope) filters.reporting_scope = scope;
        searchBusy = true; searchError = '';
        try {
          const res = await fetch('/api/research/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query, filters, top_k: 6, mode }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.detail || 'Search failed');
          searchResults = data;
        } catch (err) {
          searchError = err.message;
        } finally {
          searchBusy = false;
          if (page === 'AI Agents') {
            view.innerHTML = renderAgentsMonitoringPage();
            bindIntelligenceEvents();
            bindReportButtons();
          }
        }
      };
    }
  }
  window.mpBindIntelligenceEvents = bindIntelligenceEvents;

  window.financialHealth = function () {
    const exec = currentExecution;
    if (!exec) {
      return head('Financial Health', 'Multi-ratio financial health scorecard with source-linked interpretations.') +
        '<div class="panel"><p>Upload a PDF, XLSX, or CSV in Research Workspace to compute health indicators.</p></div>';
    }
    const ratios = exec.financial_analysis?.ratios || [];
    const groups = [
      ['Profitability & Margins', ['gross_margin', 'operating_margin', 'ebitda_margin', 'net_profit_margin']],
      ['Returns & Efficiency', ['return_on_equity', 'return_on_assets', 'return_on_capital_employed', 'asset_turnover']],
      ['Liquidity & Working Capital', ['current_ratio', 'working_capital', 'cash_conversion_ratio']],
      ['Solvency & Leverage', ['debt_to_equity_ratio', 'interest_coverage_ratio', 'operating_expense_ratio']],
    ];
    const sectionsHtml = groups.map(([title, names]) => {
      const matched = ratios.filter((r) => names.includes(r.name));
      if (!matched.length) return '';
      return `<div class="panel"><h2>${esc(title)}</h2><div class="mp-ratio-grid">${matched.map((r) => `<article class="mp-ratio-card">
        <div style="display:flex;justify-content:space-between"><strong>${esc(r.label)}</strong><span class="mp-badge calc">${esc(r.period)}</span></div>
        <div class="mp-rval">${esc(r.value)}<small style="font-size:13px;color:var(--muted)"> ${esc(r.unit)}</small></div>
        <div class="mp-rformula">${esc(r.formula)}</div>
        <p class="muted" style="margin:6px 0">${esc(r.interpretation)}</p>
        <div style="display:flex;justify-content:space-between;align-items:center"><span class="mp-badge validated">${esc(r.reporting_scope)}</span>${confBar(r.confidence)}</div>
      </article>`).join('')}</div></div>`;
    }).join('');
    return head('Financial Health', `Evidence-linked profitability, return, liquidity, solvency, and cash-quality scorecard for ${esc(exec.filename || '')}.`) +
      renderSynthesisBanner(exec) +
      (sectionsHtml || '<div class="panel"><p class="muted">No ratio inputs available yet. Check Financial Analysis for extracted figures.</p></div>');
  };

  window.riskIntelligence = renderUpgradedRiskIntelligence;

  // Hook navigation to render upgraded pages seamlessly
  window.navigate = function (name) {
    ensureAgentsNavButton();
    if (name === 'AI Agents') {
      page = name;
      document.getElementById('crumb').textContent = 'AI Agents & Monitoring';
      document.querySelectorAll('.nav button').forEach((b) => b.classList.toggle('active', b.dataset.page === name));
      view.innerHTML = renderAgentsMonitoringPage();
      bindIntelligenceEvents();
      bindReportButtons();
      window.scrollTo(0, 0);
      refreshRagStats().then(() => {
        if (page === 'AI Agents') {
          view.innerHTML = renderAgentsMonitoringPage();
          bindIntelligenceEvents();
          bindReportButtons();
        }
      });
      return;
    }
    originalNavigate(name);
    if (name === 'Financial Analysis') {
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
