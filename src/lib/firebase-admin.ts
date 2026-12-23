import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.resolve(__dirname, '../../firebase-applet-config.json');

interface FirebaseAppletConfig {
  projectId?: string;
  appId?: string;
  apiKey?: string;
  authDomain?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
  oAuthClientId?: string;
  recaptchaSiteKey?: string;
}

let firebaseConfig: FirebaseAppletConfig | null = null;
if (fs.existsSync(configPath)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as FirebaseAppletConfig;
    if (parsed && parsed.projectId && parsed.apiKey) {
      firebaseConfig = parsed;
    }
  } catch (err) {
    console.warn('[AI Studio] Could not parse firebase-applet-config.json — running without Firebase Auth:', err);
  }
} else if (process.env['NODE_ENV'] === 'production' || process.env['ALLOW_LOCAL_DEMO_AUTH'] !== 'true') {
  console.warn('[AI Studio] firebase-applet-config.json not found — Firebase Auth disabled (protected routes fail closed).');
} else {
  console.warn('[AI Studio] firebase-applet-config.json not found — local development workspace mode enabled (ALLOW_LOCAL_DEMO_AUTH=true).');
}

export const isFirebaseConfigured = Boolean(firebaseConfig);
export const isProduction = process.env['NODE_ENV'] === 'production';
export const isLocalDemoAuthEnabled =
  !isFirebaseConfigured &&
  !isProduction &&
  process.env['ALLOW_LOCAL_DEMO_AUTH'] === 'true';

let adminAuthInstance: Auth | null = null;
if (firebaseConfig) {
  const adminApp = getApps().length
    ? getApp()
    : initializeApp({
        projectId: firebaseConfig.projectId,
      });
  adminAuthInstance = getAuth(adminApp);
}

export const adminAuth = adminAuthInstance;

export const publicFirebaseConfig = firebaseConfig
  ? {
      configured: true,
      localDemoEnabled: false,
      projectId: firebaseConfig.projectId,
      appId: firebaseConfig.appId,
      apiKey: firebaseConfig.apiKey,
      authDomain: firebaseConfig.authDomain,
      storageBucket: firebaseConfig.storageBucket,
      messagingSenderId: firebaseConfig.messagingSenderId,
      measurementId: firebaseConfig.measurementId || '',
      oAuthClientId: firebaseConfig.oAuthClientId || '',
      recaptchaSiteKey: firebaseConfig.recaptchaSiteKey || '',
    }
  : {
      configured: false,
      localDemoEnabled: isLocalDemoAuthEnabled,
    };
