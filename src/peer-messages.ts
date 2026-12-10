export interface PeerConversation {
  key: string
  name: string
  peerId?: string
  lastAt: number | null
  unread: number
}

export interface PeerHistoryMessage {
  key: string
  id: string
  direction: 'in' | 'out'
  kind: 'text' | 'file'
  status: 'received' | 'receiving' | 'sending' | 'sent' | 'unconfirmed' | 'failed' | 'cancelled'
  text: string
  createdAt: number
  readAt: number | null
  error?: string
  file?: { name: string; size: number; done?: number; download?: string; localPath?: string; retryFetch?: string;
    canReveal?: boolean; canRetry?: boolean; canCancel?: boolean }
}

export interface PeerHistoryPage {
  items: PeerHistoryMessage[]
  nextBefore: string | null
}

export interface PeerSpeedTest {
  rtt_ms: { min: number; avg: number }
  streams: { download: number; upload: number }
  download_mbps: { single: number; parallel: number }
  upload_mbps: { single: number; parallel: number }
}

// Keep each request below the historical 1 MiB public gateway limit.
export const peerUploadChunkBytes = 960 * 1024
