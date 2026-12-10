import type { DatabaseSync } from 'node:sqlite'
import { chatRetryMax, chatRetryMaxSeconds, type ChatRetryPolicy, type ChatRetrySettings } from '../src/chat-retry.ts'
import { ServiceError } from './service-error.ts'

interface ChatRetryRow {
  retry_limit: number | null
  delay_ms: number | null
  revision: number
}

/** 自动继续设置的仓储端口；表结构与迁移仍由 Repository 负责。 */
export interface ChatRetryStoreHost {
  db: DatabaseSync
  /** 只读快照可能没有该表，缺表时按默认值读取。 */
  available: boolean
  atomic<T>(operation: () => T): T
}

/** `chat_retry_settings` 只有一个 slot，读写、校验与版本冲突都收在这里。 */
export class ChatRetryStore {
  private readonly host: ChatRetryStoreHost

  constructor(host: ChatRetryStoreHost) {
    this.host = host
  }

  private saved() {
    if (!this.host.available) return undefined
    return this.host.db.prepare('SELECT retry_limit,delay_ms,revision FROM chat_retry_settings WHERE slot=1').get() as
      ChatRetryRow | undefined
  }

  settings(defaults: ChatRetryPolicy): ChatRetrySettings {
    const row = this.saved()
    return { limit: row?.retry_limit ?? defaults.limit, delayMs: row?.delay_ms ?? defaults.delayMs, revision: row?.revision ?? 0 }
  }

  save(defaults: ChatRetryPolicy, input: unknown): ChatRetrySettings {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ServiceError(422, '自动继续配置无效')
    const { expectedRevision, changes } = input as { expectedRevision?: unknown; changes?: unknown }
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
        !changes || typeof changes !== 'object' || Array.isArray(changes)) throw new ServiceError(422, '自动继续配置无效')
    const keys = Object.keys(changes)
    if (!keys.length || keys.some(key => key !== 'limit' && key !== 'delayMs')) throw new ServiceError(422, '自动继续配置字段无效')
    const { limit, delayMs } = changes as { limit?: unknown; delayMs?: unknown }
    if ('limit' in changes && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0 || limit > chatRetryMax)) {
      throw new ServiceError(422, `自动继续次数须为 0 至 ${chatRetryMax} 的整数`)
    }
    if ('delayMs' in changes && (typeof delayMs !== 'number' || !Number.isInteger(delayMs) || delayMs % 1000 !== 0 ||
        delayMs < 1000 || delayMs > chatRetryMaxSeconds * 1000)) {
      throw new ServiceError(422, `重试间隔须为 1 至 ${chatRetryMaxSeconds} 秒的整数`)
    }
    return this.host.atomic(() => {
      const current = this.saved()
      const revision = current?.revision ?? 0
      if (revision !== expectedRevision) throw new ServiceError(409, '自动继续设置已更新，请刷新后修改')
      this.host.db.prepare(`INSERT INTO chat_retry_settings VALUES (1,?,?,?)
        ON CONFLICT(slot) DO UPDATE SET retry_limit=excluded.retry_limit,delay_ms=excluded.delay_ms,revision=excluded.revision`)
        .run(typeof limit === 'number' ? limit : current?.retry_limit ?? null,
          typeof delayMs === 'number' ? delayMs : current?.delay_ms ?? null, revision + 1)
      return this.settings(defaults)
    })
  }
}
