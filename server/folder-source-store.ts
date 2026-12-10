import type { DatabaseSync } from 'node:sqlite'
import type { Folder } from '../src/domain.ts'

export const folderSourcesSchema = `CREATE TABLE IF NOT EXISTS folder_sources (
  folder TEXT PRIMARY KEY REFERENCES folders(id), source TEXT NOT NULL CHECK(source IN ('terminal','automatic','archive'))
);`

/** 系统分组（终端、自动、归档）的来源标记；只读快照缺表时按普通分组处理。 */
export class FolderSourceStore {
  private readonly db: DatabaseSync
  private readonly available: boolean

  constructor(db: DatabaseSync, available: boolean) {
    this.db = db
    this.available = available
  }

  source(folder: string): Folder['source'] | undefined {
    return this.available
      ? this.db.prepare('SELECT source FROM folder_sources WHERE folder=?').get(folder)?.source as Folder['source'] : undefined
  }

  save(folder: string, source: NonNullable<Folder['source']>) {
    this.db.prepare('INSERT INTO folder_sources (folder,source) VALUES (?,?)').run(folder, source)
  }
}
