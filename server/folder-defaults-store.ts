import type { DatabaseSync } from 'node:sqlite'
import type { FolderRuntimeDefaultsByHarness, FolderSupplierSetting, Harness, RuntimeModels } from '../src/domain.ts'

export interface FolderDefaultsHost {
  db: DatabaseSync
  /** 只读快照可能缺表；缺表时对应默认值视为未设置。 */
  available: { runtime: boolean; supplier: boolean; permission: boolean }
  /** 分组自身运行时的模型与强度。 */
  baseRuntime(folder: string): { model?: string; effort?: string }
  checkedEffort(options: { model?: string | null; effort?: string | null }, model?: string | null,
    previous?: string | null, catalog?: RuntimeModels): string | null | undefined
}

/** 分组在不同运行时下的默认供应商、运行权限与模型强度覆盖。 */
export class FolderDefaultsStore {
  private readonly host: FolderDefaultsHost

  constructor(host: FolderDefaultsHost) {
    this.host = host
  }

  permission(folder: string, ai: Harness): string | undefined {
    if (!this.host.available.permission) return undefined
    return (this.host.db.prepare('SELECT mode FROM folder_permission_defaults WHERE folder=? AND harness=?').get(folder, ai)?.mode || undefined) as
      string | undefined
  }

  savePermission(folder: string, ai: Harness, value: string | null) {
    // An explicit reset must remain distinguishable from a value omitted by an older migration.
    this.host.db.prepare(`INSERT INTO folder_permission_defaults VALUES (?,?,?)
      ON CONFLICT(folder,harness) DO UPDATE SET mode=excluded.mode`).run(folder, ai, value ?? '')
  }

  supplier(folder: string, ai: Harness): FolderSupplierSetting | undefined {
    if (!this.host.available.supplier) return undefined
    const row = this.host.db.prepare('SELECT supplier,legacy_resource FROM folder_supplier_defaults WHERE folder=? AND harness=?')
      .get(folder, ai)
    return row ? this.supplierEntry(row) : undefined
  }

  saveSupplier(folder: string, ai: Harness, value: FolderSupplierSetting) {
    this.host.db.prepare(`INSERT INTO folder_supplier_defaults VALUES (?,?,?,?) ON CONFLICT(folder,harness)
      DO UPDATE SET supplier=excluded.supplier,legacy_resource=excluded.legacy_resource`)
      .run(folder, ai, 'supplier' in value ? value.supplier : null, 'legacyResource' in value ? value.legacyResource : null)
  }

  runtime(folder: string, ai: Harness, base: Harness): { model?: string; effort?: string } {
    if (ai === base) return this.host.baseRuntime(folder)
    if (!this.host.available.runtime) return {}
    const row = this.host.db.prepare('SELECT model,effort FROM folder_runtime_defaults WHERE folder=? AND harness=?').get(folder, ai)
    return row ? { model: (row.model ?? undefined) as string | undefined, effort: (row.effort ?? undefined) as string | undefined } : {}
  }

  hasRuntime(folder: string, ai: Harness): boolean {
    return this.host.available.runtime &&
      !!this.host.db.prepare('SELECT 1 FROM folder_runtime_defaults WHERE folder=? AND harness=?').get(folder, ai)
  }

  saveRuntime(folder: string, ai: Harness, options: { model?: string | null; effort?: string | null }, catalog?: RuntimeModels) {
    const current = this.host.db.prepare('SELECT model,effort FROM folder_runtime_defaults WHERE folder=? AND harness=?')
      .get(folder, ai) as { model: string | null; effort: string | null } | undefined
    const model = options.model === undefined ? current?.model : options.model
    const change = this.host.checkedEffort(options, model, current?.effort, catalog)
    const effort = change === undefined ? current?.effort : change
    this.host.db.prepare(`INSERT INTO folder_runtime_defaults VALUES (?,?,?,?) ON CONFLICT(folder,harness)
      DO UPDATE SET model=excluded.model,effort=excluded.effort`).run(folder, ai, model ?? null, effort ?? null)
  }

  all() {
    const runtime = new Map<string, FolderRuntimeDefaultsByHarness>()
    const supplier = new Map<string, Partial<Record<Harness, FolderSupplierSetting>>>()
    const permission = new Map<string, Partial<Record<Harness, string>>>()
    if (this.host.available.permission) {
      for (const row of this.host.db.prepare('SELECT * FROM folder_permission_defaults ORDER BY harness').iterate()) {
        if (!row.mode) continue
        const id = String(row.folder)
        const modes = permission.get(id) ?? {}
        modes[row.harness as Harness] = String(row.mode)
        permission.set(id, modes)
      }
    }
    if (this.host.available.supplier) {
      for (const row of this.host.db.prepare('SELECT * FROM folder_supplier_defaults ORDER BY harness').iterate()) {
        const id = String(row.folder)
        const defaults = supplier.get(id) ?? {}
        defaults[row.harness as Harness] = this.supplierEntry(row)
        supplier.set(id, defaults)
      }
    }
    if (this.host.available.runtime) {
      for (const row of this.host.db.prepare('SELECT * FROM folder_runtime_defaults ORDER BY harness').iterate()) {
        if (!row.model && !row.effort) continue
        const id = String(row.folder)
        const defaults = runtime.get(id) ?? {}
        defaults[row.harness as Harness] = { model: (row.model ?? undefined) as string | undefined,
          effort: (row.effort ?? undefined) as string | undefined }
        runtime.set(id, defaults)
      }
    }
    return { runtime, supplier, permission }
  }

  private supplierEntry(row: { supplier?: unknown; legacy_resource?: unknown }): FolderSupplierSetting {
    return typeof row.legacy_resource === 'string' ? { legacyResource: row.legacy_resource }
      : { supplier: typeof row.supplier === 'string' ? row.supplier : null }
  }
}
