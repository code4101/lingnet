import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { feedbackCategories, type FeedbackCategory } from '../src/domain.ts'
import { ServiceError } from './repository.ts'

const defaultDescriptions: Record<keyof typeof feedbackCategories, string> = {
  'ui-not-clean': '界面堆砌、留白不当、控件多余、版式难看',
  'not-finished': '留尾巴、把该自己做的事交还给人、以“要我做吗”收尾',
  unverified: '没跑测试、没看真实状态就说完成或下判断',
  'off-target': '答非所问、偏离原意、把转述当成要求',
  'scope-creep': '做了没要求的功能、改了不该改的地方',
  verbose: '重复说明、过程叙述、空占位文字',
  'broke-convention': '没遵守 AGENTS.md、记忆、skill 里写明的做法',
  'wrong-result': '代码、数据或结论本身不对',
}
const defaults: FeedbackCategory[] = (Object.keys(feedbackCategories) as (keyof typeof feedbackCategories)[]).map((key, rank) =>
  ({ key, label: feedbackCategories[key], rank, description: defaultDescriptions[key], archived: false, createdAt: 0, updatedAt: 0 }))

export class FeedbackCatalog {
  private readonly db: DatabaseSync
  private readonly available: boolean
  constructor(db: DatabaseSync) {
    this.db = db
    this.available = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='feedback_categories'").get()
  }

  initialize() {
    this.db.exec(`CREATE TABLE feedback_categories (
      key TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE, description TEXT NOT NULL,
      archived INTEGER NOT NULL CHECK(archived IN (0,1)), rank INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL
    );`)
    this.install(defaults)
  }

  static initialize(db: DatabaseSync) {
    const catalog = new FeedbackCatalog(db)
    if (!catalog.available) catalog.initialize()
  }

  static isDefaultRow(row: Record<string, unknown>) {
    return defaults.some(item => item.key === row.key && item.label === row.label && item.description === row.description &&
      item.rank === row.rank && row.archived === 0 && row.created === 0 && row.updated === 0)
  }

  list(): FeedbackCategory[] {
    if (!this.available) return defaults
    return this.db.prepare(`SELECT key,label,description,archived,rank,created AS createdAt,updated AS updatedAt
      FROM feedback_categories ORDER BY archived,rank,created,key`).all().map(row =>
      ({ ...row, archived: !!row.archived })) as unknown as FeedbackCategory[]
  }

  install(items: readonly FeedbackCategory[]) {
    this.db.exec('DELETE FROM feedback_categories')
    const insert = this.db.prepare('INSERT INTO feedback_categories VALUES (?,?,?,?,?,?,?)')
    for (const item of items) insert.run(item.key, item.label, item.description, Number(item.archived), item.rank, item.createdAt, item.updatedAt)
  }

  save(key: string | undefined, data: { label?: unknown; description?: unknown; archived?: unknown }) {
    const prior = key ? this.list().find(row => row.key === key) : undefined
    if (key && !prior) throw new ServiceError(404, '反馈类别不存在')
    const label = data.label === undefined ? prior?.label : typeof data.label === 'string' ? data.label.trim() : ''
    const description = data.description === undefined ? prior?.description ?? '' : data.description
    const archived = data.archived ?? prior?.archived ?? false
    if (!label || [...label].length > 40 || typeof description !== 'string' || typeof archived !== 'boolean' ||
      (data.archived !== undefined && typeof data.archived !== 'boolean')) throw new ServiceError(400, '反馈类别字段无效')
    const existing = this.db.prepare('SELECT key FROM feedback_categories WHERE label=?').get(label)?.key
    const now = Date.now()
    if (key && existing && existing !== key) throw new ServiceError(409, '已有同名类别')
    if (key) this.db.prepare('UPDATE feedback_categories SET label=?,description=?,archived=?,updated=? WHERE key=?')
      .run(label, description.trim(), Number(archived), now, key)
    else if (typeof existing === 'string') {
      key = existing
      this.db.prepare('UPDATE feedback_categories SET archived=0,updated=? WHERE key=?').run(now, key)
    } else {
      key = 'c-' + randomUUID().replaceAll('-', '')
      this.db.prepare(`INSERT INTO feedback_categories SELECT ?,?,?,0,COALESCE(MAX(rank),0)+1,?,? FROM feedback_categories`)
        .run(key, label, description.trim(), now, now)
    }
    return this.list().find(row => row.key === key)!
  }
}
