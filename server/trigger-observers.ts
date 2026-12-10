import { boundedLegacyBody } from './legacy-reader.ts'

export interface TriggerObservation { busy?: boolean; eligible?: boolean; engineering?: boolean; error?: string }

export class TriggerObservers {
  readonly url: URL
  private readonly token: string
  private readonly refreshed: () => void
  private readonly records = new Map<string, { due: number; facts?: TriggerObservation }>()
  constructor(url: string, token: string, refreshed: () => void) {
    this.url = new URL(url)
    this.token = token
    this.refreshed = refreshed
    if (this.url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(this.url.hostname) ||
        this.url.username || this.url.password || this.url.search || this.url.hash || !token) {
      throw new Error('宿主观察器需要已认证的回环地址')
    }
  }

  read(name: string, stamp: number, signal: AbortSignal) {
    const previous = this.records.get(name)
    if (previous && previous.due > stamp) return previous
    const pending = { due: stamp + 60_000, facts: undefined as TriggerObservation | undefined }
    this.records.set(name, pending)
    const address = new URL(this.url)
    address.searchParams.set('name', name)
    void fetch(address, { headers: { Authorization: 'Bearer ' + this.token }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) }).then(async reply => {
      if (!reply.ok || !reply.body) { await reply.body?.cancel(); return }
      const row = JSON.parse((await boundedLegacyBody(reply.body, 16_384)).toString('utf8')) as TriggerObservation
      if (!row || typeof row !== 'object') return
      const facts = { busy: row.busy === true, eligible: typeof row.eligible === 'boolean' ? row.eligible : undefined,
        engineering: row.engineering === true, error: typeof row.error === 'string' && row.error ? row.error.slice(0, 4096) : undefined }
      pending.facts = facts
    }).catch(() => {}).finally(() => { if (!signal.aborted) this.refreshed() })
    return pending
  }
}
