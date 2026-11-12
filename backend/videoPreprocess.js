import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

// Keep the output at 60 fps so a 120-frame GOP is the YouTube-recommended
// two seconds. This work is deliberately performed before a stream is live.
export const YOUTUBE_GOP_FRAMES = 120;
export const YOUTUBE_OUTPUT_FPS = 60;
export const UPLOAD_PREPROCESS_PROFILE = 'youtube-stream-copy-v1';
export const DIRECT_STREAM_COPY_PROFILE = 'direct-stream-copy-v1';

/** A source has one durable queue identity across API and worker restarts. */
export function getVideoPreprocessJobId(sourceKey) {
  return `video-preprocess-${createHash('sha256').update(String(sourceKey)).digest('hex')}`;
}

/**
 * Build the only FFmpeg command permitted to encode uploaded source media.
 * Live workers must never use this command: they copy video and encode audio
 * to AAC for RTMP/FLV compatibility.
 */
export function buildUploadPreprocessArgs(inputPath, outputPath) {
  return [
    '-hide_banner',
    '-y',
    '-i', inputPath,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-map_metadata', '0',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-pix_fmt', 'yuv420p',
    // H.264 requires even dimensions for yuv420p. Do this once here rather
    // than applying a filter during the live broadcast.
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-r', String(YOUTUBE_OUTPUT_FPS),
    '-g', String(YOUTUBE_GOP_FRAMES),
    '-keyint_min', String(YOUTUBE_GOP_FRAMES),
    // Force a keyframe exactly every 2 seconds. This is time-based, so it
    // holds regardless of the source frame rate. Scene-cut detection is
    // disabled so the GOP stays locked at two seconds.
    '-force_key_frames', 'expr:gte(t,n_forced*2)',
    '-sc_threshold', '0',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-ac', '2',
    '-movflags', '+faststart',
    '-f', 'mp4',
    outputPath,
  ];
}

export function runUploadPreprocess(inputPath, outputPath, { onStderr } = {}) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    let child;
    try {
      child = spawn('ffmpeg', buildUploadPreprocessArgs(inputPath, outputPath), {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch {
      reject(new Error('Upload video preprocessing could not start.'));
      return;
    }

    child.stderr?.on('data', (chunk) => {
      const line = chunk.toString();
      stderr = (stderr + line).slice(-16 * 1024);
      try { onStderr?.(line); } catch {}
    });
    child.on('error', () => reject(new Error('Upload video preprocessing could not start.')));
    child.on('close', (code) => {
      if (code === 0) return resolve();
      // Do not expose FFmpeg's input paths or arbitrary media metadata.
      const reason = /No such file or directory/i.test(stderr)
        ? 'The uploaded video could not be read.'
        : 'FFmpeg could not prepare the uploaded video.';
      reject(new Error(reason));
    });
  });
}

/** Validate the profile before declaring an asset safe for live stream copy. */
export function validatePreprocessedVideo(metadata) {
  if (!metadata || metadata.codecName !== 'h264') return 'video-codec-not-h264';
  if (metadata.pixFmt !== 'yuv420p') return 'pixel-format-not-yuv420p';
  const [numerator, denominator] = String(metadata.rFrameRate || '').split('/').map(Number);
  const fps = denominator ? numerator / denominator : Number(metadata.rFrameRate);
  if (!Number.isFinite(fps) || Math.abs(fps - YOUTUBE_OUTPUT_FPS) > 0.01) return 'frame-rate-not-60-fps';
  if (!Number.isFinite(metadata.keyframeIntervalSeconds)
    || metadata.keyframeIntervalSeconds < 1.8 || metadata.keyframeIntervalSeconds > 2.2) {
    return 'keyframe-interval-not-two-seconds';
  }
  if (metadata.audioCodec !== 'aac') return 'audio-codec-not-aac';
  if (metadata.audioSampleRate !== 44100) return 'audio-sample-rate-not-44100-hz';
  if (metadata.audioChannels !== 2) return 'audio-not-stereo';
  return null;
}
