const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';
const CATEGORY_IDS = Object.freeze({
  'Autos & Vehicles': '2',
  Comedy: '23',
  Education: '27',
  Entertainment: '24',
  'Film & Animation': '1',
  Gaming: '20',
  'Howto & Style': '26',
  Music: '10',
  'News & Politics': '25',
  'People & Blogs': '22',
  'Science & Technology': '28',
  Sports: '17',
  'Travel & Events': '19',
});

function validateScheduledStart(scheduledFor, now) {
  if (scheduledFor) {
    const scheduledDate = new Date(scheduledFor);
    if (!Number.isFinite(scheduledDate.getTime()) || scheduledDate.getTime() <= now.getTime()) {
      throw new Error('YouTube scheduled start time must be a valid future date.');
    }
    return scheduledDate.toISOString();
  }
  return new Date(now.getTime() + 60_000).toISOString();
}

function youtubeRequestError(status, body) {
  const message = typeof body?.error?.message === 'string'
    ? body.error.message.slice(0, 500)
    : 'YouTube rejected the broadcast request.';
  const error = new Error(`YouTube Live API request failed (${status}): ${message}`);
  error.status = status === 401 || status === 403 ? 403 : 502;
  error.code = status === 401 || status === 403 ? 'YOUTUBE_AUTHORIZATION_FAILED' : 'YOUTUBE_API_FAILED';
  return error;
}

async function callYouTube(accessToken, route, { method = 'GET', query = {}, body, fetchImpl = fetch } = {}) {
  const url = new URL(`${YOUTUBE_API_BASE}/${route}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  const response = await fetchImpl(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let responseBody;
  try { responseBody = await response.json(); } catch { responseBody = null; }
  if (!response.ok) throw youtubeRequestError(response.status, responseBody);
  return responseBody;
}

function normalizeMetadata({ title, description, category, visibility, audience, scheduledFor }, now) {
  const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 100) : '';
  if (!cleanTitle) throw new Error('A YouTube broadcast title is required.');
  return {
    title: cleanTitle,
    description: typeof description === 'string' ? description.slice(0, 5000) : '',
    categoryId: CATEGORY_IDS[category] || '24',
    scheduledStartTime: validateScheduledStart(scheduledFor, now),
    privacyStatus: ['public', 'private', 'unlisted'].includes(visibility) ? visibility : 'public',
    selfDeclaredMadeForKids: audience === 'made_for_kids',
  };
}

/**
 * Create/update the user's YouTube live broadcast, create its ingest stream when
 * needed, bind the resources, and return the matching RTMP ingest destination.
 */
export async function syncYouTubeBroadcast({
  accessToken,
  title,
  description,
  category,
  visibility,
  audience,
  scheduledFor,
  broadcastId,
  liveStreamId,
}, { fetchImpl = fetch, now = new Date() } = {}) {
  if (typeof accessToken !== 'string' || !accessToken.trim()) {
    const error = new Error('Connect your Google account with YouTube Live permissions to sync broadcast metadata.');
    error.status = 401;
    error.code = 'YOUTUBE_AUTHORIZATION_REQUIRED';
    throw error;
  }

  const metadata = normalizeMetadata({ title, description, category, visibility, audience, scheduledFor }, now);
  const streamResource = liveStreamId
    ? await callYouTube(accessToken, 'liveStreams', {
      query: { part: 'id,snippet,cdn', id: liveStreamId }, fetchImpl,
    }).then((response) => {
      const stream = (response.items || []).find((item) => item.id === liveStreamId);
      if (!stream) throw new Error('The saved YouTube live stream could not be found. Reconnect YouTube and try again.');
      return stream;
    })
    : await callYouTube(accessToken, 'liveStreams', {
      method: 'POST',
      query: { part: 'snippet,cdn,contentDetails' },
      body: {
        snippet: { title: metadata.title, description: metadata.description },
        cdn: { ingestionType: 'rtmp', frameRate: 'variable', resolution: 'variable' },
        contentDetails: { isReusable: false },
      },
      fetchImpl,
    });

  if (!streamResource?.id || !streamResource.cdn?.ingestionInfo?.ingestionAddress
    || !streamResource.cdn?.ingestionInfo?.streamName) {
    throw new Error('YouTube did not return a usable live stream ingest destination.');
  }

  const snippet = {
    title: metadata.title,
    description: metadata.description,
    scheduledStartTime: metadata.scheduledStartTime,
    categoryId: metadata.categoryId,
  };
  const broadcastResource = broadcastId
    ? await callYouTube(accessToken, 'liveBroadcasts', {
      method: 'PUT',
      query: { part: 'id,snippet,status,contentDetails' },
      body: {
        id: broadcastId,
        snippet,
        status: { privacyStatus: metadata.privacyStatus, selfDeclaredMadeForKids: metadata.selfDeclaredMadeForKids },
      },
      fetchImpl,
    })
    : await callYouTube(accessToken, 'liveBroadcasts', {
      method: 'POST',
      query: { part: 'snippet,status,contentDetails' },
      body: {
        snippet,
        status: { privacyStatus: metadata.privacyStatus, selfDeclaredMadeForKids: metadata.selfDeclaredMadeForKids },
        contentDetails: { enableAutoStart: true, enableAutoStop: false },
      },
      fetchImpl,
    });

  if (!broadcastResource?.id) throw new Error('YouTube did not return a live broadcast ID.');

  await callYouTube(accessToken, 'liveBroadcasts/bind', {
    method: 'POST',
    query: { id: broadcastResource.id, part: 'id,contentDetails', streamId: streamResource.id },
    fetchImpl,
  });

  // Category is a video resource property in YouTube Data API; the categoryId
  // is also included in the live broadcast snippet for clients that support it.
  await callYouTube(accessToken, 'videos', {
    method: 'PUT',
    query: { part: 'snippet' },
    body: {
      id: broadcastResource.id,
      snippet: {
        title: metadata.title,
        description: metadata.description,
        categoryId: metadata.categoryId,
      },
    },
    fetchImpl,
  });

  return {
    youtube_broadcast_id: broadcastResource.id,
    youtube_live_stream_id: streamResource.id,
    rtmp_server_url: streamResource.cdn.ingestionInfo.ingestionAddress,
    stream_key: streamResource.cdn.ingestionInfo.streamName,
  };
}
