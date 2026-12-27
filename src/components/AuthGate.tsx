import { useState } from 'react';
import { signInWithGoogle } from '../lib/api.ts';

interface AuthGateProps {
  mode: 'firebase' | 'unconfigured';
}

export function AuthGate({ mode }: AuthGateProps) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handleSignIn = async () => {
    setError('');
    setBusy(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-canvas flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-lg bg-surface border border-line p-8 text-center">
        <div className="mx-auto mb-4 flex h-11 w-11 items-center justify-center rounded-md bg-brand-mark-bg text-brand-mark-ink text-lg font-bold">
          M
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-ink">
          Market<span className="text-brand-pulse">Pulse</span>
        </h1>
        <p className="mt-2 text-sm text-ink-secondary leading-relaxed">
          Sign in to access your research sessions, uploaded financial statements, comparisons, and generated reports.
        </p>

        {mode === 'firebase' ? (
          <button
            type="button"
            disabled={busy}
            onClick={handleSignIn}
            className="mt-6 w-full rounded-md bg-accent px-4 py-2.5 text-sm font-semibold text-white hover:bg-accent-hover disabled:opacity-60 cursor-pointer"
          >
            {busy ? 'Opening sign-in…' : 'Continue with Google'}
          </button>
        ) : (
          <p className="mt-6 rounded-md bg-warning-soft border border-warning-border px-4 py-3 text-xs text-warning">
            Authentication is not configured for this environment. Configure Firebase Auth to sign in.
          </p>
        )}

        {error && (
          <p role="alert" className="mt-4 text-xs font-medium text-danger">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
