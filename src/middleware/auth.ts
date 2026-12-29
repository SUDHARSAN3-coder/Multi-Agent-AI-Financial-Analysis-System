import type { Request, Response, NextFunction } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import {
  adminAuth,
  isFirebaseConfigured,
  isLocalDemoAuthEnabled,
} from '../lib/firebase-admin.ts';
import { getOrCreateUser, type DbUser } from '../db/users.ts';
import { redactDbError } from '../db/index.ts';

export interface AuthRequest extends Request {
  user?: DecodedIdToken;
  dbUser?: DbUser;
}

const LOCAL_DEMO_UID = 'local-demo-user';
const LOCAL_DEMO_EMAIL = 'demo@marketpulse.local';
const LOCAL_DEMO_NAME = 'Local Workspace';

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const authHeader = req.headers.authorization;

  if (!isFirebaseConfigured || !adminAuth) {
    if (!isLocalDemoAuthEnabled) {
      res.status(503).json({
        detail: 'Authentication service is not configured. Configure Firebase Auth before accessing protected routes.',
        error: 'Auth not configured',
      });
      return;
    }
    // Even in explicitly enabled local dev mode, reject callers supplying an Authorization header
    // because no Firebase verifier is available to validate it.
    if (authHeader) {
      res.status(401).json({
        detail: 'Unauthorized: Cannot validate bearer token when Firebase Auth is not configured.',
        error: 'Unauthorized: Unverifiable token',
      });
      return;
    }
    try {
      req.user = {
        uid: LOCAL_DEMO_UID,
        email: LOCAL_DEMO_EMAIL,
        name: LOCAL_DEMO_NAME,
      } as unknown as DecodedIdToken;
      req.dbUser = await getOrCreateUser(
        LOCAL_DEMO_UID,
        LOCAL_DEMO_EMAIL,
        LOCAL_DEMO_NAME,
        null,
      );
      next();
    } catch (error) {
      console.error('Failed to sync local demo user record:', redactDbError(error));
      res.status(503).json({ detail: 'Database service unavailable. Please try again later.' });
    }
    return;
  }
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ detail: 'Unauthorized: Sign in required.', error: 'Unauthorized: Missing token' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ detail: 'Unauthorized: Empty token.', error: 'Unauthorized: Empty token' });
    return;
  }

  let decoded: DecodedIdToken;
  try {
    decoded = await adminAuth.verifyIdToken(token);
  } catch (error) {
    console.error('Error verifying Firebase ID token:', redactDbError(error));
    res.status(401).json({ detail: 'Unauthorized: Invalid or expired token.', error: 'Unauthorized: Invalid token' });
    return;
  }

  try {
    req.user = decoded;
    req.dbUser = await getOrCreateUser(
      decoded.uid,
      decoded.email ?? '',
      typeof decoded.name === 'string' ? decoded.name : null,
      typeof decoded.picture === 'string' ? decoded.picture : null,
    );
    next();
  } catch (error) {
    console.error('Failed to sync authenticated user record:', redactDbError(error));
    res.status(503).json({ detail: 'Database service unavailable. Please try again later.' });
  }
};
