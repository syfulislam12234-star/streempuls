import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const frontend = fs.readFileSync(new URL('../../src/components/CreateLiveStreamModal.tsx', import.meta.url), 'utf8');
const backend = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');

test('YouTube stream setup accepts a manually entered stream key without Google OAuth', () => {
  assert.match(frontend, /value=\{streamKey\}/);
  assert.match(frontend, /placeholder="Paste your stream key here"/);
  assert.doesNotMatch(frontend, /googleYouTubeSignIn|getYouTubeAccessToken|youtubeAccessToken/);
  assert.match(frontend, /Please enter your stream key before continuing/);
});

test('stream create and update routes do not call the YouTube Data API or token routes', () => {
  assert.doesNotMatch(backend, /syncYouTubeBroadcast|youtubeAccessToken|youtube\/connect|youtube-token/);
  assert.match(backend, /A stream key is required for this destination/);
});