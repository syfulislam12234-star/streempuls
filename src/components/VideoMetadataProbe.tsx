import React from 'react';

export type VideoOrientation = 'landscape' | 'portrait';

interface VideoMetadataProbeProps {
  src: string;
  onOrientation: (src: string, orientation: VideoOrientation | null) => void;
}

/** Reads only browser media metadata; it never plays or visibly renders the video. */
export const VideoMetadataProbe: React.FC<VideoMetadataProbeProps> = ({ src, onOrientation }) => {
  const videoRef = React.useRef<HTMLVideoElement>(null);

  React.useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let settled = false;
    const finish = (orientation: VideoOrientation | null) => {
      if (settled) return;
      settled = true;
      onOrientation(src, orientation);
    };
    const handleMetadata = () => {
      const { videoWidth, videoHeight } = video;
      finish(videoWidth > 0 && videoHeight > 0
        ? (videoWidth >= videoHeight ? 'landscape' : 'portrait')
        : null);
    };
    const handleError = () => finish(null);
    const timeout = window.setTimeout(handleError, 10_000);

    video.addEventListener('loadedmetadata', handleMetadata);
    video.addEventListener('error', handleError);
    video.src = src;
    video.load();

    return () => {
      window.clearTimeout(timeout);
      video.removeEventListener('loadedmetadata', handleMetadata);
      video.removeEventListener('error', handleError);
      video.removeAttribute('src');
      video.load();
    };
  }, [src, onOrientation]);

  return <video ref={videoRef} aria-hidden="true" tabIndex={-1} preload="metadata" className="hidden" />;
};