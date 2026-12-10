import { AgentLedger, type AgentEvent } from '../src/agents.ts'
import type { SessionRef, Turn } from '../src/domain.ts'

interface RunEvent { type: string; kind?: string; text?: string; items?: (AgentEvent & { text?: string })[] }
const maximumText = 256 * 1024

/** Accumulates only public reply text and agent lifecycle events. The old
 * adapter emits both partial text and completed blocks for the same reply. */
export class LegacyActivity {
  readonly id: string
  readonly turn: Turn
  readonly agents = new AgentLedger()
  readonly controller = new AbortController()
  lastUsed = Date.now()
  reconnectAt = 0
  cursor = 0
  private stable = ''
  private partial = ''
  constructor(id: string) { this.id = id; this.turn = { id, phase: 'working', text: '' } }
  ingest(event: RunEvent, claude: boolean) {
    if (event.type === 'delta' && event.kind === 'text' && typeof event.text === 'string') {
      this.partial = (this.partial + event.text).slice(0, maximumText)
    }
    if (event.type === 'items') for (const item of event.items ?? []) {
      this.agents.ingest(item, claude)
      if (item.kind === 'text' && typeof item.text === 'string') {
        this.stable = (this.stable + (this.stable ? '\n\n' : '') + item.text).slice(0, maximumText)
        this.partial = this.partial.startsWith(item.text) ? this.partial.slice(item.text.length) : ''
      }
    }
    this.turn.text = (this.stable + (this.stable && this.partial ? '\n\n' : '') + this.partial).slice(0, maximumText)
  }
  async follow(target: SessionRef, url: URL, headers: HeadersInit) {
    try {
      url.searchParams.set('after', String(this.cursor))
      const response = await fetch(url, { headers, signal: this.controller.signal, redirect: 'error' })
      if (!response.ok || !response.body) return
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      try {
        let buffer = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += value
          let newline: number
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline)
            buffer = buffer.slice(newline + 1)
            if (!line.startsWith('data: ')) continue
            this.cursor++
            try { this.ingest(JSON.parse(line.slice(6)) as RunEvent, target.ai === 'claude-code') } catch { /* Skip invalid data event. */ }
          }
          if (buffer.length > 4 * 1024 * 1024) throw new Error('Activity event exceeds limit')
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    } catch { /* The next snapshot can reconnect from the last parsed event. */ }
    finally { this.reconnectAt = Date.now() + 2000 }
  }
}
