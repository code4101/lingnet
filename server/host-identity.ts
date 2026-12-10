import type { IncomingHttpHeaders } from 'node:http'
import type { Viewer } from '../src/domain.ts'
import type { HostIssuer } from './acl-binding.ts'

export type HostIdentity = { status: 'allowed'; viewer: Viewer } | { status: 'denied' | 'unavailable' }
export type HostAccount = { id: string; name: string; superuser: boolean }

export class HostIdentityVerifier {
  private readonly endpoint: URL
  private readonly issuer?: HostIssuer

  constructor(endpoint: string, issuer?: HostIssuer) {
    const url = new URL(endpoint)
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.hash) {
      throw new Error('账号核验地址须为本机 HTTP 端点')
    }
    this.endpoint = url
    this.issuer = issuer
  }

  private headersOf(incoming: IncomingHttpHeaders) {
    const headers = new Headers({ accept: 'application/json' })
    if (incoming.authorization) headers.set('authorization', incoming.authorization)
    if (incoming.cookie) headers.set('cookie', incoming.cookie)
    return headers
  }

  private endpointOf(suffix: string) {
    const url = new URL(this.endpoint)
    url.pathname = url.pathname.replace(/\/$/, '') + suffix
    return url
  }

  private accountValue(value: unknown): HostAccount | undefined {
    if (!value || typeof value !== 'object') return undefined
    const row = value as Record<string, unknown>
    if (typeof row.id !== 'string' || !row.id.trim() || row.id.length > 160 ||
        typeof row.name !== 'string' || !row.name.trim() || row.name.length > 200 || typeof row.superuser !== 'boolean') {
      return undefined
    }
    return { id: row.id, name: row.name, superuser: row.superuser }
  }

  async check(incoming: IncomingHttpHeaders): Promise<HostIdentity> {
    const headers = this.headersOf(incoming)
    if (!headers.has('authorization') && !headers.has('cookie')) return { status: 'denied' }
    try {
      const response = await fetch(this.endpoint, { headers, redirect: 'error', signal: AbortSignal.timeout(4000) })
      if (!response.ok) {
        await response.body?.cancel()
        return { status: response.status === 401 || response.status === 403 ? 'denied' : 'unavailable' }
      }
      const data: unknown = await response.json()
      if (!data || typeof data !== 'object') return { status: 'unavailable' }
      const value = data as Record<string, unknown>
      if (this.issuer && value.issuer !== this.issuer) return { status: 'unavailable' }
      if (typeof value.id !== 'string' || !value.id.trim() || value.id.length > 160 ||
          typeof value.name !== 'string' || !value.name.trim() || value.name.length > 200 || typeof value.superuser !== 'boolean') {
        return { status: 'unavailable' }
      }
      return { status: 'allowed', viewer: { id: value.id, name: value.name, superuser: value.superuser } }
    } catch { return { status: 'unavailable' } }
  }

  /** 读取可切换的宿主账号；调用者须是宿主超管，由宿主接口自行校验。 */
  async accounts(incoming: IncomingHttpHeaders): Promise<HostAccount[]> {
    const headers = this.headersOf(incoming)
    if (!headers.has('authorization') && !headers.has('cookie')) return []
    try {
      const response = await fetch(this.endpointOf('/accounts'), { headers, redirect: 'error', signal: AbortSignal.timeout(4000) })
      if (!response.ok) { await response.body?.cancel(); return [] }
      const data: unknown = await response.json()
      if (!data || typeof data !== 'object') return []
      const value = data as Record<string, unknown>
      if (this.issuer && value.issuer !== this.issuer) return []
      if (!Array.isArray(value.accounts)) return []
      return value.accounts.slice(0, 500).flatMap(row => this.accountValue(row) ?? [])
    } catch { return [] }
  }

  /** 解析单个可预览账号；只接受宿主确认存在且活跃的账号。 */
  async account(id: string, incoming: IncomingHttpHeaders): Promise<HostAccount | undefined> {
    if (!/^[1-9][0-9]{0,18}$/.test(id)) return undefined
    const headers = this.headersOf(incoming)
    if (!headers.has('authorization') && !headers.has('cookie')) return undefined
    try {
      const response = await fetch(this.endpointOf('/accounts/' + encodeURIComponent(id)),
        { headers, redirect: 'error', signal: AbortSignal.timeout(4000) })
      if (!response.ok) { await response.body?.cancel(); return undefined }
      const data: unknown = await response.json()
      if (!data || typeof data !== 'object') return undefined
      const value = data as Record<string, unknown>
      if (this.issuer && value.issuer !== this.issuer) return undefined
      if (value.exists !== true || value.active !== true) return undefined
      const account = this.accountValue(value)
      return account?.id === id ? account : undefined
    } catch { return undefined }
  }

  async folderOwners(ids: readonly string[], incoming: IncomingHttpHeaders): Promise<Record<string, string>> {
    const headers = this.headersOf(incoming)
    if (!headers.has('authorization') && !headers.has('cookie')) return {}
    const names = new Map<string, string>()
    for (let offset = 0; offset < ids.length; offset += 64) {
      const batch = ids.slice(offset, offset + 64)
      const url = this.endpointOf('/folder-owners')
      url.search = new URLSearchParams({ ids: batch.join(',') }).toString()
      try {
        const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(4000) })
        if (!response.ok) { await response.body?.cancel(); break }
        const data = await response.json()
        if (this.issuer && data?.issuer !== this.issuer) break
        if (!data?.names || typeof data.names !== 'object') break
        for (const id of batch) {
          const label = Object.hasOwn(data.names, id) ? data.names[id] : undefined
          if (typeof label === 'string' && label.trim() && label.length <= 200) names.set(id, label)
        }
      } catch { break }
    }
    return Object.fromEntries(names)
  }
}
