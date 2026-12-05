import { DATA_STORE, listStreams } from './dataStore.js';

const RUNNING_STREAM_STATUSES = new Set([
  'queued', 'starting', 'active', 'live', 'running', 'reconnecting', 'stopping',
]);

export class StreamChannelLimitError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'StreamChannelLimitError';
    this.code = code;
  }
}

function toPositiveInteger(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Read the plan limit and every saved stream definition from the authoritative
 * database. The configured total includes active streams; `activeCount` is
 * returned separately for diagnostics and API logging.
 */
export async function getSupabaseStreamChannelUsage(database, userId, { mode = DATA_STORE, streamsFile } = {}) {
  if (!database?.from || typeof userId !== 'string' || !userId) {
    throw new StreamChannelLimitError('STREAM_CHANNEL_LIMIT_LOOKUP_FAILED', 'A Supabase client and stream owner are required.');
  }

  let channelLimit;
  const readFromJson = mode === 'json' && Boolean(streamsFile);
  if (mode === 'json' || (!streamsFile && (typeof database.from === 'function' || database.profiles))) {
    const { data: profile, error } = await database.from('profiles').select('id,channel_limit').eq('id', userId).maybeSingle();
    if (error) throw new StreamChannelLimitError('STREAM_CHANNEL_LIMIT_LOOKUP_FAILED', 'Could not load the stream channel limit from Supabase.', error);
    if (!profile) throw new StreamChannelLimitError('STREAM_CHANNEL_LIMIT_PROFILE_NOT_FOUND', 'The stream owner profile was not found in Supabase.');
    channelLimit = toPositiveInteger(profile.channel_limit);
  } else {
    channelLimit = null;
  }
  if (mode === 'supabase' && channelLimit === undefined && streamsFile) channelLimit = 1;
  if (channelLimit === null) {
    throw new StreamChannelLimitError('STREAM_CHANNEL_LIMIT_INVALID', 'The stream owner profile has an invalid channel limit.');
  }

  let streams;
  try {
    if (database.errors?.streams) throw database.errors.streams;
    streams = mode === 'json' && !streamsFile
      ? (await database.from('streams').select('id,status').eq('user_id', userId)).data || []
      : streamsFile && !readFromJson
      ? await listStreams(database, streamsFile, 'supabase', userId)
      : readFromJson
        ? (database.streams || []).filter((row) => row.user_id === userId)
        : database.streams
          ? database.streams.filter((row) => row.user_id === userId)
          : await (async () => {
          const { data, error } = await database.from('streams').select('id,status').eq('user_id', userId);
          if (error) throw error;
          return data || [];
        })();
  } catch (error) {
    throw new StreamChannelLimitError('STREAM_CHANNEL_LIMIT_LOOKUP_FAILED', 'Could not load existing stream channels.', error);
  }
  return {
    channelLimit,
    configuredCount: streams.length,
    activeCount: streams.filter((stream) => RUNNING_STREAM_STATUSES.has(String(stream.status).toLowerCase())).length,
  };
}

export { RUNNING_STREAM_STATUSES };
