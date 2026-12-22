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

  function displayCurrentPage() {
    if (page === 'Research Workspace') view.innerHTML = research();
    else if (page === 'Financial Analysis') {
      view.innerHTML = typeof window.mpRenderUpgradedFinancialAnalysis === 'function'
        ? window.mpRenderUpgradedFinancialAnalysis()
        : renderFinancialAnalysisPage();
    } else if (page === 'Reports') view.innerHTML = renderReportsPage();
    if (page === 'Financial Analysis' || page === 'Reports') bindReportButtons();
    if (page === 'Financial Analysis' && typeof window.mpBindIntelligenceEvents === 'function') window.mpBindIntelligenceEvents();
    if (page === 'Reports' && currentExecution?.execution_id) loadReportPreviewBlob(currentExecution.execution_id);
    bindPage();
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
    return `<div class="pagehead"><div><h1>Financial Analysis</h1><div class="subtitle">Validated values and deterministic calculations from ${esc(result.filename || 'the selected report')}.</div></div><div class="headbuttons">${reportButtons('extraction',['pdf','csv','json'])}</div></div>
      ${selector}
      <div class="panel"><div class="panelhead"><h2>Processing status</h2><span class="tag">${esc(result.orchestration_status || result.status || 'unknown')}</span></div>
      <p class="muted">Extraction: ${esc(result.extraction_status || 'unknown')} · Validation: ${esc(result.validation_status || 'unknown')}</p>
      ${metrics.length ? `<div class="tablewrap"><table><thead><tr><th>Metric</th><th>Value</th><th>Period</th><th>Scope</th><th>Currency / unit</th><th>Source</th></tr></thead><tbody>${metrics.map(item => `<tr><td>${esc(item.name || 'Unnamed metric')}</td><td>${esc(item.value ?? '—')}</td><td>${esc(item.period || 'Unknown')}</td><td>${esc(item.reporting_scope || 'Unknown')}</td><td>${esc([item.currency,item.unit].filter(Boolean).join(' · ') || 'Unknown')}</td><td>${sourceOf(item,result.filename)}<br><small>${esc(item.evidence || item.evidence_snippet || '')}</small></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Insufficient validated financial data to generate this analysis.</p>'}
      ${calculations.length ? `<h2>Calculated ratios and changes</h2><div class="tablewrap"><table><thead><tr><th>Calculation</th><th>Value</th><th>Period</th><th>Scope</th><th>Formula</th><th>Source</th></tr></thead><tbody>${calculations.map(item => `<tr><td>${esc(item.name || item.formula || 'Calculation')}</td><td>${esc(item.value ?? '—')} ${esc(item.unit || '')}</td><td>${esc(item.period || 'Unknown')}</td><td>${esc(item.reporting_scope || 'Unknown')}</td><td>${esc(item.formula || '—')}</td><td>${sourceOf(item,result.filename)}</td></tr>`).join('')}</tbody></table></div>` : ''}
      ${extraction?.failed_sections?.length ? `<h3>Sections requiring retry or review</h3>${listHTML(extraction.failed_sections)}` : ''}</div>`;
  }

  let activePreviewUrl = null;
  let activePreviewExecId = null;

  async function loadReportPreviewBlob(executionId) {
    const frame = document.getElementById('mpReportPreviewFrame');
    if (!frame || !executionId) return;
    if (activePreviewExecId === executionId && activePreviewUrl) {
      frame.src = activePreviewUrl;
      return;
    }
    try {
      const response = await fetch(`${API}/documents/${encodeURIComponent(executionId)}/reports/complete?inline=true`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      if (activePreviewUrl) URL.revokeObjectURL(activePreviewUrl);
      activePreviewUrl = URL.createObjectURL(blob);
      activePreviewExecId = executionId;
      const liveFrame = document.getElementById('mpReportPreviewFrame');
      if (liveFrame) liveFrame.src = activePreviewUrl;
    } catch (error) {
      console.warn('Could not load authenticated report preview:', error.message);
    }
  }

  function renderReportsPage() {
    const options = history.map(item => `<option value="${esc(item.execution_id)}" ${item.execution_id === currentExecution?.execution_id ? 'selected' : ''}>${esc(item.filename)} · ${esc(item.upload_timestamp || item.status || 'saved result')}</option>`).join('');
    return `<div class="pagehead"><div><h1>Reports</h1><div class="subtitle">Download reports generated from saved analysis results.</div></div><div class="headbuttons"><button class="btn" id="refreshReportHistory">Refresh</button></div></div>
      <div class="panel"><label for="reportExecution">Saved document</label><select id="reportExecution" style="margin:8px 0 16px;padding:9px;max-width:100%;min-width:280px"><option value="">${history.length ? 'Select an analysis' : 'No saved analyses found'}</option>${options}</select>
      ${historyError ? `<p class="notice">${esc(historyError)}</p>` : ''}${currentExecution ? `<div class="panelhead"><div><h2>${esc(currentExecution.filename || 'Selected analysis')}</h2><p class="muted">Pipeline: ${esc(currentExecution.orchestration_status || currentExecution.status || 'unknown')} · Evaluation: ${esc(currentExecution.evaluation_status || 'unknown')}</p></div></div><div class="headbuttons">${reportButtons('complete')} ${reportButtons('document',['pdf','json'])} ${reportButtons('extraction',['pdf','csv','json'])} ${reportButtons('validation',['pdf','json'])} ${reportButtons('red_flag',['pdf','json'])} ${reportButtons('orchestrator',['pdf','json'])}</div><h3 style="margin:22px 0 10px">Final report preview</h3><iframe id="mpReportPreviewFrame" title="MarketPulse final report preview" style="width:100%;height:780px;border:1px solid var(--line);border-radius:10px;background:#fff"></iframe><p class="muted">The preview uses the saved execution above. Use the Complete PDF button to download the same report.</p>` : '<p class="muted">Select a saved analysis to generate and preview its final report.</p>'}</div>`;
  }

  window.overview = function () {
    const documentCount = sessions.reduce((total, session) => total + (session.documents || []).length, 0);
    const analysisCount = sessions.reduce((total, session) => total + (session.documents || []).filter(doc => doc.result).length, 0);
    const extraction = currentExecution?.validated_extraction || currentExecution?.extraction;
    const metricRows = (extraction?.metrics || []).slice(0, 4);
    const metricsBlock = metricRows.length
      ? `<div class="grid">${metricRows.map(item => `<div class="card metric"><div class="label">${esc(item.name || 'Metric')}</div><div class="value">${esc(item.value ?? '—')}<small>${esc(` ${item.currency || ''} ${item.unit || ''}`)}</small></div><div class="change">${esc(item.period || 'Period unknown')} · ${esc(item.reporting_scope || 'Scope unknown')}</div><div class="note">${sourceOf(item,currentExecution.filename)}</div></div>`).join('')}</div>`
      : '<p class="muted">No validated financial metrics are available yet. Upload a source report to populate this overview.</p>';
    return head('Overview','Your source-backed financial research workspace.',`<button class="btn" id="workspaceExport">↓ Export</button><button class="btn primary" onclick="navigate('Research Workspace')">＋ New research</button>`)+
      `<div class="grid"><div class="card metric"><div class="label">Research sessions</div><div class="value">${sessions.length}</div><div class="note">Backend sessions and preserved browser sessions</div></div><div class="card metric"><div class="label">Documents</div><div class="value">${documentCount}</div><div class="note">Session document references</div></div><div class="card metric"><div class="label">Saved analyses</div><div class="value">${analysisCount}</div><div class="note">Results available in this browser</div></div><div class="card metric"><div class="label">Latest pipeline</div><div class="value">${esc(currentExecution?.orchestration_status || '—')}</div><div class="note">${esc(currentExecution?.filename || 'No report selected')}</div></div></div><div class="panel"><div class="panelhead"><h2>Latest validated metrics</h2><span class="muted">${esc(currentExecution?.filename || 'No analyzed report')}</span></div>${metricsBlock}</div><div class="lower"><div class="panel"><div class="panelhead"><h2>Research sessions</h2><span class="muted">${sessions.length} saved</span></div>${sessions.length ? sessions.slice(0,4).map(item => `<div class="activity"><span>${esc(item.name)}</span><span class="muted">${(item.documents || []).length} documents</span></div>`).join('') : '<div class="empty">Create a research session to begin.</div>'}<button class="btn" onclick="navigate('Research Workspace')">Open research workspace →</button></div><div class="panel"><h2>Analysis status</h2><p>${esc(currentExecution?.status || 'No saved document analysis yet.')}</p><p class="muted">Numbers and evidence shown here come from the selected backend execution.</p><button class="btn" onclick="navigate('AI Agents')">Inspect agent results →</button></div></div>`;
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
      target.innerHTML = `<h2>Backend</h2><p><span class="tag">${esc(health.status || 'unknown')}</span> ${esc(health.message || '')}</p><h2>AI providers</h2><p class="muted">Keys are never displayed here.</p><div class="tablewrap"><table><thead><tr><th>Provider</th><th>Credential status</th><th>Model</th></tr></thead><tbody>${providers || '<tr><td colspan="3">No provider configuration was returned.</td></tr>'}</tbody></table></div><p>Request queue and usage are visible on the AI Agents page.</p>`;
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
    showUploadHud('Uploading and analysing…', `${accepted.length} file(s) queued. You can navigate to other pages; keep this tab open.`);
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
          showUploadHud(`Uploading ${file.name}`, 'The upload and analysis request is continuing in the background while you use other pages.');
          const data = await apiJson('/documents/upload', { method: 'POST', body });
          if (!data.execution_id) throw new Error('The API did not return an execution ID.');
          const savedResult = compactExecution(data);
          currentExecution = savedResult;
          yoyComparison = null;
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
      if (failures.length) toast(`${completed} uploaded; ${failures.length} item(s) need attention. See the workspace and execution results.`);
      else toast(`${completed} document(s) uploaded and linked to the selected session.`);
    } catch (error) {
      toast(`Upload stopped: ${error.message}`);
    } finally {
      uploadBusy = false; if (choose) { choose.disabled = false; choose.textContent = 'Choose files'; }
      showUploadHud('Upload task finished', `${completed} completed · ${failures.length} issue(s). You can close this message.`);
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
    if (page === 'Overview') originalNavigate('Overview');
    else if (page === 'Research Workspace' || page === 'Reports' || page === 'Financial Analysis') displayCurrentPage();
  }

  window.addEventListener('load', hydrateAuthenticatedWorkspace);
  window.addEventListener('marketpulse:signed-in', hydrateAuthenticatedWorkspace);

  // Persistent page-level upload indicator: the task lives in this script, not in a page/modal node.
  const uploadHud = document.createElement('div');
  uploadHud.id = 'marketpulseUploadHud';
  uploadHud.style.cssText = 'display:none;position:fixed;left:270px;right:24px;bottom:18px;z-index:10000;background:#142238;color:#fff;padding:12px 16px;border-radius:12px;box-shadow:0 8px 30px #0003;font:13px system-ui';
  uploadHud.innerHTML = '<strong id="mpUploadTitle">Uploading document…</strong><div id="mpUploadDetail" style="opacity:.8;margin-top:3px">You can continue using other pages. Keep this tab open.</div><button id="mpUploadDismiss" type="button" style="float:right;background:transparent;border:0;color:#fff;cursor:pointer">Dismiss</button>';
  uploadHud.querySelector('#mpUploadDismiss').addEventListener('click', () => { if (!uploadBusy) uploadHud.style.display = 'none'; });
  document.body.appendChild(uploadHud);
  function showUploadHud(title, detail) {
    uploadHud.style.display = 'block';
    document.getElementById('mpUploadTitle').textContent = title;
    document.getElementById('mpUploadDetail').textContent = detail;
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
