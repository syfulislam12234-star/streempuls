import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
  User,
  signOut,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

// Ensure Firebase app instance is created only once
const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
export const auth = getAuth(app);

export const GMAIL_SCOPES = [
  'https://mail.google.com/',
  'https://www.googleapis.com/auth/gmail.addons.current.action.compose',
  'https://www.googleapis.com/auth/gmail.addons.current.message.action',
  'https://www.googleapis.com/auth/gmail.addons.current.message.metadata',
  'https://www.googleapis.com/auth/gmail.addons.current.message.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.insert',
  'https://www.googleapis.com/auth/gmail.labels',
  'https://www.googleapis.com/auth/gmail.metadata',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.settings.basic',
  'https://www.googleapis.com/auth/gmail.settings.sharing',
];
export const YOUTUBE_LIVE_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';

type GoogleOAuthCodeResponse = {
  code?: string;
  error?: string;
  error_description?: string;
};

type GoogleOAuthCodeClient = { requestCode: () => void };

type GoogleIdentityWindow = Window & {
  google?: {
    accounts?: {
      oauth2?: {
        initCodeClient: (options: {
          client_id: string;
          scope: string;
          ux_mode: 'popup';
          access_type: 'offline';
          prompt: 'consent';
          callback: (response: GoogleOAuthCodeResponse) => void;
          error_callback: (error: { type?: string; message?: string }) => void;
        }) => GoogleOAuthCodeClient;
      };
    };
  };
};

let googleIdentityServicesPromise: Promise<void> | null = null;

function loadGoogleIdentityServices(): Promise<void> {
  const browserWindow = window as GoogleIdentityWindow;
  if (browserWindow.google?.accounts?.oauth2) return Promise.resolve();
  if (googleIdentityServicesPromise) return googleIdentityServicesPromise;

  googleIdentityServicesPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      googleIdentityServicesPromise = null;
      reject(new Error('Google sign-in could not be loaded. Please try again.'));
    };
    document.head.appendChild(script);
  });
  return googleIdentityServicesPromise;
}

// Load ahead of the reconnect click; GIS popup windows must be opened from a user gesture.
void loadGoogleIdentityServices().catch(() => undefined);

const provider = new GoogleAuthProvider();
// Request all Workspace Gmail scopes configured for the project
GMAIL_SCOPES.forEach((scope) => provider.addScope(scope));
const youtubeProvider = new GoogleAuthProvider();
youtubeProvider.addScope(YOUTUBE_LIVE_SCOPE);
youtubeProvider.setCustomParameters({ prompt: 'consent', include_granted_scopes: 'true' });

// In-Memory Token Caching (Never persisted to localStorage/sessionStorage for security)
let cachedAccessToken: string | null = null;
let cachedYouTubeAccessToken: string | null = null;
let isSigningIn = false;

// Initialize auth state listener
export const initAuth = (
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void
) => {
  return onAuthStateChanged(auth, async (user: User | null) => {
    if (user) {
      if (cachedAccessToken) {
        if (onAuthSuccess) onAuthSuccess(user, cachedAccessToken);
      } else if (!isSigningIn) {
        cachedAccessToken = null;
        if (onAuthFailure) onAuthFailure();
      }
    } else {
      cachedAccessToken = null;
      if (onAuthFailure) onAuthFailure();
    }
  });
};

// Interactive Google Sign-In with popup
export const googleSignIn = async (): Promise<{ user: User; accessToken: string } | null> => {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Failed to retrieve access token from Google OAuth credential');
    }

    cachedAccessToken = credential.accessToken;
    return { user: result.user, accessToken: cachedAccessToken };
  } catch (error: any) {
    console.error('[Google Auth] Sign in error:', error);
    throw error;
  } finally {
    isSigningIn = false;
  }
};

export const getAccessToken = async (): Promise<string | null> => {
  return cachedAccessToken;
};

/** Request a Google OAuth access token with YouTube Data API write scope. */
export const googleYouTubeSignIn = async (): Promise<{ user: User; accessToken: string }> => {
  const result = await signInWithPopup(auth, youtubeProvider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  if (!credential?.accessToken) {
    throw new Error('YouTube authorization did not return an access token.');
  }
  cachedYouTubeAccessToken = credential.accessToken;
  return { user: result.user, accessToken: cachedYouTubeAccessToken };
};

export const getYouTubeAccessToken = async (): Promise<string | null> => cachedYouTubeAccessToken;

/** Cache the short-lived access token returned by the backend after secure code exchange. */
export const setYouTubeAccessToken = (accessToken: string): void => {
  cachedYouTubeAccessToken = accessToken;
};

/** Request an offline YouTube authorization code for secure server-side token exchange. */
export const googleYouTubeAuthorizationCode = async (): Promise<string> => {
  const clientId = import.meta.env?.VITE_GOOGLE_OAUTH_CLIENT_ID
    || (firebaseConfig as { oAuthClientId?: string }).oAuthClientId;
  if (!clientId) throw new Error('Google OAuth is not configured for YouTube reconnection.');

  await loadGoogleIdentityServices();
  const oauth2 = (window as GoogleIdentityWindow).google?.accounts?.oauth2;
  if (!oauth2) throw new Error('Google sign-in is unavailable. Please try again.');

  return new Promise<string>((resolve, reject) => {
    const client = oauth2.initCodeClient({
      client_id: clientId,
      scope: YOUTUBE_LIVE_SCOPE,
      ux_mode: 'popup',
      access_type: 'offline',
      prompt: 'consent',
      callback: (response) => {
        if (response.error || !response.code) {
          reject(new Error(response.error_description || response.error || 'YouTube authorization was not completed.'));
          return;
        }
        resolve(response.code);
      },
      error_callback: (error) => reject(new Error(error.message || 'Google authorization popup was closed.')),
    });
    client.requestCode();
  });
};

export const googleLogout = async () => {
  await signOut(auth);
  cachedAccessToken = null;
  cachedYouTubeAccessToken = null;
};
