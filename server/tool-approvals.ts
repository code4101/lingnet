import { randomUUID } from 'node:crypto'
import type { ToolApproval } from '../src/domain.ts'

export type RequestToolApproval = (request: Omit<ToolApproval, 'id'>, signal: AbortSignal) => Promise<boolean>

export class TurnRequests<Request extends { id: string }, Reply> {
  private pending = new Map<string, { request: Request; reply: (value: Reply) => void }>()
  private readonly change: (items: Request[]) => void
  private readonly dismissed: Reply

  constructor(change: (items: Request[]) => void, dismissed: Reply) { this.change = change; this.dismissed = dismissed }

  request = (request: Omit<Request, 'id'>, signal: AbortSignal): Promise<Reply> => {
    if (signal.aborted || this.pending.size >= 8) return Promise.resolve(this.dismissed)
    const id = randomUUID()
    return new Promise(resolve => {
      const cancel = () => this.decide(id, this.dismissed)
      const reply = (value: Reply) => {
        signal.removeEventListener('abort', cancel)
        resolve(value)
      }
      this.pending.set(id, { request: { ...request, id } as Request, reply })
      signal.addEventListener('abort', cancel, { once: true })
      this.notify()
    })
  }

  lookup(id: string) { return this.pending.get(id)?.request }

  decide(id: string, value: Reply) {
    const item = this.pending.get(id)
    if (!item) return false
    this.pending.delete(id)
    item.reply(value)
    this.notify()
    return true
  }

  private notify() { this.change([...this.pending.values()].map(item => item.request)) }
}

export class ToolApprovals extends TurnRequests<ToolApproval, boolean> {
  constructor(change: (items: ToolApproval[]) => void) { super(change, false) }
}
