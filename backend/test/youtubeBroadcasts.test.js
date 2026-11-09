import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { syncYouTubeBroadcast } from '../youtubeBroadcasts.js';

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

test('frontend YouTube OAuth flow requests the YouTube Data API write scope', () => {
  const authSource = fs.readFileSync(new URL('../../src/services/googleAuth.ts', import.meta.url), 'utf8');
  assert.match(authSource, /YOUTUBE_LIVE_SCOPE\s*=\s*'https:\/\/www\.googleapis\.com\/auth\/youtube\.force-ssl'/);
  assert.match(authSource, /youtubeProvider\.addScope\(YOUTUBE_LIVE_SCOPE\)/);
  assert.match(authSource, /googleYouTubeSignIn/);
});

test('creates YouTube ingest stream and metadata broadcast, binds them, and applies category', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    const parsedUrl = new URL(url);
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ url: parsedUrl, options, body });
    if (parsedUrl.pathname.endsWith('/liveStreams')) {
      return jsonResponse({
        id: 'yt-live-stream-123',
        cdn: { ingestionInfo: { ingestionAddress: 'rtmp://a.rtmp.youtube.com/live2', streamName: 'generated-youtube-stream-key' } },
      });
    }
    if (parsedUrl.pathname.endsWith('/liveBroadcasts')) return jsonResponse({ id: 'yt-broadcast-123' });
    if (parsedUrl.pathname.endsWith('/liveBroadcasts/bind')) return jsonResponse({ id: 'yt-broadcast-123' });
    if (parsedUrl.pathname.endsWith('/videos')) return jsonResponse({ id: 'yt-broadcast-123' });
    throw new Error(`Unexpected API request: ${url}`);
  };

  const result = await syncYouTubeBroadcast({
    accessToken: 'mock-youtube-token',
    title: 'User supplied title',
    description: 'User supplied description',
    category: 'Gaming',
    visibility: 'unlisted',
    audience: 'not_for_kids',
    scheduledFor: '2035-05-06T12:30:00.000Z',
  }, { fetchImpl, now: new Date('2035-05-06T12:00:00.000Z') });

  assert.deepEqual(result, {
    youtube_broadcast_id: 'yt-broadcast-123',
    youtube_live_stream_id: 'yt-live-stream-123',
    rtmp_server_url: 'rtmp://a.rtmp.youtube.com/live2',
    stream_key: 'generated-youtube-stream-key',
  });

  const createStream = requests.find((request) => request.url.pathname.endsWith('/liveStreams'));
  assert.equal(createStream.options.method, 'POST');
  assert.equal(createStream.body.cdn.ingestionType, 'rtmp');

  const createBroadcast = requests.find((request) => request.url.pathname.endsWith('/liveBroadcasts'));
  assert.equal(createBroadcast.options.method, 'POST');
  assert.equal(createBroadcast.body.snippet.title, 'User supplied title');
  assert.equal(createBroadcast.body.snippet.description, 'User supplied description');
  assert.equal(createBroadcast.body.snippet.categoryId, '20');
  assert.equal(createBroadcast.body.snippet.scheduledStartTime, '2035-05-06T12:30:00.000Z');
  assert.equal(createBroadcast.body.contentDetails.enableAutoStart, true);
  assert.equal(createBroadcast.body.status.privacyStatus, 'unlisted');

  const bind = requests.find((request) => request.url.pathname.endsWith('/liveBroadcasts/bind'));
  assert.equal(bind.url.searchParams.get('id'), 'yt-broadcast-123');
  assert.equal(bind.url.searchParams.get('streamId'), 'yt-live-stream-123');
  assert.equal(bind.options.method, 'POST');

  const updateVideo = requests.find((request) => request.url.pathname.endsWith('/videos'));
  assert.equal(updateVideo.options.method, 'PUT');
  assert.deepEqual(updateVideo.body.snippet, {
    title: 'User supplied title',
    description: 'User supplied description',
    categoryId: '20',
  });
  assert.equal(requests.every((request) => request.options.headers.Authorization === 'Bearer mock-youtube-token'), true);
});

test('updates an existing broadcast and binds it to its saved YouTube liveStream', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ parsed, options, body });
    if (parsed.pathname.endsWith('/liveStreams')) {
      assert.equal(parsed.searchParams.get('id'), 'saved-stream-id');
      return jsonResponse({ items: [{
        id: 'saved-stream-id',
        cdn: { ingestionInfo: { ingestionAddress: 'rtmp://ingest.youtube.test/live', streamName: 'saved-key' } },
      }] });
    }
    if (parsed.pathname.endsWith('/liveBroadcasts')) return jsonResponse({ id: 'saved-broadcast-id' });
    if (parsed.pathname.endsWith('/liveBroadcasts/bind')) return jsonResponse({});
    if (parsed.pathname.endsWith('/videos')) return jsonResponse({ id: 'saved-broadcast-id' });
    throw new Error(`Unexpected API request: ${url}`);
  };

  const result = await syncYouTubeBroadcast({
    accessToken: 'token',
    title: 'Updated title',
    description: 'Updated description',
    category: 'Entertainment',
    visibility: 'public',
    broadcastId: 'saved-broadcast-id',
    liveStreamId: 'saved-stream-id',
  }, { fetchImpl, now: new Date('2035-05-06T12:00:00.000Z') });

  const updateBroadcast = requests.find((request) => request.parsed.pathname.endsWith('/liveBroadcasts'));
  assert.equal(updateBroadcast.options.method, 'PUT');
  assert.equal(updateBroadcast.body.id, 'saved-broadcast-id');
  assert.equal(updateBroadcast.body.snippet.categoryId, '24');
  assert.equal(updateBroadcast.body.snippet.scheduledStartTime, '2035-05-06T12:01:00.000Z');
  const bind = requests.find((request) => request.parsed.pathname.endsWith('/liveBroadcasts/bind'));
  assert.equal(bind.parsed.searchParams.get('streamId'), 'saved-stream-id');
  assert.equal(result.youtube_broadcast_id, 'saved-broadcast-id');
});

test('requires a scoped Google OAuth access token and reports YouTube API authorization failures', async () => {
  await assert.rejects(syncYouTubeBroadcast({ title: 'Missing token' }), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.code, 'YOUTUBE_AUTHORIZATION_REQUIRED');
    return true;
  });

  await assert.rejects(syncYouTubeBroadcast({
    accessToken: 'token',
    title: 'Unauthorized',
    category: 'Gaming',
  }, {
    fetchImpl: async () => jsonResponse({ error: { message: 'Insufficient Permission' } }, { ok: false, status: 403 }),
  }), (error) => {
    assert.equal(error.status, 403);
    assert.match(error.message, /Insufficient Permission/);
    return true;
  });
});
