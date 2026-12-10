import type { DatabaseSync } from 'node:sqlite'

export interface DraftTitleReceipt {
  name: string
  revision: number
}

/** 草稿标题回执的仓储端口；表结构与迁移仍由 Repository 负责。 */
export interface DraftTitleReceiptStoreHost {
  db: DatabaseSync
}

/**
 * `draft_title_receipts` 只记录首条消息对应的标题回执。
 * 写入与读取都发生在调用方已有的事务里，因此这里不再开启事务。
 */
export class DraftTitleReceiptStore {
  private readonly host: DraftTitleReceiptStoreHost

  constructor(host: DraftTitleReceiptStoreHost) {
    this.host = host
  }

  create(item: string, session: string, name: string, revision: number) {
    this.host.db.prepare('INSERT INTO draft_title_receipts VALUES (?,?,?,?)').run(item, session, name, revision)
  }

  find(item: string, session: string): DraftTitleReceipt | undefined {
    return this.host.db.prepare('SELECT name,revision FROM draft_title_receipts WHERE item=? AND session=?')
      .get(item, session) as unknown as DraftTitleReceipt | undefined
  }

  update(item: string, name: string, revision: number) {
    this.host.db.prepare('UPDATE draft_title_receipts SET name=?,revision=? WHERE item=?').run(name, revision, item)
  }

  removeSession(session: string) {
    this.host.db.prepare('DELETE FROM draft_title_receipts WHERE session=?').run(session)
  }
}
