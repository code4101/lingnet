import { createHash, randomBytes } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

const lifetime = 600_000
const capacity = 512
type PreviewSession = { bearer: string; until: number; expiry: NodeJS.Timeout; streams: Set<() => void> }

export class HostSessions {
  private readonly name: string
  private readonly path: string
  private readonly secure: string
  private readonly sessions = new Map<string, PreviewSession>()

  constructor(mount: string, origin: string) {
    this.name = 'lingnet_' + createHash('sha256').update(mount).digest('hex').slice(0, 16)
    this.path = mount + '/'
    this.secure = origin.startsWith('https:') ? '; Secure' : ''
  }

  private id(headers: IncomingHttpHeaders) {
    const prefix = this.name + '='
    const id = headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(prefix))?.slice(prefix.length)
    return id && /^[\w-]{43}$/.test(id) ? id : ''
  }

  private cookie(id: string, age: number) {
    return `${this.name}=${id}; Path=${this.path}; Max-Age=${age}; HttpOnly; SameSite=Strict${this.secure}`
  }
  private revoke(id: string) {
    const current = this.sessions.get(id)
    if (!current) return
    this.sessions.delete(id)
    clearTimeout(current.expiry)
    for (const close of current.streams) close()
  }

  credentials(headers: IncomingHttpHeaders, now = Date.now()): IncomingHttpHeaders {
    if (headers.authorization) return headers
    const id = this.id(headers)
    if (!id) return headers
    const session = this.sessions.get(id)
    if (!session) return {}
    if (session.until <= now) { this.revoke(id); return {} }
    return { authorization: session.bearer }
  }

  start(headers: IncomingHttpHeaders, bearer: string, now = Date.now()) {
    for (const [id, session] of this.sessions) if (session.until <= now) this.revoke(id)
    this.revoke(this.id(headers))
    if (this.sessions.size >= capacity) return
    const id = randomBytes(32).toString('base64url')
    const expiry = setTimeout(() => this.revoke(id), lifetime).unref()
    this.sessions.set(id, { bearer, until: now + lifetime, expiry, streams: new Set() })
    return this.cookie(id, lifetime / 1000)
  }

  end(headers: IncomingHttpHeaders) {
    this.revoke(this.id(headers))
    return this.cookie('', 0)
  }

  observe(headers: IncomingHttpHeaders, close: () => void) {
    const id = headers.authorization ? '' : this.id(headers)
    if (!id) return
    const current = this.sessions.get(id)
    if (!current) { close(); return }
    current.streams.add(close)
    return () => current.streams.delete(close)
  }
}
