import type { FirebaseOptions } from 'firebase/app';
import legacyConfig from '../../firebase-applet-config.json';

interface LegacyFirebaseConfig {
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  measurementId?: string;
  firestoreDatabaseId?: string;
  oAuthClientId?: string;
  recaptchaSiteKey?: string;
}

const legacy = legacyConfig as LegacyFirebaseConfig;
const env = import.meta.env;

function configuredValue(value: string | undefined, fallback: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || fallback?.trim() || undefined;
}

/** Firebase web configuration is public client configuration, never a secret. */
export const firebaseConfig: FirebaseOptions = {
  apiKey: configuredValue(env.VITE_FIREBASE_API_KEY, legacy.apiKey),
  authDomain: configuredValue(env.VITE_FIREBASE_AUTH_DOMAIN, legacy.authDomain),
  projectId: configuredValue(env.VITE_FIREBASE_PROJECT_ID, legacy.projectId),
  storageBucket: configuredValue(env.VITE_FIREBASE_STORAGE_BUCKET, legacy.storageBucket),
  messagingSenderId: configuredValue(env.VITE_FIREBASE_MESSAGING_SENDER_ID, legacy.messagingSenderId),
  appId: configuredValue(env.VITE_FIREBASE_APP_ID, legacy.appId),
  measurementId: configuredValue(env.VITE_FIREBASE_MEASUREMENT_ID, legacy.measurementId),
};

export const firebaseFirestoreDatabaseId = configuredValue(
  env.VITE_FIREBASE_FIRESTORE_DATABASE_ID,
  legacy.firestoreDatabaseId,
);

export const firebaseOAuthClientId = configuredValue(
  env.VITE_FIREBASE_OAUTH_CLIENT_ID || env.VITE_GOOGLE_OAUTH_CLIENT_ID,
  legacy.oAuthClientId,
);

export const firebaseRecaptchaSiteKey = configuredValue(
  env.VITE_FIREBASE_RECAPTCHA_SITE_KEY,
  legacy.recaptchaSiteKey,
);
