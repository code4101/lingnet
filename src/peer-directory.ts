import type { SessionRef } from './domain.ts'

export function peerEndpoint(value: string) {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('需要明确的节点协议地址') }
  if (value.length > 1024 || url.username || url.password || url.search || url.hash ||
    !/^(?:\/[a-zA-Z0-9_-]+)*\/api\/(?:lingnet|device-agent)\/?$/.test(url.pathname)) {
    throw new Error('节点协议地址须以 /api/lingnet 或 /api/device-agent 结尾且不能包含凭据')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('非回环节点必须使用 HTTPS')
  }
  url.pathname = url.pathname.replace(/\/$/, '') + '/manifest'
  return url
}

export function connectionFields(value: string) {
  const separator = value.indexOf('#')
  return separator < 0 ? { url: value.trim() } : {
    url: value.slice(0, separator).trim(), token: value.slice(separator + 1).trim(),
  }
}

export function looksLikePairing(text: string) {
  if (text.length > 8192) return false
  try {
    const value: { url?: unknown; token?: unknown } = text.startsWith('{') ? JSON.parse(text) : connectionFields(text)
    if (typeof value?.url !== 'string' || typeof value.token !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(value.token.trim())) return false
    peerEndpoint(value.url.trim())
    return true
  } catch { return false }
}

export type PeerManagement = 'host' | 'token'
export type PeerStatus = 'available' | 'degraded' | 'disabled' | 'unknown' | 'error'

export interface DirectoryPeer {
  id: string
  name: string
  url: string
  notes: string
  nodeId: string
  status: PeerStatus
  configuredRuntime: string
  capabilities: string[]
  checkedAt: number | null
  error: string
}

export interface PeerPairing {
  lingnet: 1
  node_id: string
  name: string
  host: string
  url: string
  token: string
}

export interface PeerDirectoryView {
  local: { id: string; name: string; canExport: boolean; canSendPath?: boolean }
  peers: DirectoryPeer[]
  taskArchive?: boolean
}

export interface PeerTrashItem {
  id: string
  path: string
  name: string
  dir: boolean
  size: number
  deleted_at: number
}

export type PeerTaskStatus = 'pending' | 'running' | 'completed' | 'failed'
export type PeerTaskType = 'ask' | 'diagnose' | 'delegate' | 'repair'

export interface PeerTaskInput {
  instruction: string
  request_type: PeerTaskType
  title?: string
  runtime?: string
  model?: string
  steer?: true
}

export interface PeerTaskSession {
  id: string
  title: string
  status: PeerTaskStatus | 'unknown'
  archived?: boolean
}

export interface PeerTaskTurn {
  id: string
  sessionId: string
  instruction: string
  status: PeerTaskStatus
  stage: string
  reply: string
  error: string
  runtime: string
  model: string
}

export interface PeerTaskConversation extends PeerTaskSession {
  turns: PeerTaskTurn[]
  webSessions?: SessionRef[]
}
