import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import type { Harness } from '../src/domain.ts'

export const peerNodeId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/
export const strongPeerToken = /^[\x21-\x7e]{32,512}$/
const peerCredential = /^[\x21-\x7e]{1,512}$/
const failLimit = 30
const failureWindow = 300_000
const digest = (value: string) => createHash('sha256').update(value).digest()
export const bearerValue = (header?: string) => /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? '')?.[1]

export function checkPeerToken(secret: string) {
  const expected = digest(secret)
  return (token?: string) => !!token && token.length <= 512 && timingSafeEqual(digest(token), expected)
}

type PeerProfile = { device_role: string; local_context: string; responsibilities: string }
type PeerAccess = 200 | 401 | 429 | 503
type VerifyHostDevice = (token: string) => Promise<PeerAccess>

export interface PeerIdentity {
  nodeId: string
  name: string
  enabled: boolean
  profile?: PeerProfile
  token(): string
  rotate(token: string): void
  accepts(headers: IncomingHttpHeaders, now?: number): Promise<PeerAccess>
}

function hostDeviceVerifier(settings: NodeJS.ProcessEnv): VerifyHostDevice | undefined {
  const address = settings.LINGNET_HOST_PEER_VERIFY_URL
  const secret = settings.LINGNET_HOST_PEER_VERIFY_TOKEN
  if (!address && !secret) return
  const url = address && new URL(address)
  if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/verify-peer' ||
      !secret || !strongPeerToken.test(secret) || !settings.LINGNET_HOST_VERIFY_URL) {
    throw new Error('宿主设备令牌核验要求独立的回环地址、核验令牌和宿主账号入口')
  }
  let pending = 0
  return async token => {
    if (pending >= 8) return 429
    pending++
    try {
      const response = await fetch(url, {
        headers: { Authorization: 'Bearer ' + secret, 'X-Device-Token': token },
        redirect: 'error', signal: AbortSignal.timeout(3000),
      })
      await response.body?.cancel()
      return response.status === 204 ? 200 : response.status === 401 ? 401 : 503
    } catch { return 503 }
    finally { pending-- }
  }
}

export function peerIdentity(settings: NodeJS.ProcessEnv): PeerIdentity | undefined {
  const nodeId = settings.LINGNET_NODE_ID
  const secret = settings.LINGNET_NODE_TOKEN
  const verifyDevice = hostDeviceVerifier(settings)
  if (!nodeId && !secret && !settings.LINGNET_NODE_NAME && !verifyDevice) return
  if (!nodeId || !peerNodeId.test(nodeId) || !secret || !strongPeerToken.test(secret)) {
    throw new Error('节点身份要求明确的 LINGNET_NODE_ID 和至少 32 位的 LINGNET_NODE_TOKEN')
  }
  const name = settings.LINGNET_NODE_NAME?.trim() || nodeId
  if (name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('节点显示名称无效')
  const profile = { device_role: settings.LINGNET_NODE_DEVICE_ROLE ?? '', local_context: settings.LINGNET_NODE_LOCAL_CONTEXT ?? '',
    responsibilities: settings.LINGNET_NODE_RESPONSIBILITIES ?? '' }
  if (Object.values(profile).some(value => value.length > 8192 || value.includes('\0'))) throw new Error('节点资料无效')
  let credential = secret
  let valid = checkPeerToken(credential)
  const failures: number[] = []
  return {
    nodeId, name, profile, enabled: settings.LINGNET_PEER_RECEPTION_ENABLED !== '0',
    token: () => credential,
    rotate(token) { credential = token; valid = checkPeerToken(token) },
    async accepts(headers, now) {
      const device = typeof headers['x-device-token'] === 'string' ? headers['x-device-token'].trim() : undefined
      const tokens = new Set([bearerValue(headers.authorization), device])
      for (const token of tokens) if (valid(token)) return 200
      if (verifyDevice) {
        let unavailable: 429 | 503 | undefined
        for (const token of tokens) {
          if (!token || !peerCredential.test(token)) continue
          const access = await verifyDevice(token)
          if (access === 200) return 200
          if (access !== 401) unavailable = access
        }
        if (unavailable) return unavailable
      }
      const observed = now ?? Date.now()
      while (failures.length && observed - failures[0]! >= failureWindow) failures.shift()
      if (failures.length >= failLimit) return 429
      failures.push(observed)
      return 401
    },
  }
}

interface PeerReception { ai: Harness; model: string; runtimes: readonly Harness[]; steering: boolean }

export function peerConfig(identity: PeerIdentity, reception?: PeerReception) {
  return { enabled: identity.enabled, display_name: identity.name, device_role: '', local_context: '', responsibilities: '', ...identity.profile,
    default_provider: reception?.ai ?? '', default_model: reception?.model ?? '' }
}

export function peerManifest(identity: PeerIdentity, messages = false, files = false, trash = false, taskHistory = false,
  reception?: PeerReception, configuredRuntime = reception?.ai ?? '') {
  return {
    ...peerConfig(identity, reception), device_id: identity.nodeId, hostname: identity.nodeId,
    configured_provider: configuredRuntime, configured_model: reception?.model ?? '',
    status: !identity.enabled ? 'disabled' : reception ? 'available' : 'degraded',
    ai_provider: { id: reception?.ai ?? '', available: !!reception },
    agent: { name: 'LingNet', module: 'lingnet', version: 'v1', implementation: 'lingnet' },
    capabilities: [...(messages ? ['messages'] : []), ...(files ? ['files'] : []), 'speedtest', ...(trash ? ['file_trash'] : []),
      ...(taskHistory ? ['turn_history'] : []), ...(reception ? ['turns', 'cancel', 'runtime_selection', 'long_poll', 'native_reply'] : []),
      ...(reception?.steering ? ['steer'] : [])],
    runtimes: reception?.runtimes.map(id => ({ id, available: true })) ?? [],
    lingnet: { version: '0.1.0', node_id: identity.nodeId, host: 'LingNet', role: 'standalone', max_hops: reception ? 3 : 0 },
  }
}
