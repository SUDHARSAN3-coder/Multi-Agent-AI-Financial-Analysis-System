/* MarketPulse Firebase Auth Bridge (Google Sign-In via popup + automatic Bearer header injection) */
(function () {
  const nativeFetch = window.fetch.bind(window);
  let firebaseAuth = null;
  let googleProvider = null;
  let signInPopupFn = null;
  let signOutFn = null;
  let currentUser = null;
  let authReadyResolve = null;
  const authReady = new Promise((resolve) => {
    authReadyResolve = resolve;
  });

  const LEGACY_SESSION_KEYS = [
    'mp_sessions',
    'mp_sessions_v2',
    'marketpulse_sessions',
    'mp_active',
    'marketpulse_active_session',
    'mp_active_v2',
  ];
  const LAST_UID_KEY = 'mp_last_uid';

  function clearBrowserSessionCache() {
    try {
      for (const key of LEGACY_SESSION_KEYS) {
        window.localStorage.removeItem(key);
      }
    } catch {
      // Ignore storage access errors in restricted iframe contexts.
    }
    try {
      if (typeof sessions !== 'undefined') sessions = [];
      if (typeof activeId !== 'undefined') activeId = null;
      if (typeof currentExecution !== 'undefined') currentExecution = null;
      if (typeof yoyComparison !== 'undefined') yoyComparison = null;
      if (typeof comparisonResult !== 'undefined') comparisonResult = null;
      if (typeof comparisonHistory !== 'undefined') comparisonHistory = [];
    } catch {
      // Ignore if inline app globals are not initialized yet.
    }
  }

  function readStoredLastUid() {
    try {
      return window.localStorage.getItem(LAST_UID_KEY);
    } catch {
      return null;
    }
  }

  function writeStoredLastUid(uid) {
    try {
      if (uid) window.localStorage.setItem(LAST_UID_KEY, uid);
      else window.localStorage.removeItem(LAST_UID_KEY);
    } catch {
      // Ignore storage restrictions.
    }
  }

  function isProtectedApiUrl(input) {
    try {
      const raw = typeof input === 'string' ? input : input?.url || '';
      if (!raw) return false;
      const url = new URL(raw, window.location.origin);
      if (url.origin !== window.location.origin) return false;
      if (!url.pathname.startsWith('/api/')) return false;
      if (url.pathname === '/api/health' || url.pathname === '/api/auth/config') return false;
      return true;
    } catch {
      return false;
    }
  }

  async function fetchWithToken(input, init, forceRefresh) {
    const requestInit = init ? { ...init } : {};
    const headers = new Headers(requestInit.headers || (input instanceof Request ? input.headers : undefined));
    if (currentUser) {
      const token = await currentUser.getIdToken(Boolean(forceRefresh));
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
      }
    }
    requestInit.headers = headers;
    return nativeFetch(input, requestInit);
  }

  window.fetch = async function (input, init) {
    if (!isProtectedApiUrl(input)) {
      return nativeFetch(input, init);
    }
    await authReady;
    const cloneForRetry = input instanceof Request && !input.bodyUsed ? input.clone() : input;
    const response = await fetchWithToken(input, init, false);
    if (response.status === 401 && currentUser) {
      try {
        return await fetchWithToken(cloneForRetry, init, true);
      } catch (refreshErr) {
        console.warn('MarketPulse token refresh retry failed:', refreshErr);
      }
    }
    return response;
  };

  window.marketPulseAuth = {
    getUser: () => currentUser,
    waitUntilReady: () => authReady,
    getIdToken: async (forceRefresh = false) => (currentUser ? currentUser.getIdToken(Boolean(forceRefresh)) : null),
    clearBrowserSessionCache,
    signIn: async () => {
      if (!firebaseAuth || !signInPopupFn || !googleProvider) return;
      try {
        await signInPopupFn(firebaseAuth, googleProvider);
      } catch (err) {
        const msg = err?.message || 'Sign-in failed.';
        const errBox = document.getElementById('mpAuthError');
        if (errBox) {
          errBox.textContent = msg;
          errBox.style.display = 'block';
        }
      }
    },
    signOut: async () => {
      if (!firebaseAuth || !signOutFn) return;
      clearBrowserSessionCache();
      writeStoredLastUid(null);
      try {
        window.sessionStorage.removeItem(LAST_UID_KEY);
      } catch {
        // Ignore sessionStorage restrictions.
      }
      await signOutFn(firebaseAuth);
      window.location.reload();
    },
  };

  function updateProfileUi(user) {
    const profile = document.querySelector('.sidebar .profile');
    if (!profile) return;
    if (user) {
      const label = user.displayName || user.email || 'Signed in';
      const initial = (label.trim()[0] || 'U').toUpperCase();
      profile.innerHTML = '';
      const avatar = document.createElement('div');
      avatar.className = 'avatar';
      avatar.textContent = initial;
      const info = document.createElement('div');
      info.style.minWidth = '0';
      info.style.flex = '1';
      const nameEl = document.createElement('div');
      nameEl.style.cssText = 'font-size:12px;font-weight:600;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      nameEl.textContent = label;
      const subEl = document.createElement('small');
      subEl.style.cssText = 'display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      subEl.textContent = user.email || '';
      const signOutBtn = document.createElement('button');
      signOutBtn.type = 'button';
      signOutBtn.textContent = 'Sign out';
      signOutBtn.style.cssText = 'margin-top:4px;background:transparent;border:1px solid #ffffff30;color:#dce5f1;border-radius:6px;padding:2px 8px;font-size:10px;cursor:pointer';
      signOutBtn.addEventListener('click', () => window.marketPulseAuth.signOut());
      info.append(nameEl, subEl, signOutBtn);
      profile.append(avatar, info);
    }
  }

  function renderAuthGate(visible) {
    let gate = document.getElementById('mpAuthGate');
    if (!visible) {
      if (gate) gate.remove();
      return;
    }
    if (!gate) {
      gate = document.createElement('div');
      gate.id = 'mpAuthGate';
      gate.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(20,34,56,0.72);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:20px';
      gate.innerHTML = `
        <div style="width:min(420px,100%);background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:30px;box-shadow:0 24px 60px rgba(15,23,42,0.28);text-align:center;color:#182536">
          <div style="font-size:24px;font-weight:800;letter-spacing:-0.6px;margin-bottom:8px">◈ Market<span style="color:#4268e8">Pulse</span></div>
          <p style="font-size:13px;color:#64748b;margin:0 0 22px;line-height:1.5">Sign in with Google to access your persistent research sessions, uploaded financial documents, multi-agent analyses, and saved conversations.</p>
          <button id="mpGoogleSignInBtn" type="button" style="width:100%;background:#4268e8;color:#fff;border:0;border-radius:9px;padding:12px 16px;font-size:14px;font-weight:600;cursor:pointer">Continue with Google</button>
          <p id="mpAuthError" style="display:none;margin:12px 0 0;font-size:12px;color:#c34f5b"></p>
        </div>`;
      gate.querySelector('#mpGoogleSignInBtn').addEventListener('click', () => window.marketPulseAuth.signIn());
      document.body.appendChild(gate);
    }
  }

  async function init() {
    try {
      const res = await nativeFetch('/api/auth/config');
      if (!res.ok) throw new Error('Could not load auth configuration.');
      const config = await res.json();

      if (!config || config.configured === false || !config.apiKey || !config.projectId) {
        if (!config?.localDemoEnabled) {
          currentUser = null;
          renderAuthGate(true);
          const errBox = document.getElementById('mpAuthError');
          const signInBtn = document.getElementById('mpGoogleSignInBtn');
          if (signInBtn) signInBtn.style.display = 'none';
          if (errBox) {
            errBox.textContent = 'Authentication is not configured for this environment. Configure Firebase Auth to sign in.';
            errBox.style.display = 'block';
          }
          authReadyResolve();
          return;
        }
        currentUser = {
          uid: 'local-demo-user',
          email: 'Local Workspace',
          displayName: 'MarketPulse Workspace',
          getIdToken: async () => '',
        };
        const profile = document.querySelector('.sidebar .profile');
        if (profile) {
          profile.innerHTML = '';
          const avatar = document.createElement('div');
          avatar.className = 'avatar';
          avatar.textContent = 'MP';
          const info = document.createElement('div');
          info.style.minWidth = '0';
          info.style.flex = '1';
          const nameEl = document.createElement('div');
          nameEl.style.cssText = 'font-size:12px;font-weight:600;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
          nameEl.textContent = 'MarketPulse Workspace';
          const subEl = document.createElement('small');
          subEl.style.cssText = 'display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
          subEl.textContent = 'Local development mode';
          info.append(nameEl, subEl);
          profile.append(avatar, info);
        }
        renderAuthGate(false);
        authReadyResolve();
        window.dispatchEvent(new CustomEvent('marketpulse:signed-in', { detail: { uid: currentUser.uid, email: currentUser.email } }));
        return;
      }

      const [{ initializeApp, getApps, getApp }, authMod] = await Promise.all([
        import('https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js'),
        import('https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js'),
      ]);

      const app = getApps().length ? getApp() : initializeApp(config);
      firebaseAuth = authMod.getAuth(app);
      googleProvider = new authMod.GoogleAuthProvider();
      signInPopupFn = authMod.signInWithPopup;
      signOutFn = authMod.signOut;

      let initialResolved = false;
      authMod.onAuthStateChanged(firebaseAuth, (user) => {
        const wasSignedOut = !currentUser;
        const lastUid = readStoredLastUid();
        const nextUid = user?.uid || null;

        // Clear local cache whenever:
        // 1) signed out while a previous owner existed,
        // 2) a different user signs in (even across closed tabs!), OR
        // 3) a user signs in when local cache has NO verified owner (stale unowned legacy cache).
        if (!nextUid && lastUid) {
          clearBrowserSessionCache();
          writeStoredLastUid(null);
        } else if (nextUid && (!lastUid || lastUid !== nextUid)) {
          clearBrowserSessionCache();
          writeStoredLastUid(nextUid);
        } else if (!nextUid && !lastUid) {
          clearBrowserSessionCache();
        }

        currentUser = user;
        updateProfileUi(user);
        renderAuthGate(!user);
        if (!initialResolved) {
          initialResolved = true;
          authReadyResolve();
        }
        if (user && wasSignedOut) {
          window.dispatchEvent(new CustomEvent('marketpulse:signed-in', { detail: { uid: user.uid, email: user.email } }));
        }
      });
    } catch (err) {
      console.error('MarketPulse auth initialization failed:', err);
      authReadyResolve();
    }
  }

  init();
})();
