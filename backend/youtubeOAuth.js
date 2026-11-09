const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

/** Exchange an OAuth authorization code without exposing the client secret to the browser. */
export async function exchangeYouTubeAuthorizationCode({ code, clientId, clientSecret, fetchImpl = fetch }) {
  if (typeof code !== 'string' || !code.trim()) {
    const error = new Error('A Google authorization code is required.');
    error.status = 400;
    throw error;
  }
  if (!clientId || !clientSecret) {
    const error = new Error('Google OAuth server credentials are not configured.');
    error.status = 503;
    throw error;
  }

  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: 'postmessage',
    grant_type: 'authorization_code',
  });
  const response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  let tokenResponse;
  try { tokenResponse = await response.json(); } catch { tokenResponse = null; }
  if (!response.ok || !tokenResponse?.access_token) {
    const error = new Error('Google OAuth token exchange failed. Please reconnect and try again.');
    error.status = 502;
    throw error;
  }
  return tokenResponse;
}

/** Save YouTube credentials in the private Supabase token table, rotating refresh tokens when supplied. */
export async function persistYouTubeOAuthTokens({ database, userId, tokenResponse, now = new Date() }) {
  if (!database || typeof userId !== 'string' || !userId) {
    throw new Error('A verified user and Supabase database are required to save YouTube credentials.');
  }
  const { data: existing, error: lookupError } = await database
    .from('youtube_oauth_tokens')
    .select('refresh_token')
    .eq('user_id', userId)
    .maybeSingle();
  if (lookupError) {
    const error = new Error('Could not read the existing YouTube authorization. Apply the latest Supabase schema and try again.');
    error.status = 503;
    throw error;
  }

  const refreshToken = tokenResponse.refresh_token || existing?.refresh_token;
  if (!refreshToken) {
    const error = new Error('Google did not issue a refresh token. Revoke StreamPulse access in your Google Account, then reconnect.');
    error.status = 502;
    throw error;
  }

  const expiresAt = Number.isFinite(Number(tokenResponse.expires_in))
    ? new Date(now.getTime() + Number(tokenResponse.expires_in) * 1000).toISOString()
    : null;
  const { error: saveError } = await database.from('youtube_oauth_tokens').upsert({
    user_id: userId,
    access_token: tokenResponse.access_token,
    refresh_token: refreshToken,
    token_type: tokenResponse.token_type || 'Bearer',
    scope: tokenResponse.scope || 'https://www.googleapis.com/auth/youtube.force-ssl',
    expires_at: expiresAt,
    updated_at: now.toISOString(),
  }, { onConflict: 'user_id' });
  if (saveError) {
    const error = new Error('Could not save your YouTube authorization in Supabase.');
    error.status = 503;
    throw error;
  }

  return { accessToken: tokenResponse.access_token };
}
