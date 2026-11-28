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
export async function getSupabaseStreamChannelUsage(database, userId) {
  if (!database?.from || typeof userId !== 'string' || !userId) {
    throw new StreamChannelLimitError('STREAM_CHANNEL_LIMIT_LOOKUP_FAILED', 'A Supabase client and stream owner are required.');
  }

  const { data: profile, error: profileError } = await database
    .from('profiles')
    .select('id,channel_limit')
    .eq('id', userId)
    .maybeSingle();
  if (profileError) {
    throw new StreamChannelLimitError(
      'STREAM_CHANNEL_LIMIT_LOOKUP_FAILED',
      'Could not load the stream channel limit from Supabase.',
      profileError,
    );
  }
  if (!profile) {
    throw new StreamChannelLimitError('STREAM_CHANNEL_LIMIT_PROFILE_NOT_FOUND', 'The stream owner profile was not found in Supabase.');
  }

  const channelLimit = toPositiveInteger(profile.channel_limit);
  if (channelLimit === null) {
    throw new StreamChannelLimitError('STREAM_CHANNEL_LIMIT_INVALID', 'The stream owner profile has an invalid channel limit.');
  }

  const { data: rows, error: streamsError } = await database
    .from('streams')
    .select('id,status')
    .eq('user_id', userId);
  if (streamsError) {
    throw new StreamChannelLimitError(
      'STREAM_CHANNEL_LIMIT_LOOKUP_FAILED',
      'Could not load existing stream channels from Supabase.',
      streamsError,
    );
  }

  const streams = Array.isArray(rows) ? rows : [];
  return {
    channelLimit,
    configuredCount: streams.length,
    activeCount: streams.filter((stream) => RUNNING_STREAM_STATUSES.has(String(stream.status).toLowerCase())).length,
  };
}

export { RUNNING_STREAM_STATUSES };
