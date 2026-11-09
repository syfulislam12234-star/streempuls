import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Activity,
  Radio,
  Wifi,
  AlertTriangle,
  CheckCircle2,
  X,
  Clock,
  Layers,
  ArrowUpRight,
  Gauge,
} from 'lucide-react';
import { apiClient, StreamRecord, StreamTelemetryData } from '../services/apiClient';

interface StreamTelemetryModalProps {
  stream: StreamRecord;
  onClose: () => void;
}

export const StreamTelemetryModal: React.FC<StreamTelemetryModalProps> = ({ stream, onClose }) => {
  const [telemetry, setTelemetry] = useState<StreamTelemetryData>({
    bitrate_kbps: 0,
    fps: 0,
    dropped_frames: null,
    cpu_usage_pct: null,
    mem_usage_mb: null,
    health_status: 'unknown',
    speed: null,
    uptime_seconds: stream.uptime_seconds || 0,
    destinations_count: (stream.destinations?.length || 0) + 1,
    timestamp: new Date().toISOString(),
  });
  const [uptimeSeconds, setUptimeSeconds] = useState(stream.uptime_seconds || 0);
  const [estimatedBytesTransferred, setEstimatedBytesTransferred] = useState(0);
  const [apiPingMs, setApiPingMs] = useState<number | null>(null);
  const isTransmittingRef = useRef(stream.status === 'live' || stream.status === 'starting');
  const transferSampleRef = useRef<{ sampledAt: number | null; bitrateKbps: number; bytes: number }>({
    sampledAt: null,
    bitrateKbps: 0,
    bytes: 0,
  });

  const applyTelemetry = useCallback((data: StreamTelemetryData) => {
    const now = performance.now();
    const sample = transferSampleRef.current;
    const active = data.health_status !== 'unknown'
      && (stream.status === 'live' || stream.status === 'starting' || data.bitrate_kbps > 0);
    if (sample.sampledAt !== null && active) {
      const elapsedSeconds = Math.max(0, (now - sample.sampledAt) / 1000);
      const averageKbps = Math.max(0, (sample.bitrateKbps + data.bitrate_kbps) / 2);
      // FFmpeg reports decimal kbps; multiply across enabled output destinations.
      sample.bytes += (averageKbps * 1000 / 8) * elapsedSeconds * Math.max(1, data.destinations_count || 1);
      setEstimatedBytesTransferred(sample.bytes);
    }
    sample.sampledAt = now;
    sample.bitrateKbps = Math.max(0, data.bitrate_kbps || 0);
    isTransmittingRef.current = data.bitrate_kbps > 0;
    setUptimeSeconds(data.uptime_seconds);
    setTelemetry(data);
  }, [stream.status]);

  const fetchTelemetrySnapshot = useCallback(async () => {
    const startedAt = performance.now();
    const data = await apiClient.getStreamTelemetry(stream.id);
    setApiPingMs(Math.max(0, Math.round(performance.now() - startedAt)));
    applyTelemetry(data);
  }, [applyTelemetry, stream.id]);

  useEffect(() => {
    // 1. Initial snapshot fetch
    fetchTelemetrySnapshot().catch(() => {});

    // 2. Real-time telemetry feed via SSE / Redis PubSub stream
    const unsubscribe = apiClient.listenToStreamTelemetry(stream.id, (data) => {
      applyTelemetry(data);
    });

    // 3. Fallback poll every 2.5s
    const pollId = setInterval(async () => {
      try {
        await fetchTelemetrySnapshot();
      } catch (e) {}
    }, 2500);

    return () => {
      unsubscribe();
      clearInterval(pollId);
    };
  }, [applyTelemetry, fetchTelemetrySnapshot, stream.id]);

  useEffect(() => {
    const timerId = window.setInterval(() => {
      if (isTransmittingRef.current) setUptimeSeconds((seconds) => seconds + 1);
    }, 1000);
    return () => window.clearInterval(timerId);
  }, []);

  const formatUptime = (seconds: number) => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  };

  const formatTransferred = (bytes: number) => {
    if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(2)} GB`;
    if (bytes >= 1024 ** 2) return `${(bytes / (1024 ** 2)).toFixed(1)} MB`;
    return `${(bytes / 1024).toFixed(0)} KB`;
  };

  const pingColor = apiPingMs === null
    ? 'text-slate-400'
    : apiPingMs < 100 ? 'text-emerald-400' : apiPingMs < 250 ? 'text-amber-400' : 'text-red-400';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-md p-4 animate-in fade-in duration-200">
      <div className="w-full max-w-2xl rounded-3xl bg-slate-900 border border-slate-800 p-6 space-y-6 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between pb-4 border-b border-slate-800">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-2xl bg-red-600/10 border border-red-500/20 text-red-500 flex items-center justify-center">
              <Activity className="w-5 h-5 animate-pulse" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h3 className="text-base font-extrabold text-white tracking-tight">
                  Real-Time Stream Health Telemetry
                </h3>
                <span className="flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-ping mr-0.5" />
                  Live Feed
                </span>
              </div>
              <p className="text-xs text-slate-400 truncate max-w-md mt-0.5">
                {stream.title}
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="w-8 h-8 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white flex items-center justify-center transition-all duration-300 ease-in-out hover:scale-105 active:scale-95 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Status Highlights Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {/* Bitrate */}
          <div className="p-4 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-1">
            <div className="flex items-center justify-between text-slate-400 text-xs">
              <span>Bitrate</span>
              <Wifi className="w-3.5 h-3.5 text-blue-400" />
            </div>
            <div className="text-xl font-extrabold text-white">
              {telemetry.bitrate_kbps > 0 ? `${telemetry.bitrate_kbps.toLocaleString()} kbps` : 'Standby'}
            </div>
            <div className="text-[10px] text-slate-400 font-medium">Measured FFmpeg output</div>
          </div>

          {/* FPS */}
          <div className="p-4 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-1">
            <div className="flex items-center justify-between text-slate-400 text-xs">
              <span>FPS</span>
              <Activity className="w-3.5 h-3.5 text-emerald-400" />
            </div>
            <div className="text-xl font-extrabold text-white">
              {telemetry.fps > 0 ? `${telemetry.fps.toFixed(1)} fps` : 'Measuring…'}
            </div>
            <div className="text-[10px] text-slate-400">Measured progress output</div>
          </div>

          {/* Dropped Frames */}
          <div className="p-4 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-1">
            <div className="flex items-center justify-between text-slate-400 text-xs">
              <span>Dropped Frames</span>
              <AlertTriangle className={`w-3.5 h-3.5 ${(telemetry.dropped_frames || 0) > 0 ? 'text-amber-400' : 'text-slate-500'}`} />
            </div>
            <div className={`text-xl font-extrabold ${(telemetry.dropped_frames || 0) > 0 ? 'text-amber-400' : 'text-white'}`}>
              {telemetry.dropped_frames ?? '—'}
            </div>
            <div className="text-[10px] text-slate-400 font-medium">
              {telemetry.dropped_frames === null ? 'Waiting for FFmpeg' : telemetry.dropped_frames === 0 ? 'None reported' : 'Frames dropped'}
            </div>
          </div>

          {/* Health Status */}
          <div className="p-4 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-1">
            <div className="flex items-center justify-between text-slate-400 text-xs">
              <span>Health Status</span>
              <CheckCircle2 className={`w-3.5 h-3.5 ${telemetry.health_status === 'good' || telemetry.health_status === 'excellent' ? 'text-emerald-400' : 'text-amber-400'}`} />
            </div>
            <div className={`text-lg font-extrabold capitalize ${telemetry.health_status === 'good' || telemetry.health_status === 'excellent' ? 'text-emerald-400' : 'text-amber-400'}`}>
              {telemetry.health_status}
            </div>
            <div className="text-[10px] text-slate-400">Worker-reported active time</div>
          </div>
        </div>

        {/* API-free operational metrics: client-side uptime, estimated egress, and app API ping. */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="p-4 rounded-2xl bg-slate-950/60 border border-slate-800 space-y-2">
            <div className="flex items-center justify-between text-xs font-semibold text-slate-300">
              <span className="flex items-center space-x-1.5"><Clock className="w-4 h-4 text-emerald-400" /><span>Live Uptime</span></span>
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            </div>
            <div className="text-2xl font-extrabold font-mono text-white">{formatUptime(uptimeSeconds)}</div>
            <p className="text-[11px] text-slate-400">Elapsed time reported by the streaming worker.</p>
          </div>

          <div className="p-4 rounded-2xl bg-slate-950/60 border border-slate-800 space-y-2">
            <div className="flex items-center justify-between text-xs font-semibold text-slate-300">
              <span className="flex items-center space-x-1.5"><ArrowUpRight className="w-4 h-4 text-blue-400" /><span>Data Transferred</span></span>
              <span className="text-[10px] text-slate-500">EST.</span>
            </div>
            <div className="text-2xl font-extrabold font-mono text-white">{formatTransferred(estimatedBytesTransferred)}</div>
            <p className="text-[11px] text-slate-400">Estimated outbound traffic from bitrate × active destinations while this panel is open.</p>
          </div>

          <div className="p-4 rounded-2xl bg-slate-950/60 border border-slate-800 space-y-2">
            <div className="flex items-center justify-between text-xs font-semibold text-slate-300">
              <span className="flex items-center space-x-1.5"><Gauge className={`w-4 h-4 ${pingColor}`} /><span>API Ping</span></span>
              <span className={`text-[10px] font-bold ${pingColor}`}>{apiPingMs === null ? 'CHECKING' : apiPingMs < 100 ? 'FAST' : apiPingMs < 250 ? 'OK' : 'SLOW'}</span>
            </div>
            <div className={`text-2xl font-extrabold font-mono ${pingColor}`}>{apiPingMs === null ? '—' : `${apiPingMs} ms`}</div>
            <p className="text-[11px] text-slate-400">Round-trip time to StreamPulse telemetry API; not a YouTube measurement.</p>
          </div>
        </div>

        {/* Multi-Casting Destinations Status */}
        <div className="p-4 rounded-2xl bg-slate-950/60 border border-slate-800 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2 text-xs font-bold text-white">
              <Layers className="w-4 h-4 text-red-500" />
              <span>Active Broadcast Destinations ({telemetry.destinations_count || 1})</span>
            </div>
            <span className="text-[10px] text-slate-400 font-medium">
              Multi-platform concurrent stream outputs
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
            <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-between">
              <div className="flex items-center space-x-2">
                <span className="w-2 h-2 rounded-full bg-emerald-400" />
                <span className="text-slate-200 font-semibold">Primary Output</span>
              </div>
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-red-950/80 text-red-300 border border-red-800/40 font-mono">
                FLV Muxer OK
              </span>
            </div>

            {stream.destinations && stream.destinations.length > 0 ? (
              stream.destinations.map((d, i) => (
                <div key={i} className="p-2.5 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-between">
                  <div className="flex items-center space-x-2">
                    <span className="w-2 h-2 rounded-full bg-emerald-400" />
                    <span className="text-slate-200 font-semibold">{d.label || d.platform.toUpperCase()}</span>
                  </div>
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-950/80 text-emerald-300 border border-emerald-800/40 font-mono">
                    Restreaming Active
                  </span>
                </div>
              ))
            ) : (
              <div className="p-2.5 rounded-xl bg-slate-900/40 border border-slate-800/60 flex items-center justify-between text-slate-400">
                <span>Multi-casting channels</span>
                <span className="text-[10px]">Upgrade to Pro/Business</span>
              </div>
            )}
          </div>
        </div>

        {/* Footer info */}
        <div className="pt-2 flex items-center justify-between text-xs text-slate-400">
          <span className="flex items-center space-x-1.5 text-[11px]">
            <Radio className="w-3.5 h-3.5 text-emerald-400" />
            <span>Telemetry fed via Redis pub/sub channel <code className="text-slate-300 font-mono">stream:telemetry:{stream.id.slice(0, 8)}</code></span>
          </span>

          <button
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-semibold text-xs cursor-pointer transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] hover:shadow-md"
          >
            Close Telemetry
          </button>
        </div>
      </div>
    </div>
  );
};
