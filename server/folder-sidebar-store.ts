import type { DatabaseSync } from 'node:sqlite'
import type { FolderSidebarSettings, Harness } from '../src/domain.ts'

/** 分组在侧栏中的首选运行时与显示数量；未设置的字段保持原值。 */
export class FolderSidebarStore {
  private readonly db: DatabaseSync
  private readonly available: boolean

  constructor(db: DatabaseSync, available: boolean) {
    this.db = db
    this.available = available
  }

  all(): Map<string, FolderSidebarSettings> {
    if (!this.available) return new Map()
    return new Map(this.db.prepare('SELECT * FROM folder_sidebar').all().map(row =>
      [String(row.folder), this.decode(row)]))
  }

  settings(folder: string): FolderSidebarSettings | undefined {
    const row = this.db.prepare('SELECT harness,display_limit FROM folder_sidebar WHERE folder=?').get(folder)
    return row ? this.decode(row) : undefined
  }

  save(folder: string, { preferredHarness, displayLimit }: FolderSidebarSettings) {
    if (preferredHarness === undefined && displayLimit === undefined) return
    this.db.prepare(`INSERT INTO folder_sidebar VALUES (?,?,?) ON CONFLICT(folder) DO UPDATE SET
      harness=COALESCE(excluded.harness,folder_sidebar.harness), display_limit=COALESCE(excluded.display_limit,folder_sidebar.display_limit)`)
      .run(folder, preferredHarness ?? null, displayLimit ?? null)
  }

  private decode(row: Record<string, unknown>): FolderSidebarSettings {
    return { preferredHarness: (row.harness ?? undefined) as Harness | undefined,
      displayLimit: (row.display_limit ?? undefined) as number | undefined }
  }
}
