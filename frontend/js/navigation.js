// navigation.js — hash router and page rendering
// FEATURES is available for future milestone flag checks
// import { FEATURES } from './config.js';
import {
  getSessions, getActiveSession, createSession,
  renameSession, deleteSession, setActiveSession,
  getTotalDocumentCount, getRecentSessions, getSessionById
} from './sessions.js';
import {
  addDocument, deleteDocument, getDocuments,
  formatFileSize, getDocumentTypeLabel, getStatusBadgeClass
} from './documents.js';

// Guard against duplicate delegated listener
let delegatedListenerAttached = false;

const ROUTES = {
  '#overview': renderOverview,
  '#workspace': renderWorkspace,
  '#financial-analysis': renderFinancialAnalysis,
  '#financial-health': renderFinancialHealth,
  '#risk-intelligence': renderRiskIntelligence,
  '#ai-agents': renderAIAgents,
  '#peer-comparison': renderPeerComparison,
  '#reports': renderReports
};

export function initNavigation() {
  window.addEventListener('hashchange', handleRoute);
  handleRoute();
}

function handleRoute() {
  const hash = window.location.hash || '#overview';
  const renderFn = ROUTES[hash];

  if (!renderFn) {
    window.location.hash = '#overview';
    return;
  }

  updateActiveNav(hash);
  renderFn();
}

export function navigateTo(hash) {
  window.location.hash = hash;
}

function updateActiveNav(hash) {
  document.querySelectorAll('.nav-link').forEach(link => {
    link.classList.toggle('active', link.getAttribute('href') === hash);
  });
}

function setContent(html) {
  const el = document.getElementById('app-content');
  if (el) el.innerHTML = html;
}

// ─── OVERVIEW ───────────────────────────────────────────────────────────────

function renderOverview() {
  const sessions = getSessions();
  const totalDocs = getTotalDocumentCount();
  const recent = getRecentSessions(3);

  const recentHTML = recent.length === 0
    ? '<div class="empty-state-sm"><p>No sessions yet — <a href="#workspace" class="text-link">start in Research Workspace</a></p></div>'
    : recent.map(s => `
        <div class="recent-session-row" data-id="${s.id}">
          <div class="rs-info">
            <span class="rs-name">${escHtml(s.name)}</span>
            <span class="rs-meta">${s.documents.length} document${s.documents.length !== 1 ? 's' : ''} &bull; Updated ${formatDate(s.updatedAt)}</span>
          </div>
          <button class="btn-ghost btn-sm rs-open-btn" data-id="${s.id}">Open</button>
        </div>`).join('');

  const agentStatusHTML = AGENT_ROSTER.map(a => `
    <div class="agent-status-card">
      <div class="agent-status-icon" style="background:${a.color}22; color:${a.color}">
        <i data-lucide="${a.icon}"></i>
      </div>
      <div class="agent-status-info">
        <span class="agent-status-name">${a.name}</span>
        <span class="badge-not-connected">Not Connected</span>
      </div>
    </div>`).join('');

  setContent(`
    <div class="page-overview">
      <div class="page-header">
        <h1 class="page-title">Overview</h1>
        <p class="page-subtitle">Your MarketPulse research dashboard</p>
      </div>
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-icon" style="background:#EEF4FF;color:#155EEF"><i data-lucide="folder-open"></i></div>
          <div class="kpi-body">
            <div class="kpi-value">${sessions.length}</div>
            <div class="kpi-label">Active Sessions</div>
          </div>
        </div>
        <div class="kpi-card">
          <div class="kpi-icon" style="background:#F0FDF4;color:#16A34A"><i data-lucide="file-text"></i></div>
          <div class="kpi-body">
            <div class="kpi-value">${totalDocs}</div>
            <div class="kpi-label">Documents Uploaded</div>
          </div>
        </div>
        <div class="kpi-card kpi-card--dim">
          <div class="kpi-icon" style="background:#FFF7ED;color:#D97706"><i data-lucide="bar-chart-2"></i></div>
          <div class="kpi-body">
            <div class="kpi-value">0</div>
            <div class="kpi-label">Analyses Completed</div>
            <div class="kpi-caption">Pending AI connection</div>
          </div>
        </div>
        <div class="kpi-card kpi-card--dim">
          <div class="kpi-icon" style="background:#FFF7ED;color:#D97706"><i data-lucide="file-output"></i></div>
          <div class="kpi-body">
            <div class="kpi-value">0</div>
            <div class="kpi-label">Reports Generated</div>
            <div class="kpi-caption">Pending AI connection</div>
          </div>
        </div>
      </div>
      <div class="overview-grid">
        <div class="overview-card">
          <div class="card-header">
            <h2 class="card-title"><i data-lucide="clock"></i> Recent Sessions</h2>
            <a href="#workspace" class="btn-ghost btn-sm">View all</a>
          </div>
          <div class="recent-sessions-list">${recentHTML}</div>
        </div>
        <div class="overview-card">
          <div class="card-header">
            <h2 class="card-title"><i data-lucide="bot"></i> AI Agent Status</h2>
            <span class="status-note">Future milestone</span>
          </div>
          <div class="agent-status-panel">${agentStatusHTML}</div>
          <p class="agent-status-footnote">Agents will connect to the Grok API in a future milestone. No analysis has been performed.</p>
        </div>
      </div>
    </div>`);

  reInitIcons();

  document.querySelectorAll('.rs-open-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setActiveSession(btn.dataset.id);
      navigateTo('#workspace');
    });
  });

  document.querySelectorAll('.recent-session-row').forEach(row => {
    row.addEventListener('click', () => {
      setActiveSession(row.dataset.id);
      navigateTo('#workspace');
    });
  });
}

// ─── WORKSPACE ──────────────────────────────────────────────────────────────

export function renderWorkspace() {
  const sessions = getSessions();
  const active = getActiveSession();

  setContent(`
    <div class="workspace-layout">
      <aside class="ws-sidebar" id="ws-sidebar">
        <div class="ws-sidebar-header">
          <span class="ws-sidebar-title">Research Workspace</span>
          <button class="btn-primary btn-sm" id="btn-new-session">
            <i data-lucide="plus"></i> New
          </button>
        </div>
        <div class="ws-search-wrap">
          <i data-lucide="search" class="ws-search-icon"></i>
          <input type="text" id="session-search" class="ws-search-input" placeholder="Search sessions…" autocomplete="off">
        </div>
        <div class="ws-session-list" id="ws-session-list">
          ${renderSessionList(sessions, active ? active.id : null)}
        </div>
      </aside>
      <div class="ws-main" id="ws-main">
        ${active ? renderSessionView(active) : renderWelcomePanel()}
      </div>
    </div>`);

  reInitIcons();
  wireWorkspace();
}

function renderSessionList(sessions, activeId, filter) {
  const filtered = filter
    ? sessions.filter(s => s.name.toLowerCase().includes(filter.toLowerCase()))
    : sessions;

  if (filtered.length === 0) {
    return '<div class="empty-state-sm">' +
      '<i data-lucide="inbox"></i><p>' +
      (filter ? 'No sessions match your search.' : 'No sessions yet.<br>Click <strong>New</strong> to begin.') +
      '</p></div>';
  }

  return filtered.map(s => `
    <div class="session-card${s.id === activeId ? ' session-card--active' : ''}" data-id="${s.id}">
      <div class="session-card-body">
        <div class="session-card-name">${escHtml(s.name)}</div>
        <div class="session-card-meta">
          <span>${s.documents.length} doc${s.documents.length !== 1 ? 's' : ''}</span>
          <span>${formatDate(s.updatedAt)}</span>
        </div>
      </div>
      <button class="session-menu-btn" data-id="${s.id}" aria-label="Session options">
        <i data-lucide="more-vertical"></i>
      </button>
    </div>`).join('');
}

function renderWelcomePanel() {
  return `
    <div class="welcome-panel">
      <div class="welcome-icon"><i data-lucide="folder-open"></i></div>
      <h2 class="welcome-title">Start a Research Session</h2>
      <p class="welcome-text">Create a new session to organise financial documents and track your research.<br>Your sessions are saved locally in your browser.</p>
      <button class="btn-primary" id="btn-new-session-welcome"><i data-lucide="plus"></i> Create First Session</button>
    </div>`;
}

function renderSessionView(session) {
  const docs = session.documents || [];

  return `
    <div class="session-view">
      <div class="session-view-header">
        <div class="svh-left">
          <h2 class="svh-name">${escHtml(session.name)}</h2>
          <div class="svh-meta">
            Created ${formatDate(session.createdAt)} &bull;
            <span class="doc-count-badge">${docs.length} document${docs.length !== 1 ? 's' : ''}</span>
          </div>
        </div>
        <button class="btn-primary" id="btn-add-document">
          <i data-lucide="file-plus"></i> Add Document
        </button>
      </div>
      ${renderDocumentTable(docs, session.id)}
      ${renderDocumentAnalysis(docs)}
    </div>`;
}

function renderDocumentTable(docs, sessionId) {
  if (docs.length === 0) {
    return `<div class="doc-empty-state">
      <div class="doc-empty-icon"><i data-lucide="inbox"></i></div>
      <h3 class="doc-empty-title">No documents yet</h3>
      <p class="doc-empty-text">Click <strong>Add Document</strong> to attach a financial document to this session.</p>
    </div>`;
  }

  const rows = docs.map(d => `
    <tr>
      <td class="doc-col-file">
        <div class="doc-file-info">
          <span class="doc-file-icon ${getFileIconClass(d.fileMimeType)}"><i data-lucide="${getFileIcon(d.fileMimeType)}"></i></span>
          <span class="doc-file-name" title="${escHtml(d.fileName)}">${escHtml(d.fileName || '—')}</span>
        </div>
      </td>
      <td class="doc-col-title">${escHtml(d.title)}</td>
      <td class="doc-col-company">${escHtml(d.company)}</td>
      <td class="doc-col-type"><span class="type-badge">${getDocumentTypeLabel(d.documentType)}</span></td>
      <td class="doc-col-period">${escHtml(d.fiscalPeriod)} ${escHtml(d.fiscalYear)}</td>
      <td class="doc-col-size">${formatFileSize(d.fileSize)}</td>
      <td class="doc-col-added">${formatDate(d.addedAt)}</td>
      <td class="doc-col-status"><span class="status-badge ${getStatusBadgeClass(d.status)}">${capitalize(d.status)}</span></td>
      <td class="doc-col-actions">
        <button class="btn-icon btn-delete-doc" data-doc-id="${d.id}" data-session-id="${sessionId}" aria-label="Delete document" title="Delete">
          <i data-lucide="trash-2"></i>
        </button>
      </td>
    </tr>`).join('');

  return `
    <div class="doc-table-wrap">
      <table class="doc-table">
        <thead><tr>
          <th>File</th><th>Title</th><th>Company</th><th>Type</th>
          <th>Period</th><th>Size</th><th>Added</th><th>Status</th><th>Actions</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}
function renderDocumentAnalysis(docs) {
  const analyzed = docs.filter(d => d.analysis || d.evaluation);

  if (!analyzed.length) return '';

  return analyzed.map(d => {
    const e = d.evaluation;

    return `
      <section class="overview-card" style="margin-top:24px;padding:24px">
        <h2>MarketPulse AI Analysis — ${escHtml(d.fileName)}</h2>

        <h3 style="margin-top:20px">Evaluation Report</h3>

        ${e ? `
          <div style="font-size:32px;font-weight:700;margin:12px 0">
            ${e.overall_score}/100
          </div>

          <p><strong>Verdict:</strong>
            ${escHtml(e.verdict)}
          </p>

          <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:16px 0">
            ${[
              ['Faithfulness', e.faithfulness_score],
              ['Completeness', e.completeness_score],
              ['Citation Quality', e.citation_score]
            ].map(([label, score]) => `
              <div style="padding:12px;background:#f3f6fb;border-radius:8px">
                <strong>${label}</strong>
                <div style="font-size:22px">${score}/100</div>
              </div>
            `).join('')}
          </div>

          <h4>Numerical Checks</h4>
          <ul>${(e.numerical_checks || []).map(x =>
            `<li>${escHtml(x)}</li>`).join('')}</ul>

          <h4>Issues</h4>
          <ul>${(e.issues || []).map(x =>
            `<li>${escHtml(x)}</li>`).join('')}</ul>

          <h4>Recommendations</h4>
          <ul>${(e.recommendations || []).map(x =>
            `<li>${escHtml(x)}</li>`).join('')}</ul>
        ` : `
          <p>Evaluation unavailable. Status: ${escHtml(d.evaluationStatus || 'Unknown')}</p>
        `}

        <details style="margin-top:20px">
          <summary><strong>View full AI Financial Analysis</strong></summary>
          <pre style="white-space:pre-wrap;overflow-wrap:anywhere;margin-top:12px">${escHtml(d.analysis || 'No analysis available.')}</pre>
        </details>
      </section>
    `;
  }).join('');
}
function wireWorkspace() {
  // New session button in sidebar
  const newBtn = document.getElementById('btn-new-session');
  if (newBtn) newBtn.addEventListener('click', () => openNewSessionModal());

  // Welcome panel button
  const welcomeBtn = document.getElementById('btn-new-session-welcome');
  if (welcomeBtn) welcomeBtn.addEventListener('click', () => openNewSessionModal());

  // Search
  const searchInput = document.getElementById('session-search');

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      const list = document.getElementById('ws-session-list');
      const active = getActiveSession();

      list.innerHTML = renderSessionList(
        getSessions(),
        active ? active.id : null,
        searchInput.value
      );

      reInitIcons();
      wireSessionCards();
    });
  }

  wireSessionCards();

  // Delegated click handler — attach once
  if (!delegatedListenerAttached) {
    document.addEventListener('click', handleDelegatedClicks);
    delegatedListenerAttached = true;
  }
}

function handleDelegatedClicks(e) {
  // Skip clicks inside modals
  if (e.target.closest('.modal-overlay')) return;

  // Add document button
  if (e.target.closest('#btn-add-document')) {
    const session = getActiveSession();
    if (session) openAddDocumentModal(session.id);
    return;
  }

  // Delete document button
  const delBtn = e.target.closest('.btn-delete-doc');

  if (delBtn) {
    const docId = delBtn.dataset.docId;
    const sessionId = delBtn.dataset.sessionId;

    if (docId && sessionId) {
      openDeleteDocConfirm(sessionId, docId);
    }
    return;
  }
}

function wireSessionCards() {
  document.querySelectorAll('.session-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.session-menu-btn')) return;

      setActiveSession(card.dataset.id);
      refreshWorkspaceView();
    });
  });

  document.querySelectorAll('.session-menu-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openSessionMenu(btn, btn.dataset.id);
    });
  });
}

function refreshWorkspaceView() {
  const active = getActiveSession();
  const sessions = getSessions();
  const list = document.getElementById('ws-session-list');
  const wsMain = document.getElementById('ws-main');
  const searchInput = document.getElementById('session-search');
  const filter = searchInput ? searchInput.value : '';

  if (list) {
    list.innerHTML = renderSessionList(
      sessions,
      active ? active.id : null,
      filter || undefined
    );

    reInitIcons();
    wireSessionCards();
  }

  if (wsMain) {
    wsMain.innerHTML = active
      ? renderSessionView(active)
      : renderWelcomePanel();

    reInitIcons();
  }
}

// ─── SESSION MODALS ──────────────────────────────────────────────────────────

function openNewSessionModal() {
  const modal = createModal(`
    <div class="modal-header">
      <h3 class="modal-title">New Research Session</h3>
      <button class="modal-close" aria-label="Close"><i data-lucide="x"></i></button>
    </div>
    <div class="modal-body">
      <div class="form-group">
        <label class="form-label" for="new-session-name">Session Name</label>
        <input type="text" id="new-session-name" class="form-input" placeholder="e.g. Apple Q4 2024 Analysis" autocomplete="off" maxlength="100">
        <div class="form-error" id="new-session-error" style="display:none">Please enter a session name.</div>
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn-secondary modal-cancel">Cancel</button>
      <button class="btn-primary" id="btn-create-session">Create Session</button>
    </div>`);

  const nameInput = modal.querySelector('#new-session-name');

  nameInput.focus();

  nameInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') doCreate();
  });

  modal.querySelector('#btn-create-session').addEventListener('click', doCreate);

  function doCreate() {
    const val = nameInput.value.trim();

    if (!val) {
      modal.querySelector('#new-session-error').style.display = 'block';
      nameInput.focus();
      return;
    }

    const session = createSession(val);
    setActiveSession(session.id);
    closeModal(modal);

    if (window.location.hash === '#workspace') {
      refreshWorkspaceView();
    } else {
      navigateTo('#workspace');
    }
  }
}

function openRenameModal(sessionId) {
  const session = getSessionById(sessionId);
  if (!session) return;

  const modal = createModal(`
    <div class="modal-header">
      <h3 class="modal-title">Rename Session</h3>
      <button class="modal-close" aria-label="Close"><i data-lucide="x"></i></button>
    </div>
    <div class="modal-body">
      <div class="form-group">
        <label class="form-label" for="rename-input">Session Name</label>
        <input type="text" id="rename-input" class="form-input" value="${escHtml(session.name)}" maxlength="100" autocomplete="off">
        <div class="form-error" id="rename-error" style="display:none">Please enter a session name.</div>
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn-secondary modal-cancel">Cancel</button>
      <button class="btn-primary" id="btn-rename-confirm">Rename</button>
    </div>`);

  const input = modal.querySelector('#rename-input');

  input.focus();
  input.setSelectionRange(0, input.value.length);

  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') doRename();
  });

  modal.querySelector('#btn-rename-confirm').addEventListener('click', doRename);

  function doRename() {
    const val = input.value.trim();

    if (!val) {
      modal.querySelector('#rename-error').style.display = 'block';
      return;
    }

    renameSession(sessionId, val);
    closeModal(modal);

    if (window.location.hash === '#workspace') {
      refreshWorkspaceView();
    }
  }
}

function openDeleteSessionModal(sessionId) {
  const session = getSessionById(sessionId);
  if (!session) return;

  const docCount = (session.documents || []).length;

  const modal = createModal(`
    <div class="modal-header modal-header--danger">
      <h3 class="modal-title">Delete Session</h3>
      <button class="modal-close" aria-label="Close"><i data-lucide="x"></i></button>
    </div>
    <div class="modal-body">
      <div class="delete-warning">
        <i data-lucide="alert-triangle"></i>
        <div>
          <p>Are you sure you want to delete <strong>${escHtml(session.name)}</strong>?</p>
          ${docCount > 0 ? `<p class="delete-warning-sub">This will also remove ${docCount} document record${docCount !== 1 ? 's' : ''}.</p>` : ''}
          <p class="delete-warning-sub">This action cannot be undone.</p>
        </div>
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn-secondary modal-cancel">Cancel</button>
      <button class="btn-danger" id="btn-delete-confirm">Delete Session</button>
    </div>`);

  reInitIcons();

  modal.querySelector('#btn-delete-confirm').addEventListener('click', () => {
    deleteSession(sessionId);
    closeModal(modal);

    if (window.location.hash === '#workspace') {
      refreshWorkspaceView();
    }
  });
}

// ─── SESSION DROPDOWN ────────────────────────────────────────────────────────

function openSessionMenu(anchorBtn, sessionId) {
  document.querySelectorAll('.session-dropdown').forEach(d => d.remove());

  const menu = document.createElement('div');
  menu.className = 'session-dropdown';

  menu.innerHTML = `
    <button class="dropdown-item" id="sdrop-rename"><i data-lucide="pencil"></i> Rename</button>
    <button class="dropdown-item dropdown-item--danger" id="sdrop-delete"><i data-lucide="trash-2"></i> Delete</button>`;

  const rect = anchorBtn.getBoundingClientRect();

  menu.style.top = (rect.bottom + window.scrollY + 4) + 'px';
  menu.style.left = Math.max(4, rect.left + window.scrollX - 110) + 'px';

  document.body.appendChild(menu);
  reInitIcons();

  menu.querySelector('#sdrop-rename').addEventListener('click', () => {
    menu.remove();
    openRenameModal(sessionId);
  });

  menu.querySelector('#sdrop-delete').addEventListener('click', () => {
    menu.remove();
    openDeleteSessionModal(sessionId);
  });

  setTimeout(() => {
    function dismissMenu(e) {
      if (!menu.contains(e.target)) {
        menu.remove();
        document.removeEventListener('click', dismissMenu);
      }
    }

    document.addEventListener('click', dismissMenu);
  }, 0);
}
// ─── ADD DOCUMENT MODAL ──────────────────────────────────────────────────────

function openAddDocumentModal(sessionId) {
  const modal = createModal(`
    <div class="modal-header">
      <h3 class="modal-title">Add Document</h3>
      <button class="modal-close" aria-label="Close"><i data-lucide="x"></i></button>
    </div>

    <div class="modal-body">
      <div class="metadata-notice">
        <i data-lucide="info"></i>
        <span>Your document will be uploaded to the backend for extraction and AI analysis.</span>
      </div>

      <div class="file-drop-zone" id="file-drop-zone">
        <i data-lucide="upload-cloud"></i>
        <div class="fdz-text">
          <span class="fdz-primary">Drag &amp; drop your file here</span>
          <span class="fdz-secondary">or <button type="button" class="text-link" id="fdz-browse-btn">click to browse</button></span>
          <span class="fdz-formats">PDF &bull; XLSX &bull; CSV</span>
        </div>
        <input type="file" id="file-input" accept=".pdf,.xlsx,.csv" style="display:none">
      </div>

      <div id="file-selected-info" class="file-selected-info" style="display:none">
        <i data-lucide="file-check"></i>
        <span id="file-selected-name"></span>
        <span id="file-selected-size" class="text-muted"></span>
        <button type="button" class="text-link" id="fdz-clear-btn">Remove</button>
      </div>

      <div class="form-error" id="file-error" style="display:none">Please select a file.</div>

      <div class="form-row">
        <div class="form-group form-col-2">
          <label class="form-label" for="doc-title">Title <span class="required">*</span></label>
          <input type="text" id="doc-title" class="form-input" placeholder="e.g. Apple 10-K FY2024" maxlength="200" autocomplete="off">
          <div class="form-error" id="title-error" style="display:none">Title is required.</div>
        </div>

        <div class="form-group form-col-2">
          <label class="form-label" for="doc-company">Company <span class="required">*</span></label>
          <input type="text" id="doc-company" class="form-input" placeholder="e.g. Apple Inc." maxlength="100" autocomplete="off">
          <div class="form-error" id="company-error" style="display:none">Company is required.</div>
        </div>
      </div>

      <div class="form-row">
        <div class="form-group form-col-2">
          <label class="form-label" for="doc-type">Document Type</label>
          <select id="doc-type" class="form-select">
            <option value="10-K">SEC 10-K</option>
            <option value="10-Q">SEC 10-Q</option>
            <option value="annual_report">Annual Report</option>
            <option value="earnings_transcript">Earnings Transcript</option>
            <option value="xlsx">Excel (XLSX)</option>
            <option value="csv">CSV</option>
            <option value="other">Other</option>
          </select>
        </div>

        <div class="form-group form-col-4">
          <label class="form-label" for="doc-year">Fiscal Year</label>
          <input type="text" id="doc-year" class="form-input" placeholder="2024" maxlength="4" autocomplete="off">
        </div>

        <div class="form-group form-col-4">
          <label class="form-label" for="doc-period">Period</label>
          <select id="doc-period" class="form-select">
            <option value="FY">FY</option>
            <option value="Q1">Q1</option>
            <option value="Q2">Q2</option>
            <option value="Q3">Q3</option>
            <option value="Q4">Q4</option>
          </select>
        </div>
      </div>

      <div class="form-group">
        <label class="form-label" for="doc-source">Source URL <span class="optional">(optional)</span></label>
        <input type="text" id="doc-source" class="form-input" placeholder="https://investor.apple.com/…" autocomplete="off">
      </div>

      <div class="form-group">
        <label class="form-label" for="doc-notes">Notes <span class="optional">(optional)</span></label>
        <textarea id="doc-notes" class="form-textarea" rows="2" placeholder="Any notes about this document…" maxlength="500"></textarea>
      </div>
    </div>

    <div class="modal-footer">
      <button class="btn-secondary modal-cancel">Cancel</button>
      <button class="btn-primary" id="btn-add-doc-submit">
        <i data-lucide="plus"></i> Add Document
      </button>
    </div>
  `);

  reInitIcons();

  let selectedFile = null;

  const dropZone = modal.querySelector('#file-drop-zone');
  const fileInput = modal.querySelector('#file-input');
  const browseBtn = modal.querySelector('#fdz-browse-btn');
  const clearBtn = modal.querySelector('#fdz-clear-btn');
  const fileInfo = modal.querySelector('#file-selected-info');
  const fileNameEl = modal.querySelector('#file-selected-name');
  const fileSizeEl = modal.querySelector('#file-selected-size');

  browseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });

  dropZone.addEventListener('click', () => fileInput.click());

  dropZone.addEventListener('dragover', e => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });

  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('drag-over');
  });

  dropZone.addEventListener('drop', e => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');

    const f = e.dataTransfer.files[0];
    if (f) handleFileSelect(f);
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) {
      handleFileSelect(fileInput.files[0]);
    }
  });

  clearBtn.addEventListener('click', () => {
    selectedFile = null;
    fileInput.value = '';
    fileInfo.style.display = 'none';
    dropZone.style.display = '';
  });

  function handleFileSelect(f) {
    const ext = f.name.split('.').pop().toLowerCase();

    if (!['pdf', 'xlsx', 'csv'].includes(ext)) {
      alert('Only PDF, XLSX and CSV files are supported.');
      fileInput.value = '';
      return;
    }

    selectedFile = f;
    fileNameEl.textContent = f.name;
    fileSizeEl.textContent = '(' + formatFileSize(f.size) + ')';
    fileInfo.style.display = 'flex';
    dropZone.style.display = 'none';

    modal.querySelector('#file-error').style.display = 'none';

    const typeMap = {
      pdf: '10-K',
      xlsx: 'xlsx',
      csv: 'csv'
    };

    modal.querySelector('#doc-type').value = typeMap[ext];
  }

  // ─── UPLOAD DOCUMENT TO FASTAPI ─────────────────────────────────────────

  modal.querySelector('#btn-add-doc-submit').addEventListener('click', async () => {
    const title = modal.querySelector('#doc-title').value.trim();
    const company = modal.querySelector('#doc-company').value.trim();
    const button = modal.querySelector('#btn-add-doc-submit');

    if (!selectedFile || !title || !company) {
      alert('Please select a file and enter title and company.');
      return;
    }

    button.disabled = true;
    button.textContent = 'Uploading and analysing...';

    try {
      const formData = new FormData();
      formData.append('file', selectedFile);

      const response = await fetch(
        'http://127.0.0.1:8000/api/documents/upload',
        {
          method: 'POST',
          body: formData
        }
      );

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.detail || 'Upload failed');
      }

      addDocument(sessionId, {
        title,
        company,
        documentType: modal.querySelector('#doc-type').value,
        fiscalYear: modal.querySelector('#doc-year').value.trim(),
        fiscalPeriod: modal.querySelector('#doc-period').value,
        fileName: selectedFile.name,
        fileSize: selectedFile.size,
        fileMimeType: selectedFile.type,
        source: modal.querySelector('#doc-source').value.trim(),
        notes: modal.querySelector('#doc-notes').value.trim(),

        analysis: result.analysis || '',
        evaluation: result.evaluation || null,
        evaluationStatus: result.evaluation_status || 'unknown',
        ragStatus: result.rag_status || 'unknown',
        indexedChunks: result.indexed_chunks || 0,
        retrievedChunks: result.retrieved_chunks || 0
      });

      closeModal(modal);

      alert(
        'Upload successful!\n' +
        'Extraction: Successful\n' +
        'AI Analysis: ' + result.analysis_status
      );

      refreshWorkspaceView();

      if (result.analysis) {
        console.log('MarketPulse AI Analysis:', result.analysis);
      }

    } catch (error) {
      alert('Error: ' + error.message);
      button.disabled = false;
      button.textContent = 'Add Document';
    }
  });
}
// ─── DELETE DOCUMENT CONFIRMATION ────────────────────────────────────────────

function openDeleteDocConfirm(sessionId, docId) {
  const docs = getDocuments(sessionId);
  const doc = docs.find(d => d.id === docId);
  if (!doc) return;

  const modal = createModal(`
    <div class="modal-header modal-header--danger">
      <h3 class="modal-title">Remove Document</h3>
      <button class="modal-close" aria-label="Close"><i data-lucide="x"></i></button>
    </div>
    <div class="modal-body">
      <div class="delete-warning">
        <i data-lucide="alert-triangle"></i>
        <div>
          <p>Remove <strong>${escHtml(doc.title)}</strong> from this session?</p>
          <p class="delete-warning-sub">File: ${escHtml(doc.fileName)}</p>
          <p class="delete-warning-sub">This cannot be undone.</p>
        </div>
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn-secondary modal-cancel">Cancel</button>
      <button class="btn-danger" id="btn-del-doc-confirm">Remove Document</button>
    </div>`);

  reInitIcons();

  modal.querySelector('#btn-del-doc-confirm').addEventListener('click', () => {
    deleteDocument(sessionId, docId);
    closeModal(modal);
    refreshWorkspaceView();
  });
}

// ─── PLACEHOLDER PAGES ───────────────────────────────────────────────────────

function comingSoonOverlay(title, desc, milestone) {
  return `<div class="coming-soon-overlay">
    <div class="cso-card">
      <div class="cso-icon"><i data-lucide="clock"></i></div>
      <h3 class="cso-title">${title}</h3>
      <p class="cso-desc">${desc}</p>
      <span class="cso-milestone">Available in ${milestone}</span>
    </div>
  </div>`;
}

function renderFinancialAnalysis() {
  setContent(`
    <div class="page-placeholder" style="position:relative">
      <div class="page-header">
        <h1 class="page-title">Financial Analysis</h1>
        <p class="page-subtitle">Agent-driven ratio analysis and income statement breakdown</p>
      </div>
      <div class="ph-metric-row">
        ${['Revenue', 'Gross Margin', 'Operating Income', 'Net Income', 'EPS', 'P/E Ratio'].map(m =>
    `<div class="ph-metric-card"><div class="ph-block ph-block-sm"></div><div class="ph-label">${m}</div></div>`).join('')}
      </div>
      <div class="ph-tabs">
        <span class="ph-tab ph-tab-active">Income Statement</span>
        <span class="ph-tab">Balance Sheet</span>
        <span class="ph-tab">Cash Flow</span>
      </div>
      <div class="ph-chart-area">
        <div class="ph-chart-block"><div class="ph-chart-label">Revenue Trend</div></div>
        <div class="ph-chart-block"><div class="ph-chart-label">Margin Analysis</div></div>
      </div>
      ${comingSoonOverlay('Financial Analysis', 'Powered by Financial Extraction Agent + Financial Analysis Agent', 'Milestone 3')}
    </div>`);
  reInitIcons();
}

function renderFinancialHealth() {
  setContent(`
    <div class="page-placeholder" style="position:relative">
      <div class="page-header">
        <h1 class="page-title">Financial Health</h1>
        <p class="page-subtitle">Balance sheet health, liquidity and solvency metrics</p>
      </div>
      <div class="ph-health-row">
        <div class="ph-health-gauge">
          <div class="gauge-circle"><span class="gauge-label">Health Score</span></div>
        </div>
        <div class="ph-ratio-grid">
          ${['Current Ratio', 'Quick Ratio', 'Debt/Equity', 'Interest Coverage', 'ROE', 'ROA'].map(r =>
    `<div class="ph-ratio-card"><div class="ph-block ph-block-sm"></div><div class="ph-label">${r}</div></div>`).join('')}
        </div>
      </div>
      ${comingSoonOverlay('Financial Health', 'Powered by Cash Flow Agent + Financial Analysis Agent', 'Milestone 3')}
    </div>`);
  reInitIcons();
}

function renderRiskIntelligence() {
  setContent(`
    <div class="page-placeholder" style="position:relative">
      <div class="page-header">
        <h1 class="page-title">Risk Intelligence</h1>
        <p class="page-subtitle">Risk factor extraction and flagged language analysis</p>
      </div>
      <div class="ph-risk-layout">
        <div class="ph-heatmap-area">
          <div class="ph-block" style="height:280px;border-radius:8px;"></div>
          <div class="ph-label" style="margin-top:8px">Risk Heatmap</div>
        </div>
        <div class="ph-risk-list">
          ${['Regulatory Risk', 'Market Risk', 'Operational Risk', 'Financial Risk', 'Litigation Risk'].map(r =>
    `<div class="ph-risk-item"><div class="ph-block ph-block-xs"></div><div class="ph-label">${r}</div></div>`).join('')}
        </div>
      </div>
      ${comingSoonOverlay('Risk Intelligence', 'Powered by Risk Assessment Agent', 'Milestone 4')}
    </div>`);
  reInitIcons();
}

function renderAIAgents() {
  const agentHTML = AGENT_ROSTER.map(a => `
    <div class="agent-card">
      <div class="agent-card-header" style="background:linear-gradient(135deg,${a.color}22,${a.color}11)">
        <div class="agent-card-icon" style="background:${a.color};color:#fff"><i data-lucide="${a.icon}"></i></div>
        <span class="badge-not-connected">Not Connected</span>
      </div>
      <div class="agent-card-body">
        <h3 class="agent-card-name">${a.name}</h3>
        <p class="agent-card-role">${a.role}</p>
        <div class="agent-card-io">
          <div class="agent-io-row"><span class="io-label">Inputs: </span><span class="io-value">${a.inputs}</span></div>
          <div class="agent-io-row"><span class="io-label">Outputs: </span><span class="io-value">${a.outputs}</span></div>
        </div>
      </div>
    </div>`).join('');

  setContent(`
    <div class="page-ai-agents">
      <div class="page-header">
        <h1 class="page-title">AI Agents</h1>
        <p class="page-subtitle">Seven specialised agents that will power MarketPulse analysis</p>
      </div>
      <div class="agents-notice">
        <i data-lucide="info"></i>
        <span>These agents will be connected to the Grok API in a future milestone. <strong>No analysis has been performed.</strong> This page shows the planned agent architecture.</span>
      </div>
      <div class="agents-grid">${agentHTML}</div>
    </div>`);
  reInitIcons();
}

function renderPeerComparison() {
  setContent(`
    <div class="page-placeholder" style="position:relative">
      <div class="page-header">
        <h1 class="page-title">Peer Comparison</h1>
        <p class="page-subtitle">Side-by-side company metric comparison</p>
      </div>
      <div class="ph-peer-selector">
        ${['Company A', 'Company B', 'Company C'].map(c =>
    `<div class="ph-company-pill"><div class="ph-block ph-block-xs"></div>${c}</div>`).join('<span class="ph-vs">vs</span>')}
        <button class="btn-ghost btn-sm" disabled>+ Add Company</button>
      </div>
      <div class="ph-block" style="height:360px;border-radius:8px;margin-top:24px;"></div>
      ${comingSoonOverlay('Peer Comparison', 'Compare metrics across companies side-by-side', 'Milestone 5')}
    </div>`);
  reInitIcons();
}

function renderReports() {
  setContent(`
    <div class="page-placeholder" style="position:relative">
      <div class="page-header">
        <h1 class="page-title">Reports</h1>
        <p class="page-subtitle">AI-generated research reports and export</p>
      </div>
      <div class="ph-reports-layout">
        <div class="ph-report-list">
          ${[1, 2, 3].map(() => `<div class="ph-report-row"><div class="ph-block ph-block-sm" style="flex:1"></div></div>`).join('')}
        </div>
        <div class="ph-report-viewer"><div class="ph-block" style="height:100%;border-radius:8px;"></div></div>
      </div>
      ${comingSoonOverlay('Reports', 'AI-generated financial research reports powered by all seven agents', 'Milestone 5')}
    </div>`);
  reInitIcons();
}

// ─── MODAL HELPERS ───────────────────────────────────────────────────────────

function createModal(bodyHTML) {
  document.querySelectorAll('.modal-overlay').forEach(m => m.remove());

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.innerHTML = `<div class="modal-card">${bodyHTML}</div>`;

  document.getElementById('modal-container').appendChild(overlay);

  reInitIcons();

  const closeBtn = overlay.querySelector('.modal-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => closeModal(overlay));
  }

  const cancelBtn = overlay.querySelector('.modal-cancel');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => closeModal(overlay));
  }

  overlay.addEventListener('click', e => {
    if (e.target === overlay) closeModal(overlay);
  });

  function escHandler(e) {
    if (e.key === 'Escape') {
      closeModal(overlay);
      document.removeEventListener('keydown', escHandler);
    }
  }

  document.addEventListener('keydown', escHandler);

  requestAnimationFrame(() => overlay.classList.add('modal-visible'));

  return overlay;
}

function closeModal(overlay) {
  overlay.classList.remove('modal-visible');
  setTimeout(() => overlay.remove(), 220);
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────

export function reInitIcons() {
  if (typeof lucide !== 'undefined') {
    lucide.createIcons();
  }
}

function escHtml(str) {
  if (!str) return '';

  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDate(iso) {
  if (!iso) return '—';

  try {
    const d = new Date(iso);

    return d.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
  } catch (e) {
    return '—';
  }
}

function capitalize(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function getFileIcon(mime) {
  if (!mime) return 'file';
  if (mime === 'application/pdf') return 'file-text';
  if (mime.includes('spreadsheet') || mime === 'text/csv') return 'table-2';
  if (mime.includes('wordprocessing')) return 'file-text';
  return 'file';
}

function getFileIconClass(mime) {
  if (!mime) return 'icon-file';
  if (mime === 'application/pdf') return 'icon-pdf';
  if (mime.includes('spreadsheet') || mime === 'text/csv') return 'icon-sheet';
  if (mime.includes('wordprocessing')) return 'icon-doc';
  return 'icon-file';
}

// ─── AGENT ROSTER ────────────────────────────────────────────────────────────

const AGENT_ROSTER = [
  {
    name: 'Chief Financial Intelligence Agent',
    role: 'Orchestrates all six specialist agents, synthesises their outputs into a final research report, and manages the full analysis workflow.',
    inputs: 'Session context, user query, all agent outputs',
    outputs: 'Consolidated research report, executive summary',
    icon: 'crown',
    color: '#155EEF'
  },
  {
    name: 'Document Intelligence Agent',
    role: 'Parses and classifies uploaded documents, extracts text chunks, and routes content to the appropriate specialist agents.',
    inputs: 'Raw PDF, XLSX, CSV files',
    outputs: 'Classified document type, structured text chunks',
    icon: 'file-search',
    color: '#7C3AED'
  },
  {
    name: 'Financial Extraction Agent',
    role: 'Extracts structured financial figures — revenue, EPS, margins, EBITDA — from document chunks and validates against XBRL tags.',
    inputs: 'Document chunks',
    outputs: 'Structured financial data tables',
    icon: 'database',
    color: '#059669'
  },
  {
    name: 'Financial Analysis Agent',
    role: 'Computes financial ratios, benchmarks metrics against industry standards, and identifies period-over-period trends.',
    inputs: 'Structured financial data',
    outputs: 'Ratio analysis, trend comparisons, benchmark flags',
    icon: 'trending-up',
    color: '#0891B2'
  },
  {
    name: 'Growth Analysis Agent',
    role: 'Identifies year-over-year and quarter-over-quarter growth rates, segment growth patterns, and guidance delta analysis.',
    inputs: 'Multi-period financial data, earnings transcripts',
    outputs: 'Growth rate tables, guidance comparison',
    icon: 'bar-chart-2',
    color: '#D97706'
  },
  {
    name: 'Risk Assessment Agent',
    role: 'Scans document text for risk language, litigation exposure, and regulatory mentions, then flags material risk factors with severity scores.',
    inputs: 'Full document text, 10-K Part I risk section',
    outputs: 'Risk heatmap, flagged phrases, severity scores',
    icon: 'shield-alert',
    color: '#DC2626'
  },
  {
    name: 'Cash Flow Agent',
    role: 'Analyses operating, investing, and financing cash flow statements, assessing liquidity, capital allocation, and free cash flow trends.',
    inputs: 'Cash flow statement data',
    outputs: 'FCF analysis, capital allocation breakdown, liquidity assessment',
    icon: 'arrow-left-right',
    color: '#0B4F6C'
  }
];