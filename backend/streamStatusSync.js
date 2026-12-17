const RUNTIME_STATUS_FIELDS = Object.freeze([
  'status',
  'ffmpeg_pid',
  'worker_node_id',
  'last_heartbeat',
  'uptime_seconds',
  'current_bitrate_kbps',
  'fps',
  'cpu_usage_pct',
  'mem_usage_mb',
  'last_error',
  'last_started_at',
  'last_stopped_at',
  'updated_at',
]);

/** Merge authoritative worker runtime state into the API's local stream cache. */
export function mergeStreamRuntimeState(streams, databaseRows) {
  const rowsById = new Map((Array.isArray(databaseRows) ? databaseRows : []).map((row) => [row.id, row]));
  let changed = false;
  const mergedStreams = (Array.isArray(streams) ? streams : []).map((stream) => {
    const row = rowsById.get(stream.id);
    if (!row || row.user_id !== stream.user_id) return stream;
    const updates = {};
    for (const field of RUNTIME_STATUS_FIELDS) {
      if (Object.hasOwn(row, field) && row[field] !== stream[field]) updates[field] = row[field];
    }
    if (Object.keys(updates).length === 0) return stream;
    changed = true;
    return { ...stream, ...updates };
  });
  return { streams: mergedStreams, changed };
}
