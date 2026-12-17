/** Check whether any persisted stream references an uploaded asset. */
export async function hasUploadStreamReference({ mode, database, streamsFile, readStreams, asset }) {
  const streams = mode === 'supabase'
    ? await database.from('streams').select('video_url,normalized_object_key')
      .then(({ data, error }) => {
        if (error) throw error;
        return data || [];
      })
    : readStreams();
  return streams.some((stream) => (
    stream.video_url === asset.url
    || stream.video_url === asset.source_url
    || stream.normalized_object_key === asset.normalized_object_key
  ));
}
