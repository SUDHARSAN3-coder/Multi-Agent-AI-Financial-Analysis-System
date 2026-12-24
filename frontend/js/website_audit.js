/* Functional workspace integration for the active MarketPulse page. */
(function () {
  const API = '/api';
  const originalNavigate = window.navigate;
  const originalPlaceholder = window.placeholder;
  const originalLoadLatestExecution = window.loadLatestExecution;
  let sessionSyncPromise = null;
  let uploadBusy = false;
  let sessionBusy = false;
  let history = [];
  let historyError = '';
  let pageLoadSeq = 0;

  window.mpGetHistory = () => history;
  window.mpRefreshHistory = refreshHistory;

  function mpConfirmDialog(message, confirmLabel = 'Confirm') {
    return new Promise((resolve) => {
      const existing = document.getElementById('mpConfirmModal');
      if (existing) existing.remove();
      const backdrop = document.createElement('div');
      backdrop.id = 'mpConfirmModal';
      backdrop.style.cssText = 'position:fixed;inset:0;z-index:10050;background:rgba(15,23,42,.48);display:flex;align-items:center;justify-content:center;padding:16px';
      const box = document.createElement('div');
      box.setAttribute('role', 'alertdialog');
      box.setAttribute('aria-modal', 'true');
      box.style.cssText = 'width:min(440px,100%);background:#fff;border:1px solid #dfe5ee;border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,.22);padding:20px;font:14px system-ui;color:#182536';
      const text = document.createElement('p');
      text.style.cssText = 'margin:0 0 18px;line-height:1.5';
      text.textContent = String(message || 'Are you sure?');
      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;justify-content:flex-end;gap:10px';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn';
      cancelBtn.textContent = 'Cancel';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'btn primary';
      okBtn.textContent = confirmLabel;
      const done = (val) => {
        document.removeEventListener('keydown', onKey);
        backdrop.remove();
        resolve(val);
      };
      const onKey = (ev) => {
        if (ev.key === 'Escape') done(false);
      };
      cancelBtn.addEventListener('click', () => done(false));
      okBtn.addEventListener('click', () => done(true));
      backdrop.addEventListener('click', (ev) => { if (ev.target === backdrop) done(false); });
      document.addEventListener('keydown', onKey);
      actions.append(cancelBtn, okBtn);
      box.append(text, actions);
      backdrop.append(box);
      document.body.append(backdrop);
      cancelBtn.focus();
    });
  }

  async function apiJson(path, options) {
    const response = await fetch(`${API}${path}`, options);
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.detail || body.message || `Request failed (HTTP ${response.status})`);
    return body;
  }

  function localDocumentsFor(sessionId) {
    return sessions.find(item => String(item.id) === String(sessionId))?.documents || [];
  }

  async function syncSessions() {
    if (sessionSyncPromise) return sessionSyncPromise;
    sessionSyncPromise = (async () => {
      try {
        const remoteRows = await apiJson('/sessions');
        const remote = [];
        for (const row of remoteRows) {
          let metadata = [];
          let metadataLoaded = false;
          try {
            metadata = await apiJson(`/sessions/${encodeURIComponent(row.id)}/documents`);
            metadataLoaded = true;
          } catch {
            metadata = [];
          }
          const existingSession = sessions.find(item => String(item.id) === String(row.id)) || {};
          const local = Array.isArray(existingSession.documents) ? existingSession.documents : [];
          const localById = new Map(local.flatMap(doc => [
            [String(doc.apiDocumentId || ''), doc],
            [String(doc.id || ''), doc],
          ]));
          const docs = metadataLoaded ? metadata.map(doc => {
            const backendName = doc.fileName || doc.file_name || '';
            const backendSize = doc.fileSize ?? doc.file_size;
            const backendCreated = doc.createdAt || doc.created_at;
            const old = localById.get(String(doc.id)) || local.find(item => (item.fileName || item.name) === backendName) || {};
            return {
              ...old,
              id: String(doc.id),
              apiDocumentId: String(doc.id),
              executionId: doc.execution_id || doc.executionId || old.executionId || null,
              name: doc.title || backendName || old.name || 'Uploaded document',
              fileName: backendName || old.fileName || doc.title || 'Uploaded document',
              size: old.size || (backendSize ? formatStoredFileSize(backendSize) : '—'),
              addedAt: old.addedAt || backendCreated || Date.now(),
              status: doc.status || old.status,
            };
          }) : [...local.filter(item => item.apiDocumentId)];
          remote.push({
            id: String(row.id),
            name: row.name,
            createdAt: row.createdAt || row.created_at || existingSession.createdAt || Date.now(),
            documents: docs,
            analysis: existingSession.analysis || null,
            analysisStatus: existingSession.analysisStatus || null,
            remote: true,
          });
        }
        // Strictly reflect authenticated server-owned sessions; never merge unowned local cache sessions.
        sessions = [...remote];
        if (activeId && !sessions.some(item => String(item.id) === String(activeId))) activeId = null;
        if (!activeId && sessions.length) activeId = sessions[0].id;
        persist();
        return true;
      } catch (error) {
        console.warn('MarketPulse session sync unavailable:', error.message);
        return false;
      } finally {
        sessionSyncPromise = null;
      }
    })();
    return sessionSyncPromise;
  }

  async function ensureRemoteSession(session) {
    if (!session) throw new Error('Select or create a research session first.');
    if (session.remote) return session;
    const created = await apiJson('/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: session.name }),
    });
    const migrated = {
      ...session,
      id: String(created.id),
      createdAt: created.createdAt || created.created_at || session.createdAt,
      remote: true,
    };
    sessions = sessions.map(item => item === session ? migrated : item);
    activeId = migrated.id;
    persist();
    return migrated;
  }

  let includeEvaluation = true;
  let reportPreviewTab = 'structured'; // 'structured' | 'pdf'
  let structuredPreview = null;
  let structuredPreviewExecId = null;
  let structuredPreviewIncEval = null;
  let structuredPreviewLoading = false;
  let structuredPreviewError = '';
  let pdfPreviewError = '';
  let pdfPreviewLoading = false;
  let wsSearchResults = null;
  let wsSearchError = '';
  let wsSearchBusy = false;

  window.mpShouldIncludeEvaluation = () => includeEvaluation;
  window.mpInvalidateReportPreview = () => {
    structuredPreview = null;
    structuredPreviewExecId = null;
    structuredPreviewError = '';
    activePreviewExecId = null;
    if (activePreviewUrl) { URL.revokeObjectURL(activePreviewUrl); activePreviewUrl = null; }
  };
  window.mpRefreshReportsView = () => {
    if (page === 'Reports') {
      displayCurrentPage();
    }
  };

  function displayCurrentPage() {
    if (page === 'Research Workspace') {
      view.innerHTML = research() + renderWorkspaceSearchPanel();
      bindWorkspaceSearch();
    } else if (page === 'Financial Analysis') {
      view.innerHTML = typeof window.mpRenderUpgradedFinancialAnalysis === 'function'
        ? window.mpRenderUpgradedFinancialAnalysis()
        : renderFinancialAnalysisPage();
    } else if (page === 'Reports') {
      view.innerHTML = renderReportsPage();
      bindReportsControls();
    }
    if (page === 'Financial Analysis' || page === 'Reports') bindReportButtons();
    if ((page === 'Financial Analysis' || page === 'Reports' || page === 'Overview' || page === 'Risk Intelligence') && typeof window.mpBindIntelligenceEvents === 'function') {
      window.mpBindIntelligenceEvents();
    }
    if (page === 'Reports' && currentExecution?.execution_id) {
      if (reportPreviewTab === 'pdf') loadReportPreviewBlob(currentExecution.execution_id);
      else loadStructuredReportPreview(currentExecution.execution_id);
    }
    bindPage();
  }

  function renderWorkspaceSearchPanel() {
    const execId = currentExecution?.execution_id || '';
    const resultsHtml = wsSearchResults
      ? `<div style="margin-top:10px">
          <div class="muted" style="margin-bottom:6px">Mode: <span class="mp-badge ${esc(wsSearchResults.vector_used ? 'validated' : 'bm25_lexical_only')}">${esc(wsSearchResults.retrieval_mode)}</span> · ${esc((wsSearchResults.results || []).length)} result(s) from ${esc(wsSearchResults.total_candidates ?? 0)} candidate(s)</div>
          ${(wsSearchResults.results || []).map(c => `<article class="mp-citation-card"><header><strong>${esc(c.source)} · ${esc(c.section)}</strong><span>Score ${esc(c.score)}${c.cosine_similarity !== null ? ` · cos ${esc(c.cosine_similarity)}` : ''} · bm25 ${esc(c.bm25_score)}</span></header><div>${esc(String(c.text || '').slice(0, 340))}${String(c.text || '').length > 340 ? '…' : ''}</div><div class="muted" style="margin-top:4px">Scope: ${esc(c.reporting_scope)}${(c.periods || []).length ? ` · Periods: ${esc(c.periods.join(', '))}` : ''}</div></article>`).join('') || '<p class="muted">No matching passages found.</p>'}
        </div>`
      : '';
    return `<details class="panel" style="margin-top:16px" ${wsSearchResults || wsSearchError ? 'open' : ''}>
      <summary style="cursor:pointer;font-weight:700;font-size:14px;color:var(--ink)">Evidence Search across Uploaded Documents</summary>
      <p class="muted" style="margin:6px 0 10px">Search passages using hybrid (vector + BM25) or lexical keyword retrieval${execId ? ` (currently targeting ${esc(currentExecution.filename || 'selected document')} or all documents)` : ''}.</p>
      <form id="mpWsSearchForm" class="mp-search-box">
        <input id="mpWsSearchQuery" placeholder="Search revenue, debt covenants, auditor opinion…" required>
        <input id="mpWsSearchPeriod" placeholder="Period (optional)">
        <select id="mpWsSearchScope"><option value="">Any scope</option><option value="consolidated">Consolidated</option><option value="standalone">Standalone</option></select>
        <select id="mpWsSearchMode"><option value="hybrid">Hybrid (RRF)</option><option value="bm25">BM25 Lexical</option><option value="vector">Dense Vector</option></select>
        <button class="btn primary" type="submit" ${wsSearchBusy ? 'disabled' : ''}>${wsSearchBusy ? 'Searching…' : 'Search'}</button>
      </form>
      ${wsSearchError ? `<div class="notice">${esc(wsSearchError)}</div>` : ''}
      ${resultsHtml}
    </details>`;
  }

  function bindWorkspaceSearch() {
    const form = document.getElementById('mpWsSearchForm');
    if (!form) return;
    form.onsubmit = async (e) => {
      e.preventDefault();
      const query = document.getElementById('mpWsSearchQuery')?.value.trim();
      const period = document.getElementById('mpWsSearchPeriod')?.value.trim();
      const scope = document.getElementById('mpWsSearchScope')?.value;
      const mode = document.getElementById('mpWsSearchMode')?.value || 'hybrid';
      if (!query) return;
      const filters = {};
      if (period) filters.period = period;
      if (scope) filters.reporting_scope = scope;
      wsSearchBusy = true; wsSearchError = '';
      try {
        wsSearchResults = await apiJson('/research/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, filters, top_k: 6, mode }),
        });
      } catch (err) {
        wsSearchError = err.message || 'Search failed.';
      } finally {
        wsSearchBusy = false;
        if (page === 'Research Workspace') displayCurrentPage();
      }
    };
  }

  function sourceOf(item, fallback) {
    return `${esc(item.source || item.sources?.[0]?.source || fallback || 'Source unavailable')}` +
      `${item.page || item.sources?.[0]?.page ? ` · page ${esc(item.page || item.sources[0].page)}` : ''}` +
      `${item.sheet || item.sources?.[0]?.sheet ? ` · ${esc(item.sheet || item.sources[0].sheet)}` : ''}`;
  }

  function renderFinancialAnalysisPage() {
    const result = currentExecution;
    const extraction = result?.validated_extraction || result?.extraction;
    const options = history.map(item => `<option value="${esc(item.execution_id)}" ${item.execution_id === result?.execution_id ? 'selected' : ''}>${esc(item.filename)} · ${esc(item.upload_timestamp || item.status || 'saved result')}</option>`).join('');
    const selector = history.length ? `<div class="panel" style="margin-bottom:16px"><label for="analysisExecution">Analyzed document</label><select id="analysisExecution" style="margin-left:10px;padding:8px;max-width:100%;min-width:260px;border:1px solid var(--line);border-radius:8px">${options}</select></div>` : '';
    if (!result) return `<div class="pagehead"><div><h1>Financial Analysis</h1><div class="subtitle">Source-backed financial metrics from saved document processing.</div></div></div>${selector}<div class="panel"><p>${esc(historyError || 'No saved document analysis is available. Upload a report in Research Workspace.')}</p></div>`;
    const metrics = extraction?.metrics || [];
    const calculations = extraction?.calculations || [];
    return `<div class="pagehead"><div><h1>Financial Analysis</h1><div class="subtitle">Verified financial figures from ${esc(result.filename || 'the selected report')}.</div></div><div class="headbuttons">${reportButtons('extraction',['pdf','csv','json'])}</div></div>
      ${selector}
      <div class="panel"><div class="panelhead"><h2>Verified Statement Figures</h2></div>
      ${metrics.length ? `<div class="tablewrap"><table><thead><tr><th>Metric</th><th>Value</th><th>Period</th><th>Scope</th><th>Currency / unit</th><th>Source</th></tr></thead><tbody>${metrics.map(item => `<tr><td>${esc(item.name || 'Unnamed metric')}</td><td>${esc(item.value ?? '—')}</td><td>${esc(item.period || 'Unknown')}</td><td>${esc(item.reporting_scope || 'Unknown')}</td><td>${esc([item.currency,item.unit].filter(Boolean).join(' · ') || 'Unknown')}</td><td>${sourceOf(item,result.filename)}<br><small>${esc(item.evidence || item.evidence_snippet || '')}</small></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Verified data unavailable.</p>'}
      ${calculations.length ? `<h2>Calculated Ratios &amp; Changes</h2><div class="tablewrap"><table><thead><tr><th>Calculation</th><th>Value</th><th>Period</th><th>Scope</th><th>Formula</th><th>Source</th></tr></thead><tbody>${calculations.map(item => `<tr><td>${esc(item.name || item.formula || 'Calculation')}</td><td>${esc(item.value ?? '—')} ${esc(item.unit || '')}</td><td>${esc(item.period || 'Unknown')}</td><td>${esc(item.reporting_scope || 'Unknown')}</td><td>${esc(item.formula || '—')}</td><td>${sourceOf(item,result.filename)}</td></tr>`).join('')}</tbody></table></div>` : ''}</div>`;
  }

  let activePreviewUrl = null;
  let activePreviewExecId = null;

  async function loadStructuredReportPreview(executionId, force = false) {
    if (!executionId) return;
    if (!force && structuredPreview && structuredPreviewExecId === executionId && structuredPreviewIncEval === includeEvaluation) {
      return;
    }
    structuredPreviewLoading = true;
    structuredPreviewError = '';
    const container = document.getElementById('mpReportPreviewContainer');
    if (container) container.innerHTML = '<div class="notice">Generating report preview from saved analysis…</div>';
    try {
      const data = await apiJson(`/documents/${encodeURIComponent(executionId)}/reports/preview?agent=complete&include_evaluation=${includeEvaluation ? 'true' : 'false'}`);
      structuredPreview = data;
      structuredPreviewExecId = executionId;
      structuredPreviewIncEval = includeEvaluation;
    } catch (error) {
      structuredPreview = null;
      structuredPreviewError = error.message || 'Could not generate report preview.';
    } finally {
      structuredPreviewLoading = false;
      const live = document.getElementById('mpReportPreviewContainer');
      if (live && page === 'Reports' && reportPreviewTab === 'structured') {
        live.innerHTML = renderStructuredPreviewHtml();
        if (typeof window.mpBindIntelligenceEvents === 'function') window.mpBindIntelligenceEvents();
      }
    }
  }

  function renderStructuredPreviewHtml() {
    if (structuredPreviewLoading) {
      return '<div class="notice">Generating structured report preview…</div>';
    }
    if (structuredPreviewError) {
      return `<div class="notice" role="alert"><strong>Preview failed:</strong> ${esc(structuredPreviewError)} <button type="button" class="btn" id="mpRetryPreview" style="margin-left:8px">Retry preview</button></div>`;
    }
    const p = structuredPreview;
    if (!p) {
      return '<div class="empty">Preview is ready to generate. Select a saved document above.</div>';
    }
    const syn = p.executive_summary || {};
    const perfRows = p.financial_performance || [];
    const posRows = p.financial_position || [];
    const ratioRows = p.ratios || [];
    const yoy = p.yoy_comparison || {};
    const risks = p.risk_analysis?.findings_8part || [];
    const rawRisks = p.risk_analysis?.raw_findings || [];
    const observations = p.key_observations || [];
    const sources = p.source_references || [];
    const missing = p.missing_or_conflicting || [];
    const evalBlock = p.include_evaluation && p.evaluation && typeof window.mpRenderEvaluationBreakdown === 'function'
      ? window.mpRenderEvaluationBreakdown(p.evaluation.data, p.evaluation.retrieval_evaluation, { showRunButton: false })
      : '';

    const metricTable = (rows) => rows.length
      ? `<div class="tablewrap"><table><thead><tr><th>Metric</th><th>Value</th><th>Period</th><th>Scope</th><th>Source</th></tr></thead><tbody>${rows.slice(0, 25).map(m => `<tr><td>${esc(String(m.name || '').replaceAll('_', ' '))}</td><td><strong>${esc(m.original_value ?? m.value)}</strong> ${esc(m.currency || '')} ${esc(m.unit || '')}</td><td>${esc(m.period || '—')}</td><td>${esc(m.reporting_scope || '—')}</td><td>${sourceOf(m, p.filename)}</td></tr>`).join('')}</tbody></table></div>`
      : '<p class="muted">Verified data unavailable.</p>';

    return `<article class="mp-report-sheet">
      <header class="mp-rs-head">
        <div>
          <h1 style="margin:0 0 6px;font-size:21px;color:#142238">${esc(p.title || 'MarketPulse Financial Report')}</h1>
          <div class="mp-rs-meta">
            <strong>Company:</strong> ${esc(p.company_name || p.filename)} &nbsp;·&nbsp;
            <strong>Document:</strong> ${esc(p.filename)}<br>
            <strong>Reporting periods:</strong> ${esc((p.reporting_periods || []).join(', ') || 'Unspecified')} &nbsp;·&nbsp;
            <strong>Scope(s):</strong> ${esc((p.reporting_scopes || []).join(', ') || 'Unspecified')}<br>
            <strong>Generated:</strong> ${esc(new Date(p.generated_at).toLocaleString())}
          </div>
        </div>
        <span class="mp-badge validated">Verified Report</span>
      </header>

      <h2>1. Executive Summary</h2>
      <p style="font-size:13px;line-height:1.6;margin:0 0 8px">${esc(syn.headline || 'Verified data unavailable.')}</p>
      ${(syn.key_highlights || []).length ? `<ul style="font-size:12.5px;margin:4px 0 8px;padding-left:20px">${syn.key_highlights.map(h => `<li>${esc(h)}</li>`).join('')}</ul>` : ''}
      ${syn.risk_summary ? `<p class="muted" style="margin:0">${esc(syn.risk_summary)}</p>` : ''}

      <h2>2. Financial Performance</h2>
      ${metricTable(perfRows)}

      <h2>3. Financial Position</h2>
      ${metricTable(posRows)}

      <h2>4. Ratio Analysis</h2>
      ${ratioRows.length
        ? `<div class="tablewrap"><table><thead><tr><th>Ratio</th><th>Value</th><th>Period / Scope</th><th>Formula</th><th>Interpretation</th></tr></thead><tbody>${ratioRows.map(r => `<tr><td><strong>${esc(r.label)}</strong></td><td>${esc(r.value)} ${esc(r.unit || '')}</td><td>${esc(r.period)} · ${esc(r.reporting_scope)}</td><td><small>${esc(r.formula)}</small></td><td>${esc(r.interpretation)}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">Verified data unavailable.</p>'}

      <h2>5. Year-over-Year Comparison</h2>
      ${(yoy.comparisons || []).length
        ? `<p style="font-size:12.5px;margin:0 0 8px">${esc(yoy.summary_text || '')}</p>
           ${(yoy.scope_warnings || []).length ? `<div class="notice" style="margin:6px 0">${yoy.scope_warnings.map(w => esc(w)).join('<br>')}</div>` : ''}
           <div class="tablewrap"><table><thead><tr><th>Metric</th><th>${esc(yoy.previous_period)}</th><th>${esc(yoy.current_period)}</th><th>Change</th><th>Change %</th></tr></thead><tbody>${yoy.comparisons.slice(0, 12).map(r => `<tr><td>${esc(String(r.metric || '').replaceAll('_', ' '))}</td><td>${esc(r.left?.value)} ${esc(r.currency || '')} ${esc(r.unit || '')}</td><td>${esc(r.right?.value)} ${esc(r.currency || '')} ${esc(r.unit || '')}</td><td>${esc(r.absolute_change)} ${esc(r.calculation_unit || '')}</td><td>${r.percentage_change === null ? 'Unavailable' : `${esc(r.percentage_change)}%`}</td></tr>`).join('')}</tbody></table></div>`
        : `<p class="muted">${esc(yoy.summary_text || 'Insufficient verified comparable reporting periods for Year-over-Year comparison.')}</p>`}

      <h2>6. Risk Findings (${esc(risks.length || rawRisks.length)})</h2>
      ${risks.length
        ? risks.slice(0, 12).map(f => `<div class="activity" style="display:block;padding:9px 0"><strong>${esc(f.title)}</strong> ${f.finding_classification_label ? `<span class="mp-badge ${esc(String(f.finding_classification || '').toLowerCase())}" style="margin-left:6px">${esc(f.finding_classification_label)}</span>` : ''} <span class="mp-badge ${esc(f.severity)}" style="margin-left:4px">${esc(f.severity)}</span><div style="font-size:12px;color:#3d4f66;margin-top:3px">${esc(f.framework?.what || '')}</div><div class="muted" style="font-size:11px;margin-top:2px">Action: ${esc(f.framework?.recommended_action || '')}</div></div>`).join('')
        : rawRisks.length
          ? rawRisks.slice(0, 12).map(f => `<div class="activity" style="display:block"><strong>${esc(f.title || f.code)}</strong> <span class="mp-badge medium">${esc(f.severity || 'unrated')}</span><div style="font-size:12px">${esc(f.explanation || f.reason || '')}</div></div>`).join('')
          : '<p class="muted">No high-severity risk findings identified.</p>'}

      <h2>7. Key Observations</h2>
      ${observations.length
        ? `<ul style="font-size:12.5px;padding-left:20px;color:#2c3d52">${observations.map(o => `<li>${esc(o)}</li>`).join('')}</ul>`
        : '<p class="muted">Verified data unavailable for additional observations.</p>'}

      <h2>8. Source References</h2>
      ${sources.length
        ? `<ul style="font-size:12px;padding-left:20px;color:#4a5a70">${sources.map(s => `<li><strong>${esc(s.source)}</strong> · ${esc(s.location)}${s.period ? ` · ${esc(s.period)}` : ''}${s.scope ? ` (${esc(s.scope)})` : ''}</li>`).join('')}</ul>`
        : `<p class="muted">Document: ${esc(p.filename)}</p>`}

      ${missing.length ? `<h2>Excluded / Missing Items (${missing.length})</h2><ul style="font-size:12px;padding-left:18px;color:#5a6b80">${missing.slice(0, 15).map(m => `<li><strong>${esc(m.label)}</strong> (${esc(m.period || 'n/a')}, ${esc(m.scope || 'unknown')}): ${esc(m.detail)}</li>`).join('')}</ul>` : ''}

      ${p.include_evaluation && evalBlock ? `<h2>Verification &amp; Quality Summary</h2>${evalBlock}` : ''}

      ${(syn.limitations || []).length ? `<h2>Limitations &amp; Caveats</h2><ul style="font-size:12px;padding-left:18px;color:#5a6b80">${syn.limitations.map(l => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}

      <p class="muted" style="font-size:11px;border-top:1px solid var(--line);padding-top:10px;margin-top:16px">${esc(p.disclaimer || '')}</p>
    </article>`;
  }

  async function loadReportPreviewBlob(executionId) {
    const container = document.getElementById('mpPdfPreviewStatus');
    const frame = document.getElementById('mpReportPreviewFrame');
    if (!executionId) return;
    if (activePreviewExecId === executionId && activePreviewUrl && structuredPreviewIncEval === includeEvaluation) {
      if (frame) frame.src = activePreviewUrl;
      if (container) container.innerHTML = '';
      return;
    }
    pdfPreviewLoading = true;
    pdfPreviewError = '';
    if (container) container.innerHTML = '<div class="notice">Rendering PDF preview…</div>';
    try {
      const response = await fetch(`${API}/documents/${encodeURIComponent(executionId)}/reports/complete?inline=true&include_evaluation=${includeEvaluation ? 'true' : 'false'}`);
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.detail || `PDF preview failed (HTTP ${response.status})`);
      }
      const blob = await response.blob();
      if (activePreviewUrl) URL.revokeObjectURL(activePreviewUrl);
      activePreviewUrl = URL.createObjectURL(blob);
      activePreviewExecId = executionId;
      structuredPreviewIncEval = includeEvaluation;
      const liveFrame = document.getElementById('mpReportPreviewFrame');
      if (liveFrame) liveFrame.src = activePreviewUrl;
      if (container) container.innerHTML = '<p class="muted" style="margin:6px 0">If your browser blocks embedded PDF rendering, switch to <strong>Structured Preview</strong> or click <strong>Download PDF</strong> above.</p>';
    } catch (error) {
      pdfPreviewError = error.message || 'Could not load PDF preview.';
      if (container) container.innerHTML = `<div class="notice" role="alert"><strong>PDF preview unavailable:</strong> ${esc(pdfPreviewError)} <button type="button" class="btn" id="mpRetryPdf" style="margin-left:8px">Retry</button></div>`;
    } finally {
      pdfPreviewLoading = false;
    }
  }

  function renderReportsPage() {
    const options = history.map(item => `<option value="${esc(item.execution_id)}" ${item.execution_id === currentExecution?.execution_id ? 'selected' : ''}>${esc(item.filename)} · ${esc(item.evaluation_score !== null && item.evaluation_score !== undefined ? `${item.evaluation_score}/100 · ` : '')}${esc(item.upload_timestamp ? new Date(item.upload_timestamp).toLocaleDateString() : item.status || 'saved')}</option>`).join('');
    const exec = currentExecution;
    const evalSection = exec && typeof window.mpRenderEvaluationBreakdown === 'function'
      ? window.mpRenderEvaluationBreakdown(exec.evaluation, exec.retrieval_evaluation, { showRunButton: true, execId: exec.execution_id })
      : '';
    const disagreeSection = exec && typeof window.mpRenderDisagreements === 'function'
      ? window.mpRenderDisagreements(exec.evidence_verification, exec.execution_id)
      : '';
    const afReports = exec && typeof window.mpRenderAFExplanation === 'function'
      ? window.mpRenderAFExplanation(exec.analyst_explanations?.reports, { openByDefault: false })
      : '';

    return `<div class="pagehead"><div><h1>Reports</h1><div class="subtitle">Preview and download verified financial reports (PDF, CSV, JSON).</div></div><div class="headbuttons"><button class="btn" id="refreshReportHistory">Refresh</button></div></div>
      <div class="panel">
        <div style="display:flex;justify-content:space-between;align-items:end;gap:14px;flex-wrap:wrap;margin-bottom:14px">
          <div>
            <label for="reportExecution" style="display:block;font-size:12px;font-weight:600;margin-bottom:5px">Saved company report</label>
            <select id="reportExecution" style="padding:9px 10px;max-width:100%;min-width:270px;border:1px solid var(--line);border-radius:8px;background:#fff"><option value="">${history.length ? 'Select a report' : 'No saved reports found'}</option>${options}</select>
          </div>
          ${exec ? `<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#3d4f66;cursor:pointer"><input type="checkbox" id="mpIncludeEvalToggle" ${includeEvaluation ? 'checked' : ''}>Include verification &amp; quality summary</label>` : ''}
        </div>
        ${historyError ? `<p class="notice">${esc(historyError)}</p>` : ''}
        ${exec ? `
          <div class="panelhead"><div><h2>${esc(exec.filename || 'Selected report')}</h2><p class="muted">${esc(exec.evaluation?.overall_score !== undefined ? `Quality score: ${exec.evaluation.overall_score}/100` : 'Verified financial report')}</p></div></div>
          <div class="headbuttons" style="margin-bottom:12px">${reportButtons('complete')} ${reportButtons('extraction',['pdf','csv','json'])} ${reportButtons('red_flag',['pdf','json'])}</div>
          <div class="mp-tab-bar">
            <button type="button" class="mp-tab-btn ${reportPreviewTab === 'structured' ? 'active' : ''}" data-preview-tab="structured">Structured Report Preview</button>
            <button type="button" class="mp-tab-btn ${reportPreviewTab === 'pdf' ? 'active' : ''}" data-preview-tab="pdf">PDF Document Preview</button>
          </div>
          ${reportPreviewTab === 'structured'
            ? `<div id="mpReportPreviewContainer">${renderStructuredPreviewHtml()}</div>`
            : `<div id="mpPdfPreviewStatus">${pdfPreviewLoading ? '<div class="notice">Rendering PDF preview…</div>' : ''}</div><iframe id="mpReportPreviewFrame" title="MarketPulse final PDF report preview" style="width:100%;height:760px;border:1px solid var(--line);border-radius:10px;background:#fff"></iframe>`}
          ${afReports}
          ${evalSection}
          ${disagreeSection}
        ` : '<p class="muted">Select a saved report or upload a document in Research Workspace to preview and export verified reports.</p>'}
      </div>`;
  }

  function bindReportsControls() {
    const evalToggle = document.getElementById('mpIncludeEvalToggle');
    if (evalToggle) {
      evalToggle.onchange = () => {
        includeEvaluation = evalToggle.checked;
        window.mpInvalidateReportPreview();
        displayCurrentPage();
      };
    }
    document.querySelectorAll('[data-preview-tab]').forEach(btn => {
      btn.onclick = () => {
        reportPreviewTab = btn.dataset.previewTab;
        displayCurrentPage();
      };
    });
    const runRetBtn = document.getElementById('mpRunRetrievalEval');
    if (runRetBtn) {
      runRetBtn.onclick = async () => {
        const execId = runRetBtn.dataset.exec;
        if (!execId) return;
        runRetBtn.disabled = true;
        runRetBtn.textContent = 'Running evaluation…';
        try {
          const result = await apiJson(`/documents/${encodeURIComponent(execId)}/retrieval-evaluation/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ top_k: 5, mode: 'hybrid' }),
          });
          if (currentExecution && currentExecution.execution_id === execId) {
            currentExecution.retrieval_evaluation = result;
          }
          window.mpInvalidateReportPreview();
          toast(`Retrieval evaluation complete: Recall@${result.top_k}=${result.average_recall_at_k}, MRR=${result.mrr}`);
          displayCurrentPage();
        } catch (err) {
          toast(`Retrieval evaluation failed: ${err.message}`);
          runRetBtn.disabled = false;
          runRetBtn.textContent = 'Run retrieval evaluation';
        }
      };
    }
  }

  document.addEventListener('click', (ev) => {
    if (ev.target?.id === 'mpRetryPreview' && currentExecution?.execution_id) {
      loadStructuredReportPreview(currentExecution.execution_id, true);
    } else if (ev.target?.id === 'mpRetryPdf' && currentExecution?.execution_id) {
      loadReportPreviewBlob(currentExecution.execution_id);
    }
  });

  window.overview = function () {
    const documentCount = sessions.reduce((total, session) => total + (session.documents || []).length, 0);
    const analysisCount = sessions.reduce((total, session) => total + (session.documents || []).filter(doc => doc.result).length, 0);
    const extraction = currentExecution?.validated_extraction || currentExecution?.extraction;
    const metricRows = (extraction?.metrics || []).slice(0, 4);
    const metricsBlock = metricRows.length
      ? `<div class="grid">${metricRows.map(item => `<div class="card metric"><div class="label">${esc(item.name || 'Metric')}</div><div class="value">${esc(item.value ?? '—')}<small>${esc(` ${item.currency || ''} ${item.unit || ''}`)}</small></div><div class="change">${esc(item.period || 'Period unknown')} · ${esc(item.reporting_scope || 'Scope unknown')}</div><div class="note">${sourceOf(item,currentExecution.filename)}</div></div>`).join('')}</div>`
      : '<p class="muted">No validated financial metrics are available yet. Upload a source report to populate this overview.</p>';
    return head('Overview','Executive financial snapshot grounded in verified filings.',`<button class="btn" id="workspaceExport">↓ Export</button><button class="btn primary" onclick="navigate('Research Workspace')">＋ New research</button>`)+
      `<div class="grid"><div class="card metric"><div class="label">Research sessions</div><div class="value">${sessions.length}</div><div class="note">Saved workspaces</div></div><div class="card metric"><div class="label">Documents</div><div class="value">${documentCount}</div><div class="note">Session document references</div></div><div class="card metric"><div class="label">Saved analyses</div><div class="value">${analysisCount}</div><div class="note">Processed reports</div></div></div><div class="panel"><div class="panelhead"><h2>Latest verified metrics</h2><span class="muted">${esc(currentExecution?.filename || 'No analyzed report')}</span></div>${metricsBlock}</div><div class="lower"><div class="panel"><div class="panelhead"><h2>Research sessions</h2><span class="muted">${sessions.length} saved</span></div>${sessions.length ? sessions.slice(0,4).map(item => `<div class="activity"><span>${esc(item.name)}</span><span class="muted">${(item.documents || []).length} documents</span></div>`).join('') : '<div class="empty">Create a research session to begin.</div>'}<button class="btn" onclick="navigate('Research Workspace')">Open research workspace →</button></div><div class="panel"><h2>Reports &amp; Quality Summary</h2><p class="muted">Preview structured financial reports and export PDF, CSV, or JSON files from Reports.</p><button class="btn" onclick="navigate('Reports')">Open reports →</button></div></div>`;
  };

  document.addEventListener('click', event => {
    const button = event.target.closest('#workspaceExport');
    if (button) { event.preventDefault(); event.stopImmediatePropagation(); exportWorkspace(); }
  }, true);

  async function refreshHistory() {
    historyError = '';
    try {
      const data = await apiJson('/documents/history');
      history = data.executions || [];
    } catch (error) {
      historyError = `Could not load saved analyses: ${error.message}`;
      history = [];
    }
  }

  async function loadExecution(executionId) {
    if (!executionId) return;
    const seq = ++pageLoadSeq;
    try {
      const loaded = compactExecution(await apiJson(`/documents/${encodeURIComponent(executionId)}/results`));
      if (seq !== pageLoadSeq) return;
      currentExecution = loaded;
      if (page === 'Reports' || page === 'Financial Analysis') displayCurrentPage();
      if (currentExecution?.execution_id) await loadYearOverYear(currentExecution.execution_id);
    } catch (error) {
      if (seq === pageLoadSeq) toast(`Could not load that saved analysis: ${error.message}`);
    }
  }

  async function loadAuditedPage(name) {
    const seq = ++pageLoadSeq;
    if (name === 'Research Workspace') {
      const ok = await syncSessions();
      if (seq !== pageLoadSeq) return;
      if (!ok) toast('Backend session service is unavailable. Existing browser sessions are preserved; new changes need the backend.');
      if (page === name) displayCurrentPage();
      return;
    }
    await refreshHistory();
    if (seq !== pageLoadSeq) return;
    if (!currentExecution && originalLoadLatestExecution) await originalLoadLatestExecution();
    else if (!currentExecution && history.length) await loadExecution(history[0].execution_id);
    if (seq !== pageLoadSeq) return;
    if (name === 'Reports' || name === 'Financial Analysis') {
      if (currentExecution?.execution_id && !history.some(item => item.execution_id === currentExecution.execution_id)) {
        history.unshift({ execution_id: currentExecution.execution_id, filename: currentExecution.filename, status: currentExecution.status, upload_timestamp: currentExecution.upload_timestamp });
      }
      if (page === name) displayCurrentPage();
    }
  }

  window.placeholder = function (title, sub, symbol, features) {
    if (title === 'Financial Analysis') return renderFinancialAnalysisPage();
    if (title === 'Reports') return renderReportsPage();
    return originalPlaceholder(title, sub, symbol, features);
  };

  window.navigate = function (name) {
    if (name === 'Settings') {
      page = name;
      document.getElementById('crumb').textContent = name;
      document.querySelectorAll('.nav button').forEach(button => button.classList.toggle('active', button.dataset.page === name));
      view.innerHTML = `<div class="pagehead"><div><h1>Settings</h1><div class="subtitle">Local service status and non-secret provider configuration.</div></div><div class="headbuttons"><button class="btn" id="refreshSettings">Refresh status</button></div></div><div class="panel" id="settingsStatus"><p>Checking backend…</p></div>`;
      window.scrollTo(0, 0);
      loadSettings();
      return;
    }
    originalNavigate(name);
    if (name === 'Research Workspace' || name === 'Reports' || name === 'Financial Analysis') loadAuditedPage(name);
  };

  async function loadSettings(notify = false) {
    const target = document.getElementById('settingsStatus');
    if (!target) return;
    try {
      const [health, usage] = await Promise.all([apiJson('/health'), apiJson('/usage')]);
      const providers = (usage.provider_configuration || []).map(item => `<tr><td>${esc(item.provider)}</td><td>${item.configured ? 'Configured' : 'Not configured'}</td><td>${esc(item.model || '—')}</td></tr>`).join('');
      const usageSummary = `<div class="grid" style="margin-top:12px">
        <div class="card metric" style="padding:13px"><div class="label">Total requests</div><div class="value" style="font-size:20px">${esc(usage.total_requests ?? 0)}</div></div>
        <div class="card metric" style="padding:13px"><div class="label">Succeeded</div><div class="value" style="font-size:20px">${esc(usage.successful_requests ?? 0)}</div></div>
        <div class="card metric" style="padding:13px"><div class="label">Cache hits</div><div class="value" style="font-size:20px">${esc(usage.cache_hits ?? 0)}</div></div>
        <div class="card metric" style="padding:13px"><div class="label">Tokens used</div><div class="value" style="font-size:20px">${esc(usage.total_tokens ?? 0)}</div></div>
      </div>`;
      target.innerHTML = `<h2>Backend</h2><p><span class="tag">${esc(health.status || 'unknown')}</span> ${esc(health.message || '')}</p><h2>AI providers</h2><p class="muted">Keys are never displayed here. Deterministic extraction, comparisons, and reports remain available without external provider keys.</p><div class="tablewrap"><table><thead><tr><th>Provider</th><th>Credential status</th><th>Model</th></tr></thead><tbody>${providers || '<tr><td colspan="3">No provider configuration was returned.</td></tr>'}</tbody></table></div><h2 style="margin-top:18px">Usage summary</h2>${usageSummary}`;
      if (notify) toast('Service status refreshed.');
    } catch (error) {
      target.innerHTML = `<p class="notice">Backend status unavailable: ${esc(error.message)}</p>`;
    }
  }

  function exportWorkspace() {
    const payload = {
      exported_at: new Date().toISOString(),
      sessions: sessions.map(session => ({ id: session.id, name: session.name, document_count: (session.documents || []).length })),
      selected_execution: currentExecution ? {
        execution_id: currentExecution.execution_id,
        filename: currentExecution.filename,
        status: currentExecution.status,
        extraction_status: currentExecution.extraction_status,
        validated_extraction: currentExecution.validated_extraction,
        red_flags: currentExecution.red_flags,
        evaluation: currentExecution.evaluation,
      } : null,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = url; link.download = 'marketpulse_workspace_export.json'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Workspace export downloaded.');
  }

  document.addEventListener('click', async event => {
    const target = event.target.closest('button');
    if (!target) return;
    if (target.textContent.trim() === '↓ Export') {
      event.preventDefault(); event.stopImmediatePropagation(); exportWorkspace(); return;
    }
    if (target.id === 'deleteSession') {
      event.preventDefault(); event.stopImmediatePropagation();
      const session = currentSession();
      if (!session) return;
      const confirmed = await mpConfirmDialog(`Delete “${session.name}” and its session metadata? Uploaded files and saved analysis results remain in backend history.`, 'Delete session');
      if (!confirmed) return;
      try {
        if (session.remote) await apiJson(`/sessions/${encodeURIComponent(session.id)}`, { method: 'DELETE' });
        sessions = sessions.filter(item => item !== session);
        activeId = sessions[0]?.id || null; persist();
        originalNavigate('Research Workspace'); toast('Session metadata deleted. Uploaded files and analysis history were retained.');
      } catch (error) { toast(`Session was not deleted: ${error.message}`); }
      return;
    }
    if (target.hasAttribute('data-remove')) {
      event.preventDefault(); event.stopImmediatePropagation();
      const session = currentSession(), doc = session?.documents?.find(item => String(item.id) === target.dataset.remove);
      if (!session || !doc) return;
      const confirmed = await mpConfirmDialog(`Remove “${doc.name || doc.fileName}” from this session? The uploaded file and analysis result will remain in backend history.`, 'Remove');
      if (!confirmed) return;
      try {
        if (doc.apiDocumentId) await apiJson(`/documents/${encodeURIComponent(doc.apiDocumentId)}`, { method: 'DELETE' });
        session.documents = session.documents.filter(item => item !== doc); persist();
        originalNavigate('Research Workspace');
        toast(doc.apiDocumentId ? 'Session document link removed; uploaded data was retained.' : 'Browser reference removed; uploaded data was retained.');
      } catch (error) { toast(`Document was not removed: ${error.message}`); }
      return;
    }
    if (target.id === 'refreshSettings') loadSettings(true);
    if (target.id === 'refreshReportHistory') {
      await refreshHistory();
      if (page === 'Reports') displayCurrentPage();
      toast('Report history refreshed.');
    }
  }, true);

  document.addEventListener('change', async event => {
    const input = event.target;
    if (input.id !== 'fileInput') return;
    event.stopImmediatePropagation();
    if (uploadBusy) { toast('An upload is already in progress.'); input.value = ''; return; }
    if (sessionSyncPromise) await sessionSyncPromise;
    const session = currentSession(), files = [...(input.files || [])];
    if (!files.length) return;
    if (!session) { toast('Create or select a session first.'); input.value = ''; return; }
    const accepted = files.filter(file => ['pdf','xlsx','csv'].includes((file.name.split('.').pop() || '').toLowerCase()));
    if (accepted.length !== files.length) { toast('Only PDF, XLSX and CSV files are supported.'); input.value = ''; return; }
    if (accepted.some(file => file.size <= 0 || file.size > 25 * 1024 * 1024)) { toast('Each file must be non-empty and 25 MB or smaller.'); input.value = ''; return; }
    uploadBusy = true;
    startUploadHudTask();
    showUploadHud('Uploading and analysing…', `${accepted.length} file(s) queued. You can continue navigating; keep this tab open.`);
    const choose = document.getElementById('chooseFiles');
    if (choose) { choose.disabled = true; choose.textContent = 'Uploading and analysing…'; }
    let completed = 0, failures = [];
    try {
      const remoteSession = await ensureRemoteSession(session);
      for (const file of accepted) {
        try {
          const body = new FormData();
          body.append('file', file);
          if (remoteSession?.id) body.append('session_id', remoteSession.id);
          showUploadHud(`Uploading ${file.name}`, 'Processing in the background while you use other pages.');
          const data = await apiJson('/documents/upload', { method: 'POST', body });
          if (!data.execution_id) throw new Error('The API did not return an execution ID.');
          const savedResult = compactExecution(data);
          currentExecution = savedResult;
          yoyComparison = null;
          window.mpInvalidateReportPreview();
          let targetSession = getSession(remoteSession.id) || remoteSession;
          if (data.analysis) {
            targetSession.analysis = data.analysis;
            targetSession.analysisStatus = data.orchestration_status === 'partial' || data.status === 'partial'
              ? 'Partial: some extraction or processing stages need review'
              : data.orchestration_status === 'failed' || data.status === 'failed'
                ? 'Failed: processing did not complete'
                : 'Evidence summary ready';
          }
          const duplicate = targetSession.documents?.find(doc => doc.executionId === savedResult.execution_id);
          if (duplicate) {
            duplicate.result = savedResult;
            duplicate.status = data.status;
            persist();
            completed++;
            continue;
          }
          const fileType = file.name.split('.').pop().toLowerCase();
          let metadata = null;
          try {
            metadata = await apiJson(`/sessions/${encodeURIComponent(targetSession.id)}/documents`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                title: file.name, company: '', document_type: fileType, fiscal_year: '', fiscal_period: 'FY',
                file_name: file.name, file_size: file.size, file_mime_type: file.type || '',
                execution_id: savedResult.execution_id,
                source: '', status: data.status || data.orchestration_status || 'processed', notes: null,
              }),
            });
          } catch (error) {
            failures.push(`${file.name}: uploaded, but could not save its session link (${error.message}).`);
          }
          // Session sync may replace the sessions array while this upload is in flight.
          // Reacquire the live object before committing the document link.
          targetSession = getSession(remoteSession.id) || targetSession;
          targetSession.documents = targetSession.documents || [];
          targetSession.documents.push({
            id: metadata?.id || savedResult.execution_id,
            apiDocumentId: metadata?.id || null,
            executionId: savedResult.execution_id,
            name: file.name, fileName: file.name,
            size: formatStoredFileSize(file.size), addedAt: Date.now(),
            uploadTimestamp: savedResult.upload_timestamp, status: data.status, result: savedResult,
          });
          if (data.status === 'failed' || data.status === 'partial') failures.push(`${file.name}: processing status is ${data.status}; inspect the saved execution for stage details.`);
          persist(); completed++;
          showUploadHud(`Processed ${completed} of ${accepted.length}`, `${file.name} · ${data.status || data.orchestration_status || 'saved'}`);
        } catch (error) { failures.push(`${file.name}: ${error.message}`); }
      }
      await syncSessions();
      originalNavigate('Research Workspace');
      if (page === 'Research Workspace') displayCurrentPage();
      if (failures.length) toast(`${completed} uploaded; ${failures.length} item(s) need attention.`);
      else toast(`${completed} document(s) uploaded and linked to the selected session.`);
    } catch (error) {
      toast(`Upload stopped: ${error.message}`);
    } finally {
      uploadBusy = false; if (choose) { choose.disabled = false; choose.textContent = 'Choose files'; }
      showUploadHud('Upload finished', `${completed} completed · ${failures.length} issue(s).`, true);
      input.value = '';
    }
  }, true);

  document.addEventListener('submit', async event => {
    if (event.target.id !== 'sessionForm') return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (sessionBusy) return;
    const input = document.getElementById('sessionNameInput');
    const errorBox = document.getElementById('sessionDialogError');
    const button = document.getElementById('sessionSave');
    const name = input.value.trim();
    if (!name) { errorBox.textContent = 'Please enter a session name.'; input.focus(); return; }
    sessionBusy = true; button.disabled = true; errorBox.textContent = '';
    try {
      const editing = editingSessionId ? sessions.find(item => String(item.id) === String(editingSessionId)) : null;
      let saved;
      if (editing) {
        const remote = await ensureRemoteSession(editing);
        saved = await apiJson(`/sessions/${encodeURIComponent(remote.id)}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
        });
        Object.assign(remote, { name: saved.name, createdAt: saved.createdAt || saved.created_at || remote.createdAt, remote: true });
      } else {
        saved = await apiJson('/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
        sessions.unshift({ id: String(saved.id), name: saved.name, createdAt: saved.createdAt || saved.created_at || Date.now(), documents: [], remote: true });
        activeId = String(saved.id);
      }
      persist(); closeSessionDialog(); originalNavigate('Research Workspace'); toast(editing ? 'Session renamed and saved.' : 'Session created and saved to the backend.');
    } catch (error) {
      errorBox.textContent = `Could not save session: ${error.message}`;
    } finally { sessionBusy = false; button.disabled = false; }
  }, true);

  document.addEventListener('change', async event => {
    if ((event.target.id === 'reportExecution' || event.target.id === 'analysisExecution') && event.target.value) {
      await loadExecution(event.target.value);
    }
  });

  async function hydrateAuthenticatedWorkspace() {
    if (window.marketPulseAuth) {
      await window.marketPulseAuth.waitUntilReady();
      if (!window.marketPulseAuth.getUser()) return;
    }
    await syncSessions();
    if (originalLoadLatestExecution) await originalLoadLatestExecution();
    if (page === 'Overview') {
      originalNavigate('Overview');
      if (typeof window.mpBindIntelligenceEvents === 'function') window.mpBindIntelligenceEvents();
    } else if (page === 'Research Workspace' || page === 'Reports' || page === 'Financial Analysis') displayCurrentPage();
  }

  window.addEventListener('load', hydrateAuthenticatedWorkspace);
  window.addEventListener('marketpulse:signed-in', hydrateAuthenticatedWorkspace);

  // Dismissible, non-overlapping upload notification HUD (styling lives in intelligence.css).
  const uploadHud = document.createElement('div');
  uploadHud.id = 'marketpulseUploadHud';
  uploadHud.setAttribute('role', 'status');
  uploadHud.setAttribute('aria-live', 'polite');
  uploadHud.innerHTML = '<button id="mpUploadDismiss" class="mp-hud-close" type="button" aria-label="Close notification" title="Close">×</button><strong id="mpUploadTitle">Uploading document…</strong><div id="mpUploadDetail" class="mp-hud-detail">You can continue using other pages. Keep this tab open.</div>';
  let hudDismissedForTask = false;
  let hudAutoHideTimer = null;
  function dismissUploadHud() {
    hudDismissedForTask = true;
    clearTimeout(hudAutoHideTimer);
    uploadHud.style.display = 'none';
  }
  function startUploadHudTask() {
    hudDismissedForTask = false;
    clearTimeout(hudAutoHideTimer);
  }
  uploadHud.querySelector('#mpUploadDismiss').addEventListener('click', dismissUploadHud);
  document.body.appendChild(uploadHud);
  function showUploadHud(title, detail, autoHide = false) {
    if (hudDismissedForTask) return;
    clearTimeout(hudAutoHideTimer);
    uploadHud.style.display = 'block';
    document.getElementById('mpUploadTitle').textContent = title;
    document.getElementById('mpUploadDetail').textContent = detail;
    if (autoHide) {
      hudAutoHideTimer = setTimeout(() => {
        if (!uploadBusy) uploadHud.style.display = 'none';
      }, 8000);
    }
  }
  window.addEventListener('beforeunload', event => {
    if (!uploadBusy) return;
    event.preventDefault();
    event.returnValue = '';
  });

  // ChartBot: website help before upload; strict execution-scoped answers after upload.
  const bot = document.createElement('section');
  bot.id = 'marketpulseChartBot';
  bot.style.cssText = 'position:fixed;right:22px;bottom:20px;z-index:10001;width:min(380px,calc(100vw - 28px));font:14px system-ui;color:#182536';
  bot.innerHTML = `
    <button id="mpBotToggle" type="button" style="float:right;border:0;border-radius:24px;background:#4268e8;color:#fff;padding:13px 18px;font-weight:700;box-shadow:0 5px 20px #0002">Ask ChartBot</button>
    <div id="mpBotPanel" style="display:none;clear:both;margin-top:10px;background:#fff;border:1px solid #dfe5ee;border-radius:14px;box-shadow:0 12px 40px #0003;overflow:hidden">
      <div style="background:#142238;color:#fff;padding:14px 16px"><strong>MarketPulse ChartBot</strong><div style="font-size:11px;opacity:.8">Website help · Saved financial analysis</div></div>
      <div id="mpBotMessages" role="log" aria-live="polite" style="height:270px;overflow:auto;padding:12px;font-size:12px"><p>Ask me how to use MarketPulse. After an analysis is available, I can answer from its saved results.</p></div>
      <div style="padding:10px;border-top:1px solid #edf0f4">
        <label for="mpBotExecution" style="display:block;font-size:11px;color:#65758a;margin-bottom:4px">Analysis source</label>
        <select id="mpBotExecution" style="width:100%;padding:7px;border:1px solid #dce2eb;border-radius:7px;margin-bottom:7px"></select>
        <form id="mpBotForm" style="display:flex;gap:6px"><input id="mpBotQuestion" required minlength="2" maxlength="4000" placeholder="Ask about the site or your results…" style="min-width:0;flex:1;padding:9px;border:1px solid #dce2eb;border-radius:7px"><button id="mpBotSend" class="btn primary" type="submit">Send</button></form>
        <div style="font-size:10px;color:#8a96a6;margin-top:6px">Before upload: website help only. After upload: selected saved execution only.</div>
      </div>
    </div>`;
  document.body.appendChild(bot);
  const botPanel = bot.querySelector('#mpBotPanel');
  const botMessages = bot.querySelector('#mpBotMessages');
  const botSelect = bot.querySelector('#mpBotExecution');
  function refreshBotSources() {
    const selected = currentExecution?.execution_id || '';
    botSelect.innerHTML = '<option value="">Website help (no report)</option>' +
      history.map(item => `<option value="${esc(item.execution_id)}" ${item.execution_id === selected ? 'selected' : ''}>${esc(item.filename || item.execution_id)} · ${esc(item.status || '')}</option>`).join('');
    if (selected && !history.some(item => item.execution_id === selected)) {
      const option = document.createElement('option');
      option.value = selected; option.textContent = currentExecution.filename || selected;
      option.selected = true; botSelect.appendChild(option);
    }
  }
  bot.querySelector('#mpBotToggle').addEventListener('click', async () => {
    const opening = botPanel.style.display === 'none';
    botPanel.style.display = opening ? 'block' : 'none';
    if (opening) { await refreshHistory(); refreshBotSources(); }
  });
  function appendBotMessage(role, message) {
    const item = document.createElement('div');
    item.style.cssText = `margin:8px 0;padding:9px 10px;border-radius:9px;white-space:pre-wrap;overflow-wrap:anywhere;${role === 'user' ? 'background:#eaf0ff;margin-left:28px' : 'background:#f3f5f8;margin-right:18px'}`;
    item.textContent = message;
    botMessages.appendChild(item);
    botMessages.scrollTop = botMessages.scrollHeight;
    return item;
  }
  bot.querySelector('#mpBotForm').addEventListener('submit', async event => {
    event.preventDefault();
    const input = bot.querySelector('#mpBotQuestion');
    const send = bot.querySelector('#mpBotSend');
    const question = input.value.trim();
    if (!question) return;
    const executionId = botSelect.value || null;
    appendBotMessage('user', question);
    input.value = ''; send.disabled = true; send.textContent = '…';
    const pending = appendBotMessage('assistant', 'Checking the selected source…');
    try {
      const result = await apiJson('/ai/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, execution_id: executionId }),
      });
      pending.textContent = result.answer || 'No answer was returned.';
    } catch (error) {
      pending.textContent = `I could not answer that request: ${error.message}`;
    } finally { send.disabled = false; send.textContent = 'Send'; }
  });

})();
