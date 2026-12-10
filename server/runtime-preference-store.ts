import type { DatabaseSync } from 'node:sqlite'
import { emptyRuntimePreferences, type RuntimeChoice, type RuntimePreferences } from '../src/runtime-preferences.ts'
import type { Harness, Viewer } from '../src/domain.ts'

interface RuntimePreferenceRow {
  supplier: string
  model: string
  effort: string
  selection_order: number
}

/** 运行时档位偏好的仓储端口；表结构与迁移仍由 Repository 负责。 */
export interface RuntimePreferenceStoreHost {
  db: DatabaseSync
  /** 只读快照可能没有偏好在表，缺表时按空偏好读取。 */
  available: boolean
  atomic<T>(operation: () => T): T
}

/** `runtime_preferences` 与导入标记的读取、导入和最近选择写入。 */
export class RuntimePreferenceStore {
  private readonly host: RuntimePreferenceStoreHost

  constructor(host: RuntimePreferenceStoreHost) {
    this.host = host
  }

  preferences(ai: Harness, viewer?: Viewer): RuntimePreferences {
    if (!this.host.available) return emptyRuntimePreferences
    const rows = this.host.db.prepare(`SELECT supplier, model, effort, selection_order FROM runtime_preferences
      WHERE owner=? AND ai=? ORDER BY selection_order DESC, supplier, model`).all(viewer?.id ?? '', ai) as unknown as
      RuntimePreferenceRow[]
    const suppliers = new Map<string, { model: string; efforts: Map<string, string> }>()
    for (const row of rows) {
      let branch = suppliers.get(row.supplier)
      if (!branch) {
        branch = { model: row.model, efforts: new Map() }
        suppliers.set(row.supplier, branch)
      }
      branch.efforts.set(row.model, row.effort)
    }
    return { supplier: rows[0] && rows[0].selection_order >= 0 ? rows[0].supplier : null, suppliers: Object.fromEntries([...suppliers].map(([supplier, branch]) =>
      [supplier, { model: branch.model, efforts: Object.fromEntries(branch.efforts) }])) }
  }

  imported(ai: Harness, viewer: Viewer) {
    return !!this.host.db.prepare('SELECT 1 FROM runtime_preference_imports WHERE owner=? AND ai=?').get(viewer.id, ai)
  }

  import(ai: Harness, snapshot: RuntimePreferences, viewer: Viewer) {
    this.host.atomic(() => {
      if (this.imported(ai, viewer)) return
      const insert = this.host.db.prepare('INSERT OR IGNORE INTO runtime_preferences VALUES (?,?,?,?,?,?)')
      for (const [supplier, branch] of Object.entries(snapshot.suppliers)) {
        for (const [model, effort] of Object.entries({ [branch.model]: '', ...branch.efforts })) {
          const order = model !== branch.model ? -2 : snapshot.supplier === supplier ? 0 : -1
          insert.run(viewer.id, ai, supplier, model, effort, order)
        }
      }
      this.host.db.prepare('INSERT INTO runtime_preference_imports VALUES (?,?)').run(viewer.id, ai)
    })
  }

  remember(ai: Harness, choice: RuntimeChoice, previous?: RuntimeChoice, viewer?: Viewer) {
    this.host.atomic(() => this.writeChoice(ai, choice, previous, viewer))
  }

  /** 供已持有事务的调用方复用，保持原有嵌套语义。 */
  writeChoice(ai: Harness, choice: RuntimeChoice, previous?: RuntimeChoice, viewer?: Viewer) {
    const owner = viewer?.id ?? ''
    const nextOrder = Number(this.host.db.prepare(`SELECT COALESCE(MAX(selection_order),0)+1 AS next_order
      FROM runtime_preferences WHERE owner=? AND ai=? AND selection_order>=0`).get(owner, ai)?.next_order)
    if (previous) {
      // A newly observed branch becomes the supplier's last model before the explicit new choice wins.
      this.host.db.prepare(`INSERT OR IGNORE INTO runtime_preferences VALUES (?,?,?,?,?,?)`)
        .run(owner, ai, previous.supplier ?? '', previous.model ?? '', previous.effort ?? '', nextOrder)
    }
    this.host.db.prepare(`INSERT INTO runtime_preferences VALUES (?,?,?,?,?,?)
      ON CONFLICT(owner,ai,supplier,model) DO UPDATE SET effort=excluded.effort, selection_order=excluded.selection_order`)
      .run(owner, ai, choice.supplier ?? '', choice.model ?? '', choice.effort ?? '', nextOrder + 1)
  }
}
