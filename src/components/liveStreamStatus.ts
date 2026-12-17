import type { StreamRecord } from '../services/apiClient';

export const isConfirmedLiveStatus = (status: StreamRecord['status']): boolean => status === 'live';

export const countConfirmedLiveStreams = (streams: Pick<StreamRecord, 'status'>[]): number => (
  streams.filter((stream) => isConfirmedLiveStatus(stream.status)).length
);