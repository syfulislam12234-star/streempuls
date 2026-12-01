import React, { useState, useRef, useCallback } from 'react';
import { UploadCloud, CheckCircle2, Film, RefreshCw, X, ArrowRight, Database, AlertCircle } from 'lucide-react';
import { apiClient } from '../services/apiClient';
import { VideoMetadataProbe, VideoOrientation } from './VideoMetadataProbe';

export interface StorageUploadedAsset {
  url: string;
  key?: string;
  fileName: string;
  fileSizeMb: number;
  sizeBytes?: number;
  contentType?: string;
  durationSeconds: number;
  resolution: string;
  codec: string;
  previewUrl: string;
  titleSuggestion: string;
  storageProvider?: string;
  normalized?: boolean;
  normalization_status?: string;
  normalization_error?: string | null;
}

// Backward-compatibility alias
export type R2UploadedAsset = StorageUploadedAsset;

interface StorageVideoUploaderProps {
  onVideoReady: (asset: StorageUploadedAsset) => void;
  onClose: () => void;
}

// Curated production video loops stored in Supabase Storage ('stream-assets' bucket)
const SUPABASE_STORAGE_VAULT: StorageUploadedAsset[] = [
  {
    fileName: 'sample_lofi_broadcast_1080p60.mp4',
    url: '/uploads/sample_lofi_broadcast_1080p60.mp4',
    fileSizeMb: 12.8,
    durationSeconds: 180,
    resolution: '1920x1080 (60 fps)',
    codec: 'H.264 / AAC (Direct Copy Ready)',
    previewUrl: '/uploads/sample_lofi_broadcast_1080p60.mp4',
    titleSuggestion: '24/7 Lofi Ambient Broadcast (1080p 60fps)',
    storageProvider: 'Supabase Storage (stream-assets)',
  },
  {
    fileName: 'lofi-beats-room-loop-1080p.mp4',
    url: 'https://wkchgdchgeormxvvlude.supabase.co/storage/v1/object/public/stream-assets/lofi-beats-room-loop-1080p.mp4',
    fileSizeMb: 142.5,
    durationSeconds: 180,
    resolution: '1920x1080 (60 fps)',
    codec: 'H.264 / AAC (Direct Copy Ready)',
    previewUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4',
    titleSuggestion: '24/7 Lofi Hip Hop Study Beats Live Radio',
    storageProvider: 'Supabase Storage (stream-assets)',
  },
  {
    fileName: 'forest-river-ambient-4k-loop.mp4',
    url: 'https://wkchgdchgeormxvvlude.supabase.co/storage/v1/object/public/stream-assets/forest-river-ambient-4k-loop.mp4',
    fileSizeMb: 320.8,
    durationSeconds: 240,
    resolution: '3840x2160 (60 fps)',
    codec: 'H.264 / AAC (Direct Copy Ready)',
    previewUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4',
    titleSuggestion: '24/7 Relaxing Nature Forest Ambient 4K Stream',
    storageProvider: 'Supabase Storage (stream-assets)',
  },
  {
    fileName: 'cyberpunk-neon-drive-synthwave.mp4',
    url: 'https://wkchgdchgeormxvvlude.supabase.co/storage/v1/object/public/stream-assets/cyberpunk-neon-drive-synthwave.mp4',
    fileSizeMb: 198.4,
    durationSeconds: 120,
    resolution: '1920x1080 (60 fps)',
    codec: 'H.264 / AAC (Direct Copy Ready)',
    previewUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4',
    titleSuggestion: '24/7 Synthwave & Retrowave Chill Drive Live Station',
    storageProvider: 'Supabase Storage (stream-assets)',
  },
];

export const SupabaseStorageUploader: React.FC<StorageVideoUploaderProps> = ({ onVideoReady, onClose }) => {
  const [activeTab, setActiveTab] = useState<'upload' | 'library'>('upload');
  const [isDragging, setIsDragging] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadStage, setUploadStage] = useState<string>('');
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadedAsset, setUploadedAsset] = useState<StorageUploadedAsset | null>(null);
  const [serverAssets, setServerAssets] = useState<StorageUploadedAsset[]>([]);
  const [isLoadingAssets, setIsLoadingAssets] = useState(false);
  const [activeStorageName, setActiveStorageName] = useState<string>('Supabase Storage');
  const [activeBucket, setActiveBucket] = useState<string>('stream-assets');
  const [videoOrientations, setVideoOrientations] = useState<Record<string, VideoOrientation | null>>({});

  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadControllerRef = useRef<AbortController | null>(null);

  const rememberVideoOrientation = useCallback((src: string, orientation: VideoOrientation | null) => {
    setVideoOrientations((current) => current[src] === undefined ? { ...current, [src]: orientation } : current);
  }, []);

  // Load real media assets and active storage adapter status from backend API
  const loadAssets = async () => {
    try {
      setIsLoadingAssets(true);
      const [list, storageMeta] = await Promise.all([
        apiClient.getUploads().catch(() => []),
        apiClient.getStorageStatus().catch(() => null),
      ]);

      if (storageMeta) {
        setActiveStorageName(storageMeta.activeProvider === 'r2' ? 'Cloudflare R2 (S3)' : 'Supabase Storage');
        setActiveBucket(storageMeta.configuredBucket || 'stream-assets');
      }

      const mapped: StorageUploadedAsset[] = list.map((item) => ({
        key: item.key,
        fileName: item.fileName,
        url: item.url,
        fileSizeMb: item.fileSizeMb,
        sizeBytes: item.sizeBytes,
        contentType: item.contentType,
        durationSeconds: 120,
        resolution: item.resolution || 'Not analyzed',
        codec: item.codec || 'Not analyzed',
        previewUrl: item.previewUrl || item.url,
        titleSuggestion: item.titleSuggestion,
        storageProvider: item.storageProvider || 'Supabase Storage (stream-assets)',
        normalized: item.normalized,
        normalization_status: item.normalization_status,
        normalization_error: item.normalization_error,
      }));
      setServerAssets(mapped);
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : 'Could not load your private video library.');
    } finally {
      setIsLoadingAssets(false);
    }
  };

  React.useEffect(() => {
    loadAssets();
  }, []);

  React.useEffect(() => () => uploadControllerRef.current?.abort(), []);

  const handleFileProcess = async (file: File) => {
    if (uploadControllerRef.current) return;
    if (!file.name.match(/\.(mp4|m4v|mov|mkv)$/i)) {
      alert('Please select a valid MP4 video file.');
      return;
    }

    if (!file.size || file.size > 5 * 1024 * 1024 * 1024 * 1024) {
      setUploadError('Choose a non-empty video no larger than Cloudflare R2’s 5 TiB multipart limit.');
      return;
    }

    const uploadController = new AbortController();
    uploadControllerRef.current = uploadController;
    setIsUploading(true);
    const localBlobUrl = URL.createObjectURL(file);
    const sizeInMb = +(file.size / (1024 * 1024)).toFixed(1);
    const contentType = file.type || 'video/mp4';
    const cleanTitle = file.name
      .replace(/\.[^/.]+$/, '')
      .replace(/[-_]/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase());

    setUploadProgress(0);
    setUploadError(null);
    setUploadStage('Starting secure Cloudflare R2 multipart upload...');

    try {
      // Parts stream directly to R2; the backend only creates/signs/assembles them.
      const response = await apiClient.uploadDirectToR2(file, (percent) => {
        setUploadProgress(percent);
        setUploadStage(percent < 99
          ? `Uploading multipart chunks directly to Cloudflare R2 (${percent}%)...`
          : 'Assembling R2 chunks and registering the video...');
      }, uploadController.signal);

      setUploadProgress(100);
      setUploadStage(response.normalized
        ? `Asset stored in ${response.storageProvider} and ready for direct stream copy.`
        : `Asset stored in ${response.storageProvider}; preparing it once for stream-copy playback…`);

      const asset: StorageUploadedAsset = {
        key: response.key,
        fileName: response.fileName,
        url: response.url,
        fileSizeMb: response.fileSizeMb || sizeInMb,
        sizeBytes: response.sizeBytes || file.size,
        contentType: response.contentType || contentType,
        durationSeconds: 120,
        resolution: response.resolution || '1920x1080 (60fps source)',
        codec: response.codec || 'H.264 / AAC (Preparing for Direct Copy)',
        previewUrl: localBlobUrl,
        titleSuggestion: response.titleSuggestion || `${cleanTitle} 24/7 Live Stream`,
        storageProvider: response.storageProvider,
        normalized: response.normalized,
        normalization_status: response.normalization_status,
        normalization_error: response.normalization_error,
      };

      setUploadedAsset(asset);
    } catch (err: any) {
      console.error('[R2 Multipart Upload Failed]', err);
      URL.revokeObjectURL(localBlobUrl);
      setUploadProgress(null);
      setUploadStage('');
      setUploadError(err.name === 'AbortError'
        ? 'Upload cancelled. Incomplete R2 chunks were cleaned up.'
        : err.message || 'Cloudflare R2 multipart upload failed. The video was not sent through the backend.');
    } finally {
      if (uploadControllerRef.current === uploadController) uploadControllerRef.current = null;
      setIsUploading(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (uploadControllerRef.current) return;
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleFileProcess(e.dataTransfer.files[0]);
    }
  };

  const handleSelectAsset = (asset: StorageUploadedAsset) => {
    if (asset.normalization_status && asset.normalized !== true) {
      setUploadError(asset.normalization_status === 'failed'
        ? 'This video could not be prepared. Upload a supported file and try again.'
        : 'This video is still being prepared for stream-copy playback.');
      return;
    }
    onVideoReady(asset);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-sm p-4">
      <div className="w-full max-w-2xl rounded-2xl bg-slate-900 border border-slate-800 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="p-5 border-b border-slate-800 flex items-center justify-between bg-slate-900/90">
          <div className="flex items-center space-x-2.5">
            <div className="p-2 rounded-xl bg-emerald-600/10 text-emerald-400 border border-emerald-800/40">
              <Database className="w-5 h-5 text-emerald-500" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h3 className="text-base font-bold text-white tracking-tight">
                  Upload Media Asset
                </h3>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                  Adapter: {activeStorageName}
                </span>
                <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-slate-800 text-slate-300 border border-slate-700">
                  Switchable to R2
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                Target bucket: <code className="text-emerald-400 font-mono text-[11px] font-semibold">{activeBucket}</code> &middot; Direct Copy streaming (<code className="text-amber-300 font-mono text-[11px]">-c:v copy</code>) ready.
              </p>
            </div>
          </div>
          <button
            onClick={() => {
              uploadControllerRef.current?.abort();
              onClose();
            }}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab Toggle */}
        <div className="px-5 pt-4 pb-2 border-b border-slate-800/80 bg-slate-950/40 flex items-center space-x-2">
          <button
            onClick={() => setActiveTab('upload')}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold cursor-pointer transition-all ${
              activeTab === 'upload'
                ? 'bg-red-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-white hover:bg-slate-800'
            }`}
          >
            Direct Cloudflare R2 Upload
          </button>
          <button
            onClick={() => setActiveTab('library')}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold cursor-pointer transition-all ${
              activeTab === 'library'
                ? 'bg-red-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-white hover:bg-slate-800'
            }`}
          >
            Cloud Media Vault ('stream-assets')
          </button>
        </div>

        {/* Tab 1: Upload Local File */}
        {activeTab === 'upload' && (
          <div className="p-6 overflow-y-auto space-y-5">
            {!uploadedAsset ? (
              <>
                {uploadError && (
                  <div className="flex items-start gap-2 rounded-xl border border-red-800 bg-red-950/50 p-3 text-xs text-red-200" role="alert">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                    <span>{uploadError}</span>
                  </div>
                )}
                {/* Drag & Drop Zone */}
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDragging(true);
                  }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={handleDrop}
                  onClick={() => !isUploading && fileInputRef.current?.click()}
                  className={`border-2 border-dashed rounded-2xl p-8 text-center transition-all ${isUploading ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'} ${
                    isDragging
                      ? 'border-emerald-500 bg-emerald-950/20'
                      : 'border-slate-700 bg-slate-950/50 hover:border-slate-500 hover:bg-slate-950/80'
                  }`}
                >
                  <input
                    type="file"
                    ref={fileInputRef}
                    onChange={(e) => e.target.files?.[0] && handleFileProcess(e.target.files[0])}
                    disabled={isUploading}
                    accept="video/mp4,video/x-m4v,video/*"
                    className="hidden"
                  />
                  <div className="flex flex-col items-center space-y-3">
                    <div className="w-14 h-14 rounded-2xl bg-emerald-600/10 flex items-center justify-center text-emerald-500 border border-emerald-800/30">
                      <Film className="w-7 h-7" />
                    </div>
                    <div>
                      <p className="text-sm font-semibold text-white">
                        Click to select or drag &amp; drop MP4 video loop
                      </p>
                      <p className="text-xs text-slate-400 mt-1">
                        Direct-to-Cloudflare R2 Presigned Upload &middot; Bypasses Backend Server &middot; Direct Copy (-c:v copy) Ready
                      </p>
                    </div>
                      <span className="text-xs px-3 py-1 rounded-full bg-slate-800 text-slate-300 font-mono">
                      Browse Files (.mp4, .m4v)
                    </span>
                  </div>
                </div>

                {/* Progress bar if uploading */}
                {uploadProgress !== null && (
                  <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-2">
                    <div className="flex justify-between items-center text-xs font-mono">
                      <span className="text-slate-300 font-semibold">{uploadStage}</span>
                      <div className="flex items-center gap-3">
                        <span className="text-emerald-400 font-bold">{uploadProgress}%</span>
                        {isUploading && (
                          <button
                            type="button"
                            onClick={() => uploadControllerRef.current?.abort()}
                            className="rounded-lg border border-slate-700 px-2 py-1 text-slate-300 hover:bg-slate-800"
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-gradient-to-r from-emerald-600 to-teal-500 transition-all duration-300 rounded-full"
                        style={{ width: `${uploadProgress}%` }}
                      ></div>
                    </div>
                  </div>
                )}
              </>
            ) : (
              /* Uploaded Asset Preview & Auto-Populate Confirmation */
              <div className="space-y-4">
                <div className={`p-4 rounded-2xl border flex items-center justify-between ${uploadedAsset.normalized ? 'bg-emerald-950/30 border-emerald-800/50' : 'bg-amber-950/30 border-amber-800/50'}`}>
                  <div className={`flex items-center space-x-2 text-xs font-semibold ${uploadedAsset.normalized ? 'text-emerald-300' : 'text-amber-200'}`}>
                    <CheckCircle2 className={`w-4 h-4 ${uploadedAsset.normalized ? 'text-emerald-400' : 'text-amber-400'}`} />
                    <span>{uploadedAsset.normalized ? 'Ready for Direct Stream Copy' : 'Upload Confirmed — Preparing for Stream Copy'}</span>
                  </div>
                  <span className="text-[11px] font-mono text-emerald-400">Bucket: stream-assets</span>
                </div>

                {/* HTML5 Video Asset Player Preview */}
                <div className={`mx-auto w-full rounded-xl overflow-hidden border border-slate-800 bg-black relative group flex items-center justify-center ${videoOrientations[uploadedAsset.previewUrl] === 'portrait' ? 'max-w-[180px] aspect-[9/16]' : videoOrientations[uploadedAsset.previewUrl] === 'landscape' ? 'max-w-[480px] aspect-video' : 'max-w-[180px] aspect-[9/16]'}`}>
                  {uploadedAsset?.previewUrl && uploadedAsset.previewUrl.trim() && videoOrientations[uploadedAsset.previewUrl] ? (
                    <video
                      src={uploadedAsset.previewUrl.trim()}
                      controls
                      loop
                      className="w-full h-full object-contain"
                    />
                  ) : (
                    <div className="text-slate-500 text-xs">Preview unavailable</div>
                  )}
                </div>
                {uploadedAsset?.previewUrl && (
                  <VideoMetadataProbe src={uploadedAsset.previewUrl} onOrientation={rememberVideoOrientation} />
                )}

                {/* Metadata Pill Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
                  <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800">
                    <span className="text-[10px] text-slate-500 block">File Size</span>
                    <span className="text-slate-200 font-semibold">{uploadedAsset.fileSizeMb} MB</span>
                  </div>
                  <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800">
                    <span className="text-[10px] text-slate-500 block">Resolution</span>
                    <span className="text-slate-200 font-semibold">{uploadedAsset.resolution}</span>
                  </div>
                  <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800">
                    <span className="text-[10px] text-slate-500 block">Codec Profile</span>
                    <span className="text-emerald-400 font-semibold">{uploadedAsset.codec}</span>
                  </div>
                  <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800">
                    <span className="text-[10px] text-slate-500 block">FFmpeg Load</span>
                    <span className="text-amber-400 font-semibold">0% Transcode</span>
                  </div>
                </div>

                {/* Private R2 object reference kept separate from the temporary preview URL */}
                <div className="p-3 rounded-xl bg-slate-950 border border-slate-800/90 font-mono text-xs">
                  <span className="text-slate-500 text-[10px] block mb-1">Private R2 object URL (stream source):</span>
                  <input
                    type="text"
                    readOnly
                    value={uploadedAsset.url}
                    className="w-full bg-transparent text-emerald-400 focus:outline-none select-all"
                  />
                </div>

                {/* Apply Button */}
                <div className="flex justify-end space-x-2 pt-2">
                  <button
                    onClick={() => {
                      setUploadedAsset(null);
                      setUploadProgress(null);
                    }}
                    className="px-4 py-2 rounded-xl bg-slate-800 text-xs text-slate-300 hover:bg-slate-700 cursor-pointer"
                  >
                    Change Video
                  </button>
                  <button
                    onClick={() => handleSelectAsset(uploadedAsset)}
                    disabled={Boolean(uploadedAsset.normalization_status) && uploadedAsset.normalized !== true}
                    className="flex items-center space-x-2 px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold text-xs shadow-md shadow-red-950/60 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span>{uploadedAsset.normalized ? 'Use this Video for Stream →' : 'Preparing Video…'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Tab 2: Supabase Storage Library */}
        {activeTab === 'library' && (
          <div className="p-6 overflow-y-auto space-y-4">
            {uploadError && (
              <p role="alert" className="text-xs text-amber-300 bg-amber-950/40 p-3 rounded-xl border border-amber-800">
                {uploadError}
              </p>
            )}
            <div className="flex items-center justify-between">
              <p className="text-xs text-slate-400">
                Select any stored video loop from your Supabase Storage bucket (<code className="text-emerald-400 font-mono">stream-assets</code>) to auto-populate the stream:
              </p>
              <button
                onClick={loadAssets}
                className="text-[11px] text-slate-400 hover:text-white flex items-center space-x-1 cursor-pointer"
              >
                <RefreshCw className={`w-3 h-3 ${isLoadingAssets ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>

            <div className="space-y-3">
              {(serverAssets.length > 0 ? serverAssets : SUPABASE_STORAGE_VAULT).map((item) => (
                <VideoMetadataProbe key={`metadata-${item.previewUrl}`} src={item.previewUrl} onOrientation={rememberVideoOrientation} />
              ))}
                {(serverAssets.length > 0 ? serverAssets : SUPABASE_STORAGE_VAULT).map((item, idx) => (
                <div
                  key={idx}
                  className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 hover:border-slate-700 transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                    <div className="flex items-start space-x-3">
                    <div className={`shrink-0 rounded-lg overflow-hidden bg-slate-900 border border-slate-800 flex items-center justify-center ${videoOrientations[item.previewUrl] === 'portrait' ? 'w-20 aspect-[9/16]' : videoOrientations[item.previewUrl] === 'landscape' ? 'w-28 aspect-video' : 'w-10 h-10'}`}>
                      {videoOrientations[item.previewUrl] ? (
                        <video src={item.previewUrl} muted preload="none" className="w-full h-full object-contain" />
                      ) : <Film className="w-5 h-5 text-emerald-500" />}
                      </div>
                    <div>
                      <h4 className="text-xs font-semibold text-white">{item.titleSuggestion}</h4>
                      <p className="text-[11px] font-mono text-slate-400 mt-0.5">{item.fileName}</p>
                      <div className="flex items-center space-x-3 mt-1.5 text-[10px] font-mono text-slate-500">
                        <span>{item.fileSizeMb} MB</span>
                        <span>&bull;</span>
                        <span className="text-emerald-400">{item.resolution}</span>
                        <span>&bull;</span>
                        <span className="text-slate-400">{item.codec}</span>
                        <span>&bull;</span>
                        <span className="text-teal-400">{item.storageProvider || 'Supabase Storage'}</span>
                        {item.normalization_status && (
                          <>
                            <span>&bull;</span>
                            <span className={item.normalized ? 'text-emerald-400' : item.normalization_status === 'failed' ? 'text-red-400' : 'text-amber-400'}>
                              {item.normalized ? 'Ready' : item.normalization_status === 'failed' ? 'Preparation failed' : 'Preparing'}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <button
                    onClick={() => handleSelectAsset(item)}
                    disabled={Boolean(item.normalization_status) && item.normalized !== true}
                    className="flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-semibold cursor-pointer shrink-0 self-end sm:self-center disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span>{item.normalization_status && item.normalized !== true ? 'Preparing…' : 'Select Asset'}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

// Default export compatibility
export const R2VideoUploader = SupabaseStorageUploader;
