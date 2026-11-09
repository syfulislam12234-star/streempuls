import assert from 'node:assert/strict';
import test from 'node:test';
import { exchangeYouTubeAuthorizationCode, persistYouTubeOAuthTokens } from '../youtubeOAuth.js';

function mockDatabase(existingRefreshToken = null) {
  const state = { stored: null };
  return {
    state,
    from(table) {
      assert.equal(table, 'youtube_oauth_tokens');
      return {
        select() {
          return {
            eq() {
              return { maybeSingle: async () => ({ data: existingRefreshToken ? { refresh_token: existingRefreshToken } : null, error: null }) };
            },
          };
        },
        async upsert(row, options) {
          state.stored = { row, options };
          return { error: null };
        },
      };
    },
  };
}

test('exchanges an authorization code using the offline popup redirect URI', async () => {
  let request;
  const tokens = await exchangeYouTubeAuthorizationCode({
    code: 'oauth-code',
    clientId: 'client-id',
    clientSecret: 'client-secret',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({ access_token: 'access-new', refresh_token: 'refresh-new', scope: 'https://www.googleapis.com/auth/youtube.force-ssl' }) };
    },
  });

  assert.equal(request.url, 'https://oauth2.googleapis.com/token');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.body.get('code'), 'oauth-code');
  assert.equal(request.options.body.get('redirect_uri'), 'postmessage');
  assert.equal(tokens.refresh_token, 'refresh-new');
});

test('upserts newly issued access and refresh tokens for the authenticated user', async () => {
  const database = mockDatabase('refresh-old');
  const saved = await persistYouTubeOAuthTokens({
    database,
    userId: 'profile-123',
    tokenResponse: {
      access_token: 'access-new',
      refresh_token: 'refresh-new',
      expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/youtube.force-ssl',
    },
    now: new Date('2030-01-01T00:00:00.000Z'),
  });

  assert.deepEqual(saved, { accessToken: 'access-new' });
  assert.equal(database.state.stored.row.user_id, 'profile-123');
  assert.equal(database.state.stored.row.access_token, 'access-new');
  assert.equal(database.state.stored.row.refresh_token, 'refresh-new');
  assert.equal(database.state.stored.options.onConflict, 'user_id');
  assert.equal(database.state.stored.row.expires_at, '2030-01-01T01:00:00.000Z');
});

test('preserves an existing refresh token when Google omits a replacement', async () => {
  const database = mockDatabase('refresh-existing');
  await persistYouTubeOAuthTokens({
    database,
    userId: 'profile-123',
    tokenResponse: { access_token: 'access-new', scope: 'https://www.googleapis.com/auth/youtube.force-ssl' },
  });
  assert.equal(database.state.stored.row.refresh_token, 'refresh-existing');
});

test('does not persist credentials if no refresh token is available', async () => {
  const database = mockDatabase();
  await assert.rejects(
    persistYouTubeOAuthTokens({ database, userId: 'profile-123', tokenResponse: { access_token: 'access-new' } }),
    /did not issue a refresh token/,
  );
  assert.equal(database.state.stored, null);
});
