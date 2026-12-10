import type { DatabaseSync } from 'node:sqlite'
import type { FolderSort } from '../src/domain.ts'

/** 分组在侧栏中的排列与可见性；权限和组内会话归属仍由调用方处理。 */
export class FolderLayoutStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  /** 当前可见分组的顺序；没有布局记录的分组仍按创建顺序排在末尾。 */
  order(): string[] {
    return this.db.prepare(`SELECT f.id FROM folders f LEFT JOIN folder_layout l ON l.folder=f.id
      WHERE COALESCE(l.removed,0)=0 ORDER BY l.rank IS NULL,l.rank,f.rowid`).all().map(row => String(row.id))
  }

  create(folder: string, rank: number, sort: FolderSort) {
    this.db.prepare('INSERT INTO folder_layout (folder,rank,sort) VALUES (?,?,?)').run(folder, rank, sort)
  }

  sort(folder: string, sort: FolderSort) {
    this.db.prepare('INSERT INTO folder_layout (folder,sort) VALUES (?,?) ON CONFLICT(folder) DO UPDATE SET sort=excluded.sort').run(folder, sort)
  }

  rank(order: readonly string[]) {
    const update = this.db.prepare(`INSERT INTO folder_layout (folder,rank) VALUES (?,?)
      ON CONFLICT(folder) DO UPDATE SET rank=excluded.rank WHERE rank IS NOT excluded.rank`)
    order.forEach((folder, rank) => update.run(folder, rank))
  }

  hide(folder: string) {
    this.db.prepare(`INSERT INTO folder_layout (folder,removed) VALUES (?,1)
      ON CONFLICT(folder) DO UPDATE SET removed=1`).run(folder)
  }
}
