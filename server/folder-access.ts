import type { DatabaseSync } from 'node:sqlite'
import { folderRoles, type FolderGrants, type FolderRole, type Viewer } from '../src/domain.ts'

/** 取两个身份里权限更低的一档；任一方不可见则整体不可见。 */
function lowestRole(left?: FolderRole, right?: FolderRole): FolderRole | undefined {
  if (!left || !right) return undefined
  return folderRoles.indexOf(left) >= folderRoles.indexOf(right) ? left : right
}

export class FolderAccess {
  private db: DatabaseSync
  private readonly requireExplicit: boolean
  private hasLegacyDefaults?: boolean
  constructor(db: DatabaseSync, requireExplicit = false) { this.db = db; this.requireExplicit = requireExplicit }

  static readonly schema = `CREATE TABLE IF NOT EXISTS folder_sharing (
    folder TEXT PRIMARY KEY REFERENCES folders(id), owner TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS folder_grants (
    folder TEXT NOT NULL REFERENCES folder_sharing(folder), member TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('manage','edit','read')), position INTEGER NOT NULL,
    PRIMARY KEY(folder,member)
  );
  CREATE INDEX IF NOT EXISTS folder_member ON folder_grants(member,folder);
  CREATE TABLE IF NOT EXISTS folder_legacy_default (
    folder TEXT PRIMARY KEY REFERENCES folder_sharing(folder)
  );`

  role(folder: string, viewer?: Viewer): FolderRole | undefined {
    const own = this.identityRole(folder, viewer)
    // 身份预览是子集：真实登录者能看到的，再与对方能看到的取交集。
    // 不能直接替换成对方权限，否则预览会绕开真实登录者本来没有的授权。
    if (!viewer?.actual) return own
    return lowestRole(own, this.identityRole(folder, viewer.actual))
  }

  private identityRole(folder: string, viewer?: Viewer): FolderRole | undefined {
    if (!viewer || viewer.superuser) return 'manage'
    const defaultGrant = this.supportsLegacyDefault()
      ? ', EXISTS(SELECT 1 FROM folder_legacy_default d WHERE d.folder=f.folder) AS default_manage' : ''
    const row = this.db.prepare(`SELECT g.role${defaultGrant} FROM folder_sharing f LEFT JOIN folder_grants g
      ON g.folder=f.folder AND g.member=? WHERE f.folder=?`).get(viewer.id, folder)
    if (row?.default_manage === 1) return 'manage'
    return row ? (row.role as FolderRole | null) ?? undefined : this.requireExplicit ? undefined : 'manage'
  }

  private supportsLegacyDefault() {
    return this.hasLegacyDefaults ??= !!this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='folder_legacy_default'",
    ).get()
  }

  legacyDefault(folder: string) {
    return this.supportsLegacyDefault() &&
      !!this.db.prepare('SELECT 1 FROM folder_legacy_default WHERE folder=?').get(folder)
  }

  // Keep archive filtering in SQL so invisible entries do not consume pages.
  readableSessionFolderSql() {
    const visible = ['EXISTS(SELECT 1 FROM folder_grants g WHERE g.folder=s.folder AND g.member=?)']
    if (!this.requireExplicit) visible.push('NOT EXISTS(SELECT 1 FROM folder_sharing f WHERE f.folder=s.folder)')
    if (this.supportsLegacyDefault()) visible.push('EXISTS(SELECT 1 FROM folder_legacy_default d WHERE d.folder=s.folder)')
    return '(' + visible.join(' OR ') + ')'
  }

  owner(folder: string): string {
    return String(this.db.prepare('SELECT owner FROM folder_sharing WHERE folder=?').get(folder)?.owner ?? '')
  }

  read(folder: string): FolderGrants {
    const grants: FolderGrants = { manage: [], edit: [], read: [] }
    for (const row of this.db.prepare('SELECT member,role FROM folder_grants WHERE folder=? ORDER BY position').all(folder)) {
      grants[row.role as FolderRole].push(String(row.member))
    }
    return grants
  }

  replace(folder: string, grants: FolderGrants) {
    const seen = new Set<string>()
    const clean: FolderGrants = { manage: [], edit: [], read: [] }
    for (const role of folderRoles) for (const member of grants[role]) {
      if (!seen.has(member)) { seen.add(member); clean[role].push(member) }
    }
    const owner = clean.manage[0] ?? ''
    return this.install(folder, owner, clean)
  }

  install(folder: string, owner: string, clean: FolderGrants, legacyDefault = false) {
    this.db.prepare(`INSERT INTO folder_sharing VALUES (?,?) ON CONFLICT(folder) DO UPDATE SET owner=excluded.owner`).run(folder, owner)
    this.db.prepare('DELETE FROM folder_grants WHERE folder=?').run(folder)
    if (legacyDefault) this.db.prepare('INSERT OR IGNORE INTO folder_legacy_default VALUES (?)').run(folder)
    else if (this.supportsLegacyDefault()) this.db.prepare('DELETE FROM folder_legacy_default WHERE folder=?').run(folder)
    const save = this.db.prepare('INSERT INTO folder_grants VALUES (?,?,?,?)')
    for (const role of folderRoles) clean[role].forEach((member, index) => save.run(folder, member, role, index))
    return { id: folder, owner, permissions: clean }
  }
}
