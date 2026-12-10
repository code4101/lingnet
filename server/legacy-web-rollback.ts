import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, open, readFile, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { folderRoles, harnesses, keyOf, validFolderDisplayLimit, type Attachment, type FolderGrants, type FolderRuntimeDefaultsByHarness, type FolderSidebarSettings, type FolderSort, type Harness, type QueueControl, type QueueItem,
  type QueuePlanSource, type SessionRef } from '../src/domain.ts'
import { checkedLegacyAcl } from './legacy-acl.ts'
import { legacySupplierMappingDigest, readLegacySupplierMapping } from './legacy-combination.ts'
import { legacyQueueControl, legacyTriggerOptions } from './legacy-outbox.ts'
import { legacyBatchRollbackEvidence } from './legacy-stage.ts'
import { changedLegacyWebScope } from './legacy-web-rollback-scope.ts'
import { projectLegacyWebCards } from './legacy-web-rollback-cards.ts'
import { projectLegacyWebDocuments } from './legacy-web-rollback-documents.ts'
import { projectLegacyWebFavorites } from './legacy-web-rollback-favorites.ts'
import { projectLegacyWebComments } from './legacy-web-rollback-comments.ts'
import { projectQueueComments } from './legacy-web-rollback-queue-comments.ts'
import { projectLegacyFeedbackCategories } from './legacy-web-rollback-categories.ts'
import { projectLegacyTriggerChanges } from './legacy-trigger-rollback.ts'
import { projectInheritedTerminalRollback } from './legacy-terminal-inherited-rollback.ts'
import { projectLegacyTerminalComments, projectLegacyTerminalRollback, projectTerminalQueueOrder } from './legacy-terminal-rollback.ts'
import { projectTerminalModelSettings } from './terminal-model-control.ts'
import { projectTerminalAutoPlans, terminalPlanFolder } from './terminal-queue-plans.ts'
import { triggerReceiptPrefix } from './session-triggers.ts'
import { knownLegacyPermission } from './legacy-native-permissions.ts'
import type { LegacyFolderDefaults } from './legacy-folder-repair.ts'
import { FolderAccess } from './folder-access.ts'
import { Repository } from './repository.ts'
import { combinationSupplier, validEffort, validModelId } from './runtime-model.ts'
import { databaseName, verifyWorkspace, workspaceFileDigest } from './storage-snapshot.ts'

const format = 'lingnet-web-session-rollback-v1'
const maxBytes = 128 * 1024 * 1024
const maxAttachmentBytes = 24 * 1024 * 1024 // The forward legacy reader uses the same per-file ceiling.
const maxAttachments = 20
const cursorLimit = 1_000_000_000
type Row = Record<string, SQLOutputValue>
type WireAttachment = Attachment & { sha256: string; base64: string }
type RollbackFile = Attachment & { bytes: Uint8Array; sourceType?: string }
type AttachmentBudget = { remaining: number }
type WithAttachments = { attachments?: WireAttachment[] }
type Message = WithAttachments & { id: string; role: 'user' | 'assistant'; text: string; createdAt: number; model?: string }
type Identity = { id: string; requestId: string }
type WireControlFields = { kind: 'pause'; options: { resume_at?: number } } |
  { kind: 'model'; options: Partial<Record<typeof runtimeBaseKeys[number], string>> }
type WireControl = WireControlFields & {
  expectedOptions?: WireControlFields['options']; submittedOptions?: WireControlFields['options']
}
type TriggerIdentity = Identity & { trigger?: string | null; legacyTrigger?: NonNullable<ReturnType<typeof legacyTriggerOptions>>['options'] }
type DeliveryIdentity = TriggerIdentity & { guide?: 'legacy' | 'new'; expectedNotBefore?: number; submittedNotBefore?: number }
type Pending = DeliveryIdentity & WithAttachments & { text: string; createdAt: number; notBefore?: number; control?: WireControl }
type Retired = Identity & WithAttachments & { text: string; createdAt: number; settledAt: number; existing: boolean;
  branch: SessionRef & { item: string } }
type PlanInput = { id: string; text: string; attachments: (Attachment & { sha256: string })[];
  fingerprint: string; createdAt: number; prior?: string; unsealed?: true }
type PlanBranch = { source: string; session: SessionRef; primary: string; task: string; created: number;
  identity: Identity; inputs: PlanInput[]; companionReceipts: string[]; attachmentSession: SessionRef; consumedBy?: PlanBranch }
type SettledControl = Identity & { text: ''; createdAt: number; control: WireControl; settledAt: number; removed?: true }
type Completed = DeliveryIdentity & { messages: Message[] }
type CancelledTrigger = TriggerIdentity & { text: string; createdAt: number; cancelledAt: number }
const runtimeKeys = ['model', 'effort', 'cwd', 'permission_mode'] as const
const runtimeBaseKeys = [...runtimeKeys, 'resource'] as const
type RuntimePatch = { expected: Partial<Record<typeof runtimeBaseKeys[number], string>>;
  changes: Partial<Record<typeof runtimeBaseKeys[number], string | null>> }
type AutoPlanSettings = { model: string; effort: string; resource: string }
type AutoPlanPatch = { expected: AutoPlanSettings | null; current: AutoPlanSettings | null }
type SupplierMapping = Awaited<ReturnType<typeof readLegacySupplierMapping>>
type Session = SessionRef & { folder: string; name: string; base: number | null; completed: Completed[]; queue: Pending[];
  automatic?: true; planSources?: readonly QueuePlanSource[];
  prefixSha256?: string;
  prefixToolSha256?: string;
  reopened?: true;
  nameChange?: { expected: string | null }; runtime?: RuntimePatch; settledControls?: SettledControl[];
  cancelledTriggers?: CancelledTrigger[];
  queuePause?: { expected: boolean; paused: boolean }; retired?: Retired[] }
type Evidence = Awaited<ReturnType<typeof legacyBatchRollbackEvidence>>
type Placement = SessionRef & { parent: SessionRef | null }
type FolderBaseline = { name: string; owner: string; configured: boolean; grants: FolderGrants }
type FolderPlacement = { folder: string; expected: Placement[]; current: Placement[]; archived?: SessionRef[];
  baseline: FolderBaseline | null }
type FolderEdits = { folders: ReadonlySet<string>; folderOrder: boolean; deleted: ReadonlySet<string>;
  access: ReadonlySet<string>; created: ReadonlySet<string>; repair: ReadonlyMap<string, LegacyFolderDefaults>; mapping?: SupplierMapping }
type FolderState = FolderSidebarSettings & { name: string; sort: FolderSort; cwd: string | null; model: string | null; effort: string | null;
  runtimeDefaults?: FolderRuntimeDefaultsByHarness; resources?: Partial<Record<Harness, string>>;
  permissionModes?: Partial<Record<Harness, string>> }
type FolderPatch = { folder: string; baseline: FolderBaseline; harness: SessionRef['ai'];
  expected: FolderState; current: FolderState }
type FolderDeletion = Omit<FolderPatch, 'current'>
type ExplicitFolderAcl = Omit<FolderBaseline, 'name'>
type AccessPatch = { folder: string; baseline: FolderBaseline; current: ExplicitFolderAcl }
type FolderCreation = { folder: string; harness: SessionRef['ai']; current: FolderState; access: ExplicitFolderAcl }
const folderSorts = new Set<FolderSort>(['created-asc', 'created-desc', 'updated-asc', 'updated-desc'])

function requireEvidence(value: unknown, label: string): asserts value {
  if (!value) throw new Error('网页会话回切：' + label)
}

function validKey(value: unknown, min = 1, max = 160): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max &&
    /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._-]/.test(value)
}

// Match Python str.strip(), including the four ASCII information separators.
const pythonSpace = /^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g
function wireText(value: unknown, limit: number, label: string, normalized = false, allowEmpty = false): string {
  const stripped = typeof value === 'string' ? value.replace(pythonSpace, '') : ''
  requireEvidence(typeof value === 'string' && (stripped || (allowEmpty && value === '')) && !value.includes('\0') &&
    (value.length <= limit || [...value].length <= limit) && (!normalized || stripped === value), '文本超限或格式无效 ' + label)
  return value
}

function millis(value: unknown, label: string): number {
  requireEvidence(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15, '时间无效 ' + label)
  return value
}

// Preserve the display name. The old importer generates a separate, portable storage path.
const unsafeFilename = /[/\\\x00-\x1f\x7f-\x9f\p{Cs}]|^\.{1,2}$/u
const mimeType = /^[A-Za-z0-9!#$&^.+_-]+\/[A-Za-z0-9!#$&^.+_-]+$/

function attachmentRefs(value: SQLOutputValue, label: string): Attachment[] {
  let refs: unknown
  try { refs = typeof value === 'string' && JSON.parse(value) }
  catch { throw new Error('网页会话回切：附件描述无效 ' + label) }
  requireEvidence(Array.isArray(refs) && refs.length <= maxAttachments, '附件列表无效或超限 ' + label)
  const ids = new Set<string>()
  return refs.map((ref: unknown) => {
    requireEvidence(ref && typeof ref === 'object' && Object.keys(ref).length === 4 &&
      'id' in ref && 'name' in ref && 'type' in ref && 'size' in ref, '附件描述无效 ' + label)
    const { id, name, type, size } = ref
    requireEvidence(validKey(id) && !ids.has(id), '附件编号无效或重复 ' + label)
    requireEvidence(typeof name === 'string' && name.replace(pythonSpace, '') &&
      Buffer.byteLength(name) <= 1024 && !unsafeFilename.test(name), '附件名称不安全 ' + label)
    requireEvidence(typeof type === 'string' && type.length <= 100 && !/[\r\n]/.test(type) &&
      mimeType.test(type), '附件类型无效 ' + label)
    requireEvidence(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 &&
      size <= maxAttachmentBytes, '附件长度无效或超过 24 MiB ' + label)
    ids.add(id)
    return { id, name, type, size }
  })
}

function readAttachments(db: DatabaseSync, value: SQLOutputValue, session: string, label: string,
  budget?: AttachmentBudget): RollbackFile[] {
  const refs = attachmentRefs(value, label)
  if (!refs.length) return []
  if (budget) {
    budget.remaining -= refs.reduce((size, file) => size + 4 * Math.ceil(file.size / 3), 0)
    requireEvidence(budget.remaining >= 0, '回切包超过 128 MiB')
  }
  // Bound the BLOB read by the validated reference length and require an explicit owner.
  const owned = db.prepare(`SELECT a.name,a.type,a.bytes FROM attachments a JOIN attachment_owners o ON o.attachment=a.id
    WHERE a.id=? AND o.session=? AND typeof(a.bytes)='blob' AND length(a.bytes)=?`)
  const original = table(db, 'attachment_source_types')
    ? db.prepare('SELECT type FROM attachment_source_types WHERE attachment=?') : undefined
  return refs.map(ref => {
    const row = owned.get(ref.id, session, ref.size)
    requireEvidence(row?.bytes instanceof Uint8Array && row.name === ref.name && row.type === ref.type,
      '附件缺失、归属或内容描述不符 ' + label + ' ' + ref.id)
    const type = original?.get(ref.id)?.type
    return { ...ref, bytes: row.bytes, ...(typeof type === 'string' ? { sourceType: type } : {}) }
  })
}

function encodeAttachments(files: RollbackFile[]): WithAttachments {
  if (!files.length) return {}
  return { attachments: files.map(({ id, name, type, size, bytes }) => ({
    id, name, type, size, sha256: createHash('sha256').update(bytes).digest('hex'),
    base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
  })) }
}

function selection(input: unknown) {
  const explicit = input && typeof input === 'object' && !Array.isArray(input)
    ? input as { sessions?: unknown; folders?: unknown; folderOrder?: unknown; folderAccess?: unknown; accounts?: unknown;
      allWebChanges?: unknown; nativeContinuity?: unknown } : { sessions: input }
  const accounts = explicit.accounts === undefined ? [] : explicit.accounts
  requireEvidence(Array.isArray(accounts) && accounts.length <= 10_000, '回切账号映射格式无效')
  requireEvidence(explicit.nativeContinuity === undefined || typeof explicit.nativeContinuity === 'boolean', '原生回切选项须为布尔值')
  const nativeContinuity = explicit.nativeContinuity === true
  if (explicit.allWebChanges === true) {
    requireEvidence(Object.keys(explicit).every(key => ['allWebChanges', 'accounts', 'nativeContinuity'].includes(key)), '自动回切范围不能混用手工选择')
    return { sessions: [] as SessionRef[], folders: new Set<string>(), access: new Set<string>(),
      accounts, folderOrder: false, allWebChanges: true, nativeContinuity }
  }
  requireEvidence(Object.keys(explicit).every(key => ['sessions', 'folders', 'folderOrder', 'folderAccess', 'accounts', 'nativeContinuity'].includes(key)) &&
    Array.isArray(explicit.sessions) && (explicit.folderOrder === undefined || typeof explicit.folderOrder === 'boolean'),
    '回切范围无效')
  function folderIds(input: unknown) {
    const rows = input === undefined ? [] : input
    requireEvidence(Array.isArray(rows) && rows.length <= 1024 && rows.every(id => validKey(id)) &&
      new Set(rows).size === rows.length, '分组选择格式无效')
    return new Set<string>(rows)
  }
  const folders = folderIds(explicit.folders), access = folderIds(explicit.folderAccess)
  requireEvidence(explicit.sessions.length || folders.size || explicit.folderOrder || access.size, '须明确选择会话或分组')
  const keys = new Set<string>()
  const sessions = explicit.sessions.map((row: unknown): SessionRef => {
    requireEvidence(row && typeof row === 'object' && Object.keys(row).length === 2 && 'ai' in row && 'id' in row &&
      (row.ai === 'codex' || row.ai === 'claude-code' || row.ai === 'dsh') && validKey(row.id), '会话选择格式无效')
    const target: SessionRef = { ai: row.ai, id: row.id }
    const key = keyOf(target)
    requireEvidence(!keys.has(key), '重复选择 ' + key)
    keys.add(key)
    return target
  })
  return { sessions: sessions.sort((left, right) => keyOf(left) < keyOf(right) ? -1 : 1),
    folders, access, accounts, folderOrder: explicit.folderOrder === true, allWebChanges: false, nativeContinuity }
}

function table(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
}

function related(db: DatabaseSync, name: string, column: string, id: string) {
  return table(db, name) ? db.prepare(`SELECT * FROM ${name} WHERE ${column}=? ORDER BY rowid`).all(id) : []
}

function unchanged(before: DatabaseSync, after: DatabaseSync, names: string[], column: string, id: string) {
  for (const name of names) {
    requireEvidence(isDeepStrictEqual(related(before, name, column, id), related(after, name, column, id)),
      '无法迁回的数据变更 ' + name + ' ' + id)
  }
}

function member(db: DatabaseSync, name: string, column: string, key: string) {
  return related(db, name, column, key)[0]
}

function folderState(db: DatabaseSync, folder: string, row: Row, mapping?: SupplierMapping): FolderState {
  const sort = member(db, 'folder_layout', 'folder', folder)?.sort ?? 'created-asc'
  requireEvidence(typeof sort === 'string' && folderSorts.has(sort as FolderSort), '分组排序无效 ' + folder)
  const cwd = member(db, 'folder_locations', 'folder', folder)?.cwd ?? null
  const model = member(db, 'folder_models', 'folder', folder)?.model ?? null
  const effort = member(db, 'folder_efforts', 'folder', folder)?.effort ?? null
  const sidebar = member(db, 'folder_sidebar', 'folder', folder)
  const preferredHarness = sidebar?.harness ?? undefined, displayLimit = sidebar?.display_limit ?? undefined
  requireEvidence(cwd === null || (typeof cwd === 'string' && cwd.length <= 4096 &&
    /^(?:[A-Za-z]:[/\\]|\\\\|\/)/.test(cwd) && !/[\u0000-\u001f\u007f]/.test(cwd)), '分组默认目录无效 ' + folder)
  requireEvidence(model === null || (typeof model === 'string' && [...model].length <= 200 && !model.includes('\0')),
    '分组默认模型无效 ' + folder)
  requireEvidence(effort === null || (typeof effort === 'string' && [...effort].length <= 200 && !effort.includes('\0')),
    '分组默认思考强度无效 ' + folder)
  requireEvidence(preferredHarness === undefined || harnesses.includes(preferredHarness as Harness), '分组默认运行器无效 ' + folder)
  requireEvidence(displayLimit === undefined || validFolderDisplayLimit(displayLimit), '分组显示数量无效 ' + folder)
  const runtimeDefaults: FolderRuntimeDefaultsByHarness = {}
  for (const options of related(db, 'folder_runtime_defaults', 'folder', folder)) {
    const ai = options.harness as Harness
    requireEvidence(harnesses.includes(ai) && ai !== row.harness, '分组附加运行器无效 ' + folder)
    const { model, effort } = options
    if (model === null && effort === null) continue
    requireEvidence([model, effort].every(value => value === null || (typeof value === 'string' &&
      value.length > 0 && [...value].length <= 200 && !value.includes('\0'))) && (model || effort), '分组运行器配置无效 ' + folder)
    runtimeDefaults[ai] = { ...(typeof model === 'string' ? { model } : {}), ...(typeof effort === 'string' ? { effort } : {}) }
  }
  const resources: NonNullable<FolderState['resources']> = {}
  for (const option of related(db, 'folder_supplier_defaults', 'folder', folder)) {
    const ai = option.harness as Harness
    requireEvidence(harnesses.includes(ai), '分组供应的运行器无效 ' + folder)
    let resource = option.legacy_resource
    if (resource === null) {
      const supplier = option.supplier ?? 'default'
      const candidates = [...mapping?.get(ai) ?? []].filter(([, id]) => id === supplier)
      requireEvidence(candidates.length === 1, '分组供应缺少唯一旧版反向映射 ' + folder)
      resource = candidates[0]![0]
    }
    requireEvidence(typeof resource === 'string' && [...resource].length <= 200 && !/[\x00-\x1f\x7f]/.test(resource),
      '旧版分组供应无效 ' + folder)
    resources[ai] = resource
  }
  const permissionModes: NonNullable<FolderState['permissionModes']> = {}
  for (const record of related(db, 'folder_permission_defaults', 'folder', folder)) {
    const ai = record.harness as Harness
    const mode = record.mode
    if (mode === '') continue
    requireEvidence(harnesses.includes(ai) && typeof mode === 'string' && mode.length > 0 && [...mode].length <= 100 &&
      !/[\x00-\x1f\x7f]/.test(mode), '旧版分组运行权限无效 ' + folder)
    permissionModes[ai] = mode
  }
  return { name: wireText(row.name, 200, folder), sort: sort as FolderSort, cwd, model, effort,
    ...(preferredHarness !== undefined ? { preferredHarness: preferredHarness as Harness } : {}),
    ...(displayLimit !== undefined ? { displayLimit } : {}),
    ...(Object.keys(runtimeDefaults).length ? { runtimeDefaults } : {}),
    ...(Object.keys(resources).length ? { resources } : {}),
    ...(Object.keys(permissionModes).length ? { permissionModes } : {}) }
}

function withLegacyFolderDefaults(state: FolderState, defaults?: LegacyFolderDefaults): FolderState {
  if (!defaults) return state
  const { preferredHarness, displayLimit, runtimeDefaults, supplierDefaults, permissionDefaults } = defaults
  const resources: NonNullable<FolderState['resources']> = {}
  for (const ai of harnesses) {
    const setting = supplierDefaults?.[ai]
    if (setting && 'legacyResource' in setting) resources[ai] = setting.legacyResource
  }
  return { ...state,
    ...(state.preferredHarness === undefined && preferredHarness !== undefined ? { preferredHarness } : {}),
    ...(state.displayLimit === undefined && displayLimit !== undefined ? { displayLimit } : {}),
    ...(runtimeDefaults && { runtimeDefaults: { ...runtimeDefaults, ...state.runtimeDefaults } }),
    ...(supplierDefaults && { resources: { ...resources, ...state.resources } }),
    ...(permissionDefaults && { permissionModes: { ...permissionDefaults, ...state.permissionModes } }) }
}

function verifyWebFolder(before: DatabaseSync, after: DatabaseSync, folder: string, edits: FolderEdits) {
  const old = member(before, 'folders', 'id', folder), now = member(after, 'folders', 'id', folder)
  const oldLayout = member(before, 'folder_layout', 'folder', folder)
  const newLayout = member(after, 'folder_layout', 'folder', folder)
  requireEvidence(folder !== 'unassigned' && old && now &&
    !member(before, 'folder_sources', 'folder', folder) && !member(after, 'folder_sources', 'folder', folder) &&
    !oldLayout?.removed && !!newLayout?.removed === edits.deleted.has(folder), '目标不属于所选旧普通网页分组 ' + folder)
  requireEvidence(old.harness === now.harness && old.color === now.color, '无法迁回的分组运行器或颜色 ' + folder)
  if (!edits.folders.has(folder)) {
    requireEvidence(old.name === now.name && (oldLayout?.sort ?? 'created-asc') === (newLayout?.sort ?? 'created-asc'),
      '须明确选择有设置变更的分组 ' + folder)
    const repair = edits.repair.get(folder)
    if (repair) {
      requireEvidence(isDeepStrictEqual(withLegacyFolderDefaults(folderState(before, folder, old, edits.mapping), repair),
        folderState(after, folder, now, edits.mapping)), '须明确选择有设置变更的分组 ' + folder)
    } else {
      unchanged(before, after, ['folder_locations', 'folder_models', 'folder_efforts', 'folder_sidebar',
        'folder_supplier_defaults'], 'folder', folder)
      for (const [table, isSet] of [
        ['folder_runtime_defaults', (row: Row) => row.model !== null || row.effort !== null],
        ['folder_permission_defaults', (row: Row) => row.mode !== ''],
      ] as const) requireEvidence(isDeepStrictEqual(related(before, table, 'folder', folder).filter(isSet),
        related(after, table, 'folder', folder).filter(isSet)), '须明确选择有设置变更的分组 ' + folder)
    }
  }
  requireEvidence(edits.folderOrder || (oldLayout?.rank ?? null) === (newLayout?.rank ?? null), '须明确选择分组顺序 ' + folder)
  if (!edits.access.has(folder)) unchanged(before, after, ['folder_sharing', 'folder_grants', 'folder_legacy_default'], 'folder', folder)
  return { old, now }
}

function folderBaseline(proof: Evidence['folders'][number] | undefined, folder: string): FolderBaseline {
  requireEvidence(proof?.acl && typeof proof.acl.configured === 'boolean', '分组缺少旧版权限基线 ' + folder)
  const { owner, configured, grants } = proof.acl
  return { name: proof.source.name, owner, configured, grants }
}

function accountId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
}

function rollbackAccounts(source: Evidence, original: FolderAccess, supplied: unknown[]) {
  const toLegacy = new Map<string, string>(), toNative = new Map<string, string>()
  const record = (oldId: unknown, nativeId: unknown) => {
    requireEvidence(accountId(oldId) && accountId(nativeId), '回切账号编号无效')
    requireEvidence((!toLegacy.has(nativeId) || toLegacy.get(nativeId) === oldId) &&
      (!toNative.has(oldId) || toNative.get(oldId) === nativeId), '回切账号映射与封存权限冲突')
    toLegacy.set(nativeId, oldId)
    toNative.set(oldId, nativeId)
  }
  for (const { source: folder, acl } of source.folders) {
    if (!acl || folder.source) continue
    const native = original.read(folder.id)
    for (const role of folderRoles) {
      requireEvidence(acl.grants[role].length === native[role].length, '封存权限名单范围不符 ' + folder.id)
      acl.grants[role].forEach((id, index) => record(id, native[role][index]))
    }
    const owner = original.owner(folder.id)
    // An intentionally superuser-only candidate can omit an unscoped legacy owner.
    if (owner) record(acl.owner, owner)
  }
  for (const value of supplied) {
    requireEvidence(value && typeof value === 'object' && Object.keys(value).length === 2 &&
      'source' in value && 'target' in value, '回切账号映射格式无效')
    record(value.source, value.target)
  }
  return (id: string) => {
    const legacyId = toLegacy.get(id)
    requireEvidence(legacyId, '回切授权缺少明确的旧版账号映射 ' + id)
    return legacyId
  }
}

function translatedFolderAccess(after: DatabaseSync, access: FolderAccess, folder: string, toLegacy: (id: string) => string): ExplicitFolderAcl {
  const grants = access.read(folder)
  const owner = access.owner(folder)
  requireEvidence(member(after, 'folder_sharing', 'folder', folder) && !access.legacyDefault(folder) &&
    owner === (grants.manage[0] ?? '') && folderRoles.every(role => grants[role].length <= 1000),
  '分组当前授权缺少可迁回的明确范围 ' + folder)
  return { owner: owner ? toLegacy(owner) : '', configured: true,
    grants: { manage: grants.manage.map(toLegacy), edit: grants.edit.map(toLegacy), read: grants.read.map(toLegacy) } }
}

function projectFolderAccess(before: DatabaseSync, after: DatabaseSync, evidence: Evidence, edits: FolderEdits, toLegacy: (id: string) => string) {
  if (!edits.access.size) return []
  const original = new FolderAccess(before), current = new FolderAccess(after)
  const proofs = new Map(evidence.folders.map(row => [row.source.id, row]))
  const patches: AccessPatch[] = []
  for (const folder of [...edits.access].sort()) {
    if (edits.created.has(folder)) continue
    requireEvidence(!edits.deleted.has(folder), '已删除分组不能同时回切授权 ' + folder)
    verifyWebFolder(before, after, folder, edits)
    const grants = current.read(folder)
    const owner = current.owner(folder)
    if (owner === original.owner(folder) && isDeepStrictEqual(grants, original.read(folder)) &&
      current.legacyDefault(folder) === original.legacyDefault(folder)) continue
    const baseline = folderBaseline(proofs.get(folder), folder)
    const next = translatedFolderAccess(after, current, folder, toLegacy)
    const { name: _name, ...expected } = baseline
    if (!isDeepStrictEqual(expected, next)) patches.push({ folder, baseline, current: next })
  }
  return patches
}

function validateFolderChanges(current: FolderState, folder: string, expected?: FolderState) {
  if (expected?.name !== current.name) {
    wireText(current.name, 200, folder, true)
    requireEvidence(!/[\u0000-\u001f]/.test(current.name), '新分组名称含控制字符 ' + folder)
  }
  requireEvidence(expected?.model === current.model || current.model === null || validModelId(current.model), '新分组默认模型无效 ' + folder)
  requireEvidence(expected?.effort === current.effort || current.effort === null || validEffort(current.effort),
    '新分组默认思考强度无效 ' + folder)
  for (const ai of harnesses) {
    const next = current.runtimeDefaults?.[ai], prior = expected?.runtimeDefaults?.[ai]
    requireEvidence(next?.model === prior?.model || next?.model === undefined || validModelId(next.model), '新分组默认模型无效 ' + folder)
    requireEvidence(next?.effort === prior?.effort || next?.effort === undefined || validEffort(next.effort), '新分组默认思考强度无效 ' + folder)
    const mode = current.permissionModes?.[ai]
    requireEvidence(mode === undefined || mode === expected?.permissionModes?.[ai] || knownLegacyPermission(ai, mode),
      '新分组默认运行权限无效 ' + folder)
  }
}

function webFolderOrder(db: DatabaseSync) {
  return db.prepare(`SELECT f.id FROM folders f
    LEFT JOIN folder_sources s ON s.folder=f.id LEFT JOIN folder_layout l ON l.folder=f.id
    WHERE s.folder IS NULL AND f.id<>'unassigned' AND COALESCE(l.removed,0)=0
    ORDER BY l.rank IS NULL,l.rank,f.rowid`).all().map(row => String(row.id))
}

function projectCreatedFolders(after: DatabaseSync, edits: FolderEdits, toLegacy: (id: string) => string, mapping?: SupplierMapping): FolderCreation[] {
  if (!edits.created.size) return []
  const access = new FolderAccess(after)
  const order = webFolderOrder(after).filter(folder => edits.created.has(folder))
  requireEvidence(order.length === edits.created.size, '新分组不是活动网页分组')
  return order.map(folder => {
    const row = member(after, 'folders', 'id', folder)!
    const harness = row.harness
    requireEvidence(harness === 'codex' || harness === 'claude-code' || harness === 'dsh', '新分组运行器无效 ' + folder)
    const current = folderState(after, folder, row, mapping)
    validateFolderChanges(current, folder)
    return { folder, harness, current, access: translatedFolderAccess(after, access, folder, toLegacy) }
  })
}

function projectFolders(before: DatabaseSync, after: DatabaseSync, evidence: Evidence, edits: FolderEdits, mapping?: SupplierMapping) {
  const proofs = new Map(evidence.folders.map(row => [row.source.id, row]))
  const folderChanges: FolderPatch[] = []
  const folderDeletes: FolderDeletion[] = []
  for (const folder of [...edits.folders].sort()) {
    if (edits.created.has(folder)) continue
    const { old, now } = verifyWebFolder(before, after, folder, edits)
    const harness = old.harness
    const repair = edits.repair.get(folder)
    const expected = withLegacyFolderDefaults(folderState(before, folder, old, mapping), repair)
    const current = edits.deleted.has(folder) ? undefined : folderState(after, folder, now, mapping)
    if (current && isDeepStrictEqual(expected, current)) continue
    const proof = proofs.get(folder)
    const baseline = folderBaseline(proof, folder)
    const source = proof!.source
    requireEvidence((harness === 'codex' || harness === 'claude-code' || harness === 'dsh') && source.harness === harness &&
      isDeepStrictEqual(expected, withLegacyFolderDefaults({ name: source.name, sort: source.sort ?? 'created-asc', cwd: source.cwd ?? null,
        model: source.model ?? null, effort: source.effort ?? null,
        ...(source.preferredHarness !== undefined ? { preferredHarness: source.preferredHarness } : {}),
        ...(source.displayLimit !== undefined ? { displayLimit: source.displayLimit } : {}),
        ...(source.runtimeDefaults !== undefined ? { runtimeDefaults: source.runtimeDefaults } : {}),
        ...(source.supplierDefaults !== undefined ? { resources: Object.fromEntries(Object.entries(source.supplierDefaults).map(([ai, setting]) =>
          [ai, 'legacyResource' in setting ? setting.legacyResource : undefined])) } : {}),
        ...(source.permissionDefaults !== undefined ? { permissionModes: source.permissionDefaults } : {}) }, repair)),
    '分组设置缺少匹配的旧版封存证据 ' + folder)
    if (!current) {
      folderDeletes.push({ folder, baseline, harness, expected })
      continue
    }
    validateFolderChanges(current, folder, expected)
    folderChanges.push({ folder, baseline, harness, expected, current })
  }
  if (!edits.folderOrder) return { folderChanges, folderDeletes, folderOrder: undefined }
  const sealedOrder = evidence.fullWebFolders
  requireEvidence(Array.isArray(sealedOrder) && sealedOrder.length && sealedOrder.length <= 1024 &&
    sealedOrder.every(id => validKey(id)) && new Set(sealedOrder).size === sealedOrder.length, '分组顺序需要完整旧版分组封存')
  const expected = webFolderOrder(before), current = webFolderOrder(after)
  requireEvidence(isDeepStrictEqual(expected, sealedOrder), '分组顺序与完整旧版分组封存不符')
  const remaining = [...expected.filter(id => !edits.deleted.has(id)), ...current.filter(id => edits.created.has(id))]
  requireEvidence(isDeepStrictEqual([...remaining].sort(), [...current].sort()), '分组新增或未选删除无法随顺序回切')
  return { folderChanges, folderDeletes, folderOrder: isDeepStrictEqual(remaining, current) ? undefined : { expected, current } }
}

type PlacementRow = SessionRef & { key: string; folder: string; parent: string | null; rank: number | null }

function webPlacements(db: DatabaseSync, archived = false) {
  const rows = db.prepare(`SELECT s.key,s.ai,s.id,s.folder,s.parent,l.rank FROM sessions s
    LEFT JOIN session_layout l ON l.session=s.key WHERE s.archived=?
    ORDER BY l.rank IS NULL,l.rank,s.rowid`).all(Number(archived)) as unknown as PlacementRow[]
  return new Map(rows.map(row => [row.key, row]))
}

function projectLayout(before: DatabaseSync, after: DatabaseSync, targets: SessionRef[], evidence: Evidence, edits: FolderEdits) {
  const original = webPlacements(before), current = webPlacements(after)
  const archived = webPlacements(after, true)
  const selected = new Set(targets.map(keyOf))
  const folders = new Set([...edits.deleted, ...edits.created])
  for (const key of selected) {
    const old = original.get(key), now = current.get(key)
    if (old && now && (old.folder !== now.folder || old.parent !== now.parent || old.rank !== now.rank)) {
      folders.add(old.folder)
      folders.add(now.folder)
    }
    if (old && !now && archived.has(key)) folders.add(old.folder)
    if (!old && now && (now.parent || now.rank !== null || member(before, 'sessions', 'key', key)?.archived === 1)) {
      folders.add(now.folder)
    }
  }
  if (!folders.size) return []
  // A move into or out of another affected folder belongs to the same transaction.
  let count = 0
  while (count !== folders.size) {
    count = folders.size
    for (const [key, old] of original) {
      const now = current.get(key)
      if (now && (folders.has(old.folder) || folders.has(now.folder))) {
        folders.add(old.folder)
        folders.add(now.folder)
      }
    }
  }
  for (const [key, old] of original) {
    if (!folders.has(old.folder)) continue
    const now = current.get(key)
    if (!now) {
      const row = archived.get(key)
      requireEvidence(selected.has(key) && row && (edits.deleted.has(row.folder) || row.parent === null),
        '归档会话须选择且可核对当前分组 ' + key)
      continue
    }
    let expectedParent = old.parent
    const seen = new Set([key])
    while (expectedParent && archived.has(expectedParent)) {
      requireEvidence(!seen.has(expectedParent), '旧版目录存在循环父项 ' + key)
      seen.add(expectedParent)
      expectedParent = original.get(expectedParent)?.parent ?? null
    }
    requireEvidence(selected.has(key) || (old.folder === now.folder && expectedParent === now.parent),
      '会话树移组或父项变更须完整选择 ' + key)
  }
  for (const [key, now] of current) {
    if (folders.has(now.folder) && !original.has(key)) {
      requireEvidence(selected.has(key), '移组范围内的新会话须一并选择 ' + key)
    }
  }
  const entries = (rows: Map<string, PlacementRow>, folder: string): Placement[] =>
    [...rows.values()].filter(row => row.folder === folder).map(row => {
      const parent = row.parent ? rows.get(row.parent) : undefined
      requireEvidence(validKey(row.id) && (!row.parent || (parent?.folder === folder && validKey(parent.id))),
        '分组会话或父项不可核对 ' + row.key)
      return { ai: row.ai, id: row.id, parent: parent ? { ai: parent.ai, id: parent.id } : null }
    })
  const layout: FolderPlacement[] = []
  const folderProofs = new Map(evidence.folders.map(row => [row.source.id, row]))
  for (const folder of [...folders].sort()) {
    requireEvidence(validKey(folder), '无效分组编号')
    if (!edits.created.has(folder)) verifyWebFolder(before, after, folder, edits)
    const expected = entries(original, folder), placed = entries(current, folder)
    if (isDeepStrictEqual(expected, placed) && !edits.deleted.has(folder) && !edits.created.has(folder)) continue
    const baseline = edits.created.has(folder) ? null : folderBaseline(folderProofs.get(folder), folder)
    const removed = expected.filter(row => archived.has(keyOf(row))).map(({ ai, id }) => ({ ai, id }))
    if (edits.deleted.has(folder)) requireEvidence(!placed.length, '删除的分组仍有活动会话 ' + folder)
    if (edits.deleted.has(folder) || edits.created.has(folder)) {
      for (const row of archived.values()) {
        if (row.folder !== folder || member(before, 'sessions', 'key', row.key)) continue
        requireEvidence(selected.has(row.key) && validKey(row.id) &&
          (!row.parent || archived.get(row.parent)?.folder === folder), '新归档会话缺少目录证据 ' + row.key)
        removed.push({ ai: row.ai, id: row.id })
      }
    }
    layout.push({ folder, expected, current: placed, baseline,
      ...(removed.length ? { archived: removed } : {}) })
  }
  requireEvidence(layout.length <= 1024 && layout.reduce((count, group) =>
    count + group.current.length + (group.archived?.length ?? 0), 0) <= 10_240, '目录回切超出数量上限')
  return layout
}

function queueRows(db: DatabaseSync, key: string) {
  return db.prepare(`SELECT q.*,p.not_before,p.token,p.editor,p.lease_until,
    c.item AS control,c.kind,c.resume_at,c.model AS control_model,c.effort AS control_effort,
    c.reset_model,c.runtime AS control_runtime,a.id AS attempt,qm.model,qm.effort,qm.effort_override
    FROM queue q LEFT JOIN queue_controls c ON c.item=q.id LEFT JOIN native_attempts a ON a.id=q.id
    LEFT JOIN queue_policy p ON p.item=q.id LEFT JOIN queue_models qm ON qm.item=q.id
    WHERE q.session=? ORDER BY COALESCE(p.position,q.seq),q.seq`).all(key)
}

function plainLegacyQueue(db: DatabaseSync, row: Row, key: string, kind?: WireControl['kind'], allowTrigger = false,
  allowGuide = false): DeliveryIdentity {
  const item = String(row.id)
  const archived = member(db, 'legacy_outbox_items', 'item', item)
  requireEvidence(typeof archived?.data === 'string', '缺少旧队列来源 ' + item)
  const source = JSON.parse(archived.data)
  const trigger = allowTrigger && !kind ? legacyTriggerOptions(source) : undefined
  const guide = allowGuide && source?.steer === true && !kind && !trigger && !row.not_before
  requireEvidence(source?.channel === 'chat' && source.kind === (kind ?? 'message') && source.state === 'pending' &&
    (source.steer === false || guide) &&
    source.editing === false && !source.sentAt &&
    (trigger || Object.keys(source.options ?? {}).length === 0) && (kind || Object.keys(source.control ?? {}).length === 0) &&
    (validKey(source.id, 8, 64) || (trigger && typeof source.id === 'string' && /^trigger-[0-9a-f]{64}$/.test(source.id))) &&
    validKey(source.requestId, 8, 80) && source.requestId === archived.receipt_request,
    '旧队列含特殊项或投递编号不明 ' + item)
  const receipt = db.prepare("SELECT delivered FROM legacy_submission_keys WHERE session=? AND id=? AND source='outbox'")
    .get(key, source.id)
  requireEvidence(receipt && (receipt.delivered === 0 || receipt.delivered === null) && row.error === '',
    '旧队列送达未确认 ' + item)
  return { id: source.id, requestId: source.requestId, ...(trigger ? { legacyTrigger: trigger.options } : {}),
    ...(guide ? { guide: 'legacy' } : {}) }
}

function plainQueue(row: Row, settings: { effort: SQLOutputValue; supplier: SQLOutputValue }, label: string, control?: boolean,
  allowSchedule = false) {
  requireEvidence((control || row.control === null) && row.attempt === null && (allowSchedule || !row.not_before) && row.token === null &&
    row.editor === null && !row.lease_until && row.sandbox === null && !row.runner_default_permission && row.approval_actor === null &&
    row.approval_shared === 0 && row.codex_plan === 0 && !row.effort_override &&
    (row.effort === null || row.effort === settings.effort) &&
    (row.supplier === null || row.supplier === settings.supplier), '队列含特殊设置或未决投递 ' + label)
}

function nativeControl(row: Row, ai: Harness): QueueControl {
  const label = String(row.id)
  if (row.kind === 'pause') return { kind: 'pause', resumeAt: row.resume_at === null ? null : millis(row.resume_at, label) }
  requireEvidence(row.kind === 'model' && (row.control_runtime === null || typeof row.control_runtime === 'string'),
    '新队列控制项格式无效 ' + label)
  const model = row.reset_model === 1 ? null : row.control_model || undefined
  const effort = row.control_effort === '' ? null : row.control_effort ?? undefined
  requireEvidence((model === undefined || model === null || validModelId(model)) &&
    (effort === undefined || effort === null || validEffort(effort)) && (model !== undefined || effort !== undefined),
    '新队列模型控制项无效 ' + label)
  const fields = { kind: 'model' as const, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) }
  if (typeof row.control_runtime === 'string') {
    const runtime = JSON.parse(row.control_runtime)
    requireEvidence(runtime?.captured === true && Object.keys(runtime).length === 4 &&
      (runtime.supplier === null || runtime.supplier === combinationSupplier ||
        typeof runtime.supplier === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(runtime.supplier)) &&
      (row.supplier === undefined || row.supplier === runtime.supplier) &&
      (runtime.cwd === null || typeof runtime.cwd === 'string' && runtime.cwd.length <= 32767 &&
        /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(runtime.cwd) && !/[\x00-\x1f\x7f]/.test(runtime.cwd)) &&
      (runtime.permissionMode === null || knownLegacyPermission(ai, runtime.permissionMode)),
    '新队列运行设置缺少快照证据 ' + label)
    return { ...fields, runtime }
  }
  return fields as QueueControl
}

function wireNativeControl(control: QueueControl, mapping?: Map<string, string>): WireControl {
  if (control.kind === 'pause') {
    return { kind: 'pause', options: { resume_at: control.resumeAt === null ? 0 : Math.max(1, control.resumeAt) / 1000 } }
  }
  const settings: Partial<Record<typeof runtimeBaseKeys[number], string>> = {}
  if (control.runtime?.captured) {
    const { supplier, cwd, permissionMode } = control.runtime
    const mapped = [...mapping ?? []].find(([, id]) => id === (supplier ?? 'default'))?.[0]
    const resource = supplier === combinationSupplier ? '' : supplier === null ? mapped ?? '' : mapped
    requireEvidence(resource !== undefined, '队列控制项的供应没有对应的旧版资源 ' + supplier)
    Object.assign(settings, { resource, cwd: cwd ?? '', permission_mode: permissionMode ?? '' })
  }
  return { kind: 'model', options: { ...settings, ...(control.model === undefined ? {} : { model: control.model ?? '' }),
    ...(control.effort === undefined ? {} : { effort: control.effort ?? '' }) } }
}

function legacyControl(db: DatabaseSync, row: Row): WireControl {
  const item = String(row.id)
  const data = member(db, 'legacy_outbox_items', 'item', item)?.data
  requireEvidence(typeof data === 'string', '缺少旧队列控制项来源 ' + item)
  const source = JSON.parse(data) as NonNullable<QueueItem['legacy']>
  const supplier = typeof row.control_runtime === 'string' ? JSON.parse(row.control_runtime).supplier : undefined
  const normalized = legacyQueueControl(source, supplier)
  requireEvidence(normalized && normalized.kind === row.kind, '旧队列控制项没有可迁回的表示 ' + item)
  return { kind: normalized.kind, options: source.control ?? {} } as WireControl
}

function controlReceipt(db: DatabaseSync, row: Row, receipt: Row | undefined, control: QueueControl) {
  const item = String(row.id)
  const original = member(db, 'queue_control_history', 'item', item)?.submitted
  const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex') === receipt?.fingerprint
  if (typeof original !== 'string') {
    requireEvidence(control.kind !== 'model' || !control.runtime, '队列运行设置缺少原始提交回执 ' + item)
    // Pre-upgrade controls can still be proven when their original options are unchanged.
    const matches = (placement: null | { anchor: string; side: 'before' | 'after' }) =>
      fingerprint(JSON.stringify(['queue-control', control, placement]))
    if (matches(null)) return control
    const anchors = receipt ? db.prepare('SELECT id FROM receipts WHERE session=? AND id<>?').all(receipt.session!, item) : []
    requireEvidence(anchors.some(({ id }) =>
      matches({ anchor: String(id), side: 'before' }) || matches({ anchor: String(id), side: 'after' })),
    '队列控制项缺少原始提交回执 ' + item)
    return control
  }
  const submitted = original
  const fields = JSON.parse(submitted)
  const runtime = control.kind === 'model' ? control.runtime : undefined
  const legacyReceipt = fields?.length === 3 && !runtime && !fields[1]?.runtime
  const capturedDirectory = fields?.length === 5 && runtime?.captured && runtime.cwd !== null &&
    typeof fields[4] === 'string' && fields[4].length > 0 && fields[4].length <= 4096
  const capturedReceipt = (fields?.length === 4 || capturedDirectory) && fields[3] === 'current-model' && control.kind === 'model' &&
    (runtime?.captured ? fields[1]?.runtime?.captured === true &&
      runtime.cwd === fields[1].runtime.cwd && runtime.permissionMode === fields[1].runtime.permissionMode : !fields[1]?.runtime)
  requireEvidence(Array.isArray(fields) && (legacyReceipt || capturedReceipt) && fields[0] === 'queue-control' &&
    fields[1]?.kind === control.kind && fingerprint(submitted),
    '队列控制项缺少原始提交回执 ' + item)
  return fields[1] as QueueControl
}

type Settings = Record<typeof runtimeKeys[number] | 'supplier', SQLOutputValue>
function sessionSettings(db: DatabaseSync, key: string): Settings {
  return {
    cwd: member(db, 'session_locations', 'session', key)?.cwd ?? null,
    model: member(db, 'session_models', 'session', key)?.model ?? null,
    effort: member(db, 'session_efforts', 'session', key)?.effort ?? null,
    supplier: member(db, 'session_suppliers', 'session', key)?.supplier ?? null,
    permission_mode: member(db, 'legacy_session_permissions', 'session', key)?.mode ?? null,
  }
}

function runtimePatch(target: SessionRef, previous: Settings, current: Settings, raw: unknown,
  priorSupplier: Row | undefined, nextSupplier: Row | undefined, priorSupplierEvidence: SQLOutputValue | undefined,
  mapping?: Map<string, string>): RuntimePatch | undefined {
  const key = keyOf(target)
  const changes: RuntimePatch['changes'] = {}
  for (const field of runtimeKeys) {
    const value = current[field]
    if (previous[field] === value) continue
    const valid = typeof value === 'string' && (field === 'model' ? validModelId(value)
      : field === 'effort' ? validEffort(value)
      : field === 'cwd' ? value.length <= 32767 && /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(value) && !/[\x00-\x1f\x7f]/.test(value)
      : knownLegacyPermission(target.ai, value))
    requireEvidence(value === null || valid, '无法迁回的会话运行设置 ' + key + '/' + field)
    changes[field] = value as string | null
  }
  const supplierChanged = !isDeepStrictEqual(priorSupplier, nextSupplier)
  if (!Object.keys(changes).length && !supplierChanged) return
  requireEvidence(raw && typeof raw === 'object' && !Array.isArray(raw), '缺少封存的旧版运行设置 ' + key)
  const expected: RuntimePatch['expected'] = {}
  for (const field of runtimeBaseKeys) {
    const value = (raw as Record<string, unknown>)[field]
    if (value === undefined) continue
    requireEvidence(typeof value === 'string' && value.length <= (field === 'cwd' ? 32767 : 200) &&
      !/[\x00-\x1f\x7f]/.test(value), '旧版运行设置格式无效 ' + key + '/' + field)
    expected[field] = value
  }
  if (supplierChanged) {
    requireEvidence(mapping, '会话供应变化缺少旧版反向映射 ' + key)
    const fixedDefault = typeof priorSupplierEvidence === 'string' && JSON.parse(priorSupplierEvidence).supplier === null
    const prior = priorSupplier?.supplier ?? (fixedDefault ? 'default' : undefined)
    const from = prior === combinationSupplier ? undefined : prior
    requireEvidence((expected.resource ? mapping.get(expected.resource) : undefined) === from &&
      (!expected.resource || from !== undefined), '旧版供应映射与封存基线不符 ' + key)
    const to = nextSupplier?.supplier ?? 'default'
    const oldResource = to === combinationSupplier ? '' : [...mapping].find(([, supplier]) => supplier === to)?.[0]
    requireEvidence(oldResource !== undefined, '会话供应没有对应的旧版资源 ' + key)
    changes.resource = oldResource
  }
  return { expected, changes }
}

function plainReceipt(receipt: Row, target: SessionRef, folder: string, text: string, files: RollbackFile[],
  settings: Settings, previous: Settings, existing: boolean, parent: SessionRef | null, schedules: (number | undefined)[],
  allowGuide = false, terminalBranch = false) {
  const { ai, id } = target
  const session = { session: { ai, id } }
  const draft = { draft: { ai, id, folder, parent: null } }
  const choices = existing ? [session] : [session, draft, ...(parent ? [{ draft: { ai, id, folder, parent } }] : [])]
  // Submission hashes the original type. The wire carries the verified type used for delivery.
  const descriptors = files.map(({ name, type, sourceType, size }) => [name, sourceType ?? type, size])
  // The queue stores effective pins. The receipt distinguishes an inherited pin from a per-item override.
  const models = [[], ...[...new Set([settings.model, previous.model])].map(value => [value])]
  const locations = [[], ...[...new Set([settings.cwd, previous.cwd])].filter(Boolean).map(cwd => [{ cwd }])]
  const suppliers = [[], ...[...new Set([settings.supplier, previous.supplier])].map(supplier => [{ supplier }])]
  for (const choice of choices) {
    const reopen = 'session' in choice ? [[], [{ reopenArchived: true }]] : [[]]
    const effort = terminalBranch && 'draft' in choice && settings.effort ? [{ draftEffort: settings.effort }] : []
    for (const model of models) {
      for (const cwd of 'draft' in choice ? locations : [[]]) {
        for (const supplier of suppliers) {
          for (const intent of reopen) {
            for (const notBefore of schedules) {
              const schedule = notBefore === undefined ? [] : [{ notBefore }]
              const guidance = allowGuide && 'session' in choice && notBefore === undefined && !model.length && !supplier.length
                ? [false, true] : [false]
              for (const guide of guidance) {
                const kind = guide ? [{ legacyBrowserGuide: true }] : []
                const hash = createHash('sha256').update(JSON.stringify([choice, text, descriptors, ...model, ...schedule,
                  ...intent, ...cwd, ...effort, ...supplier, ...kind]))
                for (const file of files) hash.update(file.bytes)
                if (hash.digest('hex') === receipt.fingerprint) return { notBefore, guide }
              }
            }
          }
        }
      }
    }
  }
  throw new Error('网页会话回切：提交指纹不符，无法核对原始设置、正文或附件 ' + receipt.id)
}

function isTriggerFingerprint(value: unknown): value is string {
  return typeof value === 'string' && (value === triggerReceiptPrefix || value.startsWith(triggerReceiptPrefix + ':'))
}

function message(row: Row, seen: Set<string>, files: RollbackFile[], triggerPrompt: boolean): Message {
  requireEvidence(validKey(row.id) && !seen.has(row.id), '消息编号无效或冲突 ' + row.id)
  requireEvidence(row.role === 'user' || row.role === 'assistant', '消息角色无法迁回 ' + row.id)
  seen.add(row.id)
  const user = row.role === 'user'
  const text = wireText(row.text, user ? 200_000 : maxBytes, row.id, user && !triggerPrompt, !!files.length)
  return { id: row.id, role: row.role, text, createdAt: millis(row.created, row.id),
    ...(row.model === '' ? {} : { model: wireText(row.model, 100, row.id) }), ...encodeAttachments(files) }
}

function sameAutoPlan(prior: Row | undefined, next: Row | undefined) {
  return !!prior === !!next && (prior?.settings ?? null) === (next?.settings ?? null)
}

function autoPlanPatch(prior: Row | undefined, next: Row | undefined, baseline: { autoplan?: boolean;
  autoplanSettings?: Partial<AutoPlanSettings> } | undefined, key: string): AutoPlanPatch | undefined {
  requireEvidence(!!prior === (baseline?.autoplan === true) && (!prior || baseline?.autoplanSettings),
    '自动排程缺少旧版设置证据 ' + key)
  requireEvidence(next?.settings == null, '自动排程改动缺少可迁回的旧版设置 ' + key)
  const defaults = { model: '', effort: '', resource: '' }
  const expected = prior ? { ...defaults, ...baseline?.autoplanSettings } : null
  if (expected) {
    requireEvidence((expected.model === '' || validModelId(expected.model)) &&
      (expected.effort === '' || validEffort(expected.effort)) &&
      typeof expected.resource === 'string' && expected.resource.length <= 160 &&
      expected.resource === expected.resource.trim() && !/[\x00-\x1f\x7f]/.test(expected.resource),
    '旧版自动排程设置无效 ' + key)
  }
  const current = next ? defaults : null
  return isDeepStrictEqual(expected, current) ? undefined : { expected, current }
}

function projectAutoPlanChanges(before: DatabaseSync, after: DatabaseSync) {
  const rows = (db: DatabaseSync) => new Map((table(db, 'queue_autoplan')
    ? db.prepare('SELECT * FROM queue_autoplan').all() : []).map(row => [String(row.session), row]))
  const original = rows(before), current = rows(after)
  const changes: (SessionRef & AutoPlanPatch & { expectedFolder: string | null })[] = []
  for (const key of [...new Set([...original.keys(), ...current.keys()])].sort()) {
    const prior = original.get(key), next = current.get(key)
    if (sameAutoPlan(prior, next)) continue
    const old = member(before, 'sessions', 'key', key)
    const active = member(after, 'sessions', 'key', key)
    const ref = active as unknown as SessionRef | undefined
    requireEvidence(ref && harnesses.includes(ref.ai) && validKey(ref.id) && keyOf(ref) === key && validKey(active?.folder) && active.folder !== 'unassigned' &&
      !member(after, 'folder_sources', 'folder', String(active.folder)) &&
      (!old || (!old.archived && validKey(old.folder) && old.folder !== 'unassigned' &&
        !member(before, 'folder_sources', 'folder', String(old.folder)))) &&
      !member(after, 'peer_task_sessions', 'workspace_session', key), '自动排程缺少网页会话证据 ' + key)
    const evidence = member(before, 'legacy_outbox_state', 'session', key)
    const baseline = evidence && JSON.parse(String(evidence.data))
    requireEvidence(!old || (baseline?.hasDeliveryMetadata && (!baseline.activePlan ||
      ['done', 'failed'].includes(baseline.activePlan.state))), '旧版自动排程缺少静止设置证据 ' + key)
    const patch = autoPlanPatch(prior, next, baseline, key)
    if (patch) changes.push({ ai: ref.ai, id: ref.id, expectedFolder: old ? String(old.folder) : null, ...patch })
  }
  requireEvidence(changes.length <= 8192, '自动排程改动超过上限')
  return changes
}

function projectPlanBranches(before: DatabaseSync, after: DatabaseSync, terminalItems: ReadonlySet<string>) {
  const branches = new Map<string, PlanBranch>()
  if (!table(after, 'queue_plan_sources')) return branches
  const lineage = table(after, 'queue_plan_transfers') ? after.prepare(`SELECT t.*,s.ai,s.id FROM queue_plan_transfers t
    JOIN sessions s ON s.key=t.destination ORDER BY t.rowid`).iterate() : []
  type DisplaySource = { id: string; text: string; files?: string[] }
  const displays = new Map<string, DisplaySource[]>()
  const owners = new Map<string, { session: string; fingerprint: string }>()
  for (const source of lineage) {
    const item = String(source.primary_item), destination = String(source.destination)
    requireEvidence(!member(before, 'sessions', 'key', destination) &&
      typeof source.source === 'string' && typeof source.task === 'string' && typeof source.inputs === 'string',
      '排程分支缺少可回切的来源记录 ' + item)
    const inputs = JSON.parse(source.inputs) as PlanInput[]
    const session = { ai: source.ai, id: source.id } as SessionRef
    const origin = member(after, 'sessions', 'key', source.source)
    const created = millis(source.created, item)
    requireEvidence(harnesses.includes(session.ai) && keyOf(session) === destination && source.source !== destination &&
      origin?.ai === session.ai && inputs[0]?.id === item && !branches.has(destination), '排程分支会话归属无效 ' + item)
    const dispatch = 'branch-' + createHash('sha256').update(JSON.stringify([destination, item])).digest('hex').slice(0, 48)
    const branch: PlanBranch = { source: source.source, session, primary: item, task: source.task,
      created, identity: { id: dispatch, requestId: dispatch }, inputs, companionReceipts: [], attachmentSession: session }
    const display: DisplaySource[] = []
    for (const input of inputs) {
      const previous = owners.get(input.id)
      const prior = input.prior ? branches.get(input.prior) : undefined
      requireEvidence(!input.unsealed && input.createdAt <= created && (input.prior ?
        input.prior === branch.source && prior && !prior.consumedBy && prior.primary === input.id &&
        previous?.session === input.prior && previous.fingerprint === input.fingerprint && prior.created <= created &&
        prior.inputs[0]?.createdAt === input.createdAt && prior.task === input.text &&
        isDeepStrictEqual(input.attachments, prior.inputs.flatMap(row => row.attachments)) : !previous),
      '排程分支包含无法核对的来源链或重复回执 ' + input.id)
      if (prior) {
        prior.consumedBy = branch
        const priorKey = keyOf(prior.session)
        for (const original of displays.get(priorKey)!) {
          const owner = owners.get(original.id)
          requireEvidence(owner?.session === priorKey, '排程分支原回执已被其他任务使用 ' + original.id)
          owners.set(original.id, { ...owner, session: destination })
          display.push(original)
        }
        displays.delete(priorKey)
      } else {
        display.push({ id: input.id, text: input.text,
          ...(input.attachments.length ? { files: input.attachments.map(file => file.name) } : {}) })
      }
      owners.set(input.id, { session: destination, fingerprint: input.fingerprint })
    }
    branch.companionReceipts = display.map(input => input.id).filter(id => id !== item)
    displays.set(destination, display)
    branches.set(destination, branch)
  }
  const receipt = after.prepare('SELECT session,fingerprint FROM receipts WHERE id=?')
  for (const [id, owner] of owners) {
    const row = receipt.get(id)
    requireEvidence(row?.session === owner.session && row.fingerprint === owner.fingerprint, '排程分支回执归属无效 ' + id)
  }
  for (const row of after.prepare('SELECT item,sources FROM queue_plan_sources').iterate()) {
    const item = String(row.item), owner = owners.get(item)
    if (terminalItems.has(item)) {
      requireEvidence(!owner, '终端与网页排程使用了同一分支回执 ' + item)
      continue
    }
    const plan = owner && branches.get(owner.session)
    requireEvidence(owner && plan?.primary === item && displays.has(owner.session) &&
      isDeepStrictEqual(JSON.parse(String(row.sources)), displays.get(owner.session)),
    '排程分支正文来源与封存记录不一致 ' + item)
    displays.delete(owner.session)
  }
  requireEvidence(!displays.size, '排程分支缺少正文来源')
  // The live task owns the files after any additional splits.
  for (const branch of [...branches.values()].reverse()) {
    if (branch.consumedBy) branch.attachmentSession = branch.consumedBy.attachmentSession
  }
  return branches
}

function sessionDelta(before: DatabaseSync, after: DatabaseSync, target: SessionRef,
  review: Evidence['sessions'][number] | undefined, budget: AttachmentBudget,
  placement: 'ordinary' | 'placed' | 'archived', parent: SessionRef | null, edits: FolderEdits, mapping?: SupplierMapping,
  includeCards = false, plans: ReadonlyMap<string, PlanBranch> = new Map(), automatic?: readonly QueuePlanSource[]) {
  const key = keyOf(target)
  const old = member(before, 'sessions', 'key', key)
  const current = member(after, 'sessions', 'key', key)
  requireEvidence(current && current.ai === target.ai && current.id === target.id &&
    (automatic ? current.archived === 0 || current.archived === 1 : current.archived === Number(placement === 'archived')) &&
    validKey(current.folder),
    '所选会话不存在或归档状态缺少可迁回证据 ' + key)
  const destination = current.folder
  // Legacy detaches archived sessions from the group sealed in its baseline.
  const archiveOrigin = placement === 'archived' ? old?.folder : undefined
  requireEvidence(archiveOrigin === undefined || validKey(archiveOrigin), '所选会话缺少旧版分组 ' + key)
  const folder = archiveOrigin ?? destination
  const name = wireText(current.name, 200, key)
  requireEvidence(!!review === !!old, '旧会话与批量清单不符 ' + key)
  const placed = placement !== 'ordinary'
  const reopened = old?.archived === 1 && placement === 'placed' &&
    member(before, 'folder_sources', 'folder', String(old.folder))?.source === 'archive'
  requireEvidence(old ? reopened || old.archived === 0 && (placed || (old.folder === folder && old.parent === current.parent))
    : placed || current.parent === null, '会话移组、归档或父项变更无法迁回 ' + key)
  let nameChange: Session['nameChange']
  if (old && old.name !== name) {
    const expected = review?.manualName
    requireEvidence(expected !== undefined, '缺少旧版手动名称证据，无法迁回改名 ' + key)
    if (expected !== null) {
      wireText(expected, 200, key)
      requireEvidence(expected === old.name, '旧版手动名称与会话基线不一致 ' + key)
    }
    nameChange = { expected }
  }
  if (!automatic && !edits.created.has(folder)) verifyWebFolder(before, after, folder, edits)
  if (destination !== folder && !edits.created.has(destination)) verifyWebFolder(before, after, destination, edits)
  requireEvidence(!member(after, 'peer_task_sessions', 'workspace_session', key), '目标不属于旧普通网页会话 ' + key)
  if (!placed) unchanged(before, after, ['session_layout'], 'session', key)
  unchanged(before, after, ['memos', 'excerpts', ...(!includeCards ? ['personal_cards', 'session_comments', 'session_documents'] : []),
    'legacy_outbox_state', 'legacy_receipt_sessions',
    'legacy_submission_keys', 'legacy_message_ids', 'legacy_turn_checkpoints'], 'session', key)
  if (!includeCards) requireEvidence(sameAutoPlan(member(before, 'queue_autoplan', 'session', key),
    member(after, 'queue_autoplan', 'session', key)), '自动排程变更需要全量回切 ' + key)
  requireEvidence(!member(before, 'legacy_turn_checkpoints', 'session', key), '存在未决旧轮次 ' + key)

  const oldOutbox = member(before, 'legacy_outbox_state', 'session', key)
  const state = oldOutbox && JSON.parse(String(oldOutbox.data))
  const settledPlan = !state?.activePlan || ['done', 'failed'].includes(state.activePlan.state)
  requireEvidence(!old || (state?.hasDeliveryMetadata && !state.failedTurn && !state.recovery && settledPlan &&
    (state.turnStatus === null || state.turnStatus === 'completed')), '旧版发件箱证据不完整或轮次未决 ' + key)

  const settings = sessionSettings(after, key)
  const previous = sessionSettings(before, key)
  const runtime = runtimePatch(target, previous, settings, old ? state?.settings : {},
    member(before, 'session_suppliers', 'session', key), member(after, 'session_suppliers', 'session', key),
    member(before, 'legacy_supplier_sessions', 'session', key)?.data, mapping?.get(target.ai))

  const history = before.prepare('SELECT * FROM messages WHERE session=? ORDER BY seq').all(key)
  const currentHistory = after.prepare('SELECT * FROM messages WHERE session=? ORDER BY seq').all(key)
  requireEvidence(isDeepStrictEqual(history, currentHistory.slice(0, history.length)), '历史前缀变更 ' + key)
  const mids = new Set<string>()
  let base: number | null = null
  if (review) {
    const mappings = related(before, 'legacy_message_ids', 'session', key)
    base = review.records
    requireEvidence(Number.isSafeInteger(base) && base >= history.length && base < cursorLimit &&
      review.messages === history.length && mappings.length === history.length &&
      (review.historyState === undefined || (review.historyState === 'registered-without-transcript' && base === 0 && !history.length)),
      '无法确定旧版历史游标 ' + key)
    const byMessage = new Map(mappings.map(row => [row.message, String(row.legacy_id)]))
    for (const row of history) {
      const legacyId = byMessage.get(row.id)
      requireEvidence(legacyId, '旧消息缺少编号映射 ' + row.id)
      mids.add(legacyId)
      for (const attachment of JSON.parse(String(row.attachments))) {
        requireEvidence(validKey(attachment?.id), '旧消息附件无效 ' + row.id)
        unchanged(before, after, ['attachments'], 'id', attachment.id)
        unchanged(before, after, ['attachment_owners', 'attachment_source_types'], 'attachment', attachment.id)
      }
    }
  }
  const favorites = (db: DatabaseSync) => db.prepare(`SELECT f.* FROM session_favorites f
    JOIN messages m ON m.id=f.message WHERE m.session=? ORDER BY m.seq`).all(key)
  if (!includeCards) requireEvidence(isDeepStrictEqual(favorites(before), favorites(after)), '收藏变更 ' + key)

  const originalQueue = new Map(queueRows(before, key).map(row => [String(row.id), row]))
  requireEvidence(!originalQueue.size || state?.manualPaused || state?.sourceStopped, '旧队列缺少停写证据 ' + key)
  const queue = queueRows(after, key)
  const pending = new Set(queue.map(row => row.id))
  const guides = new Map(related(after, 'queue_interrupt_guides', 'session', key).map(row => [row.item, row]))
  requireEvidence([...guides.values()].every(row => pending.has(row.item) && row.interrupted === null) &&
    queue.every(row => !guides.has(row.id) || (row.control === null && row.state === 'pending')),
    '引导所中断的轮次尚未结算 ' + key)
  const receipts = new Map(related(after, 'receipts', 'session', key).map(row => [row.id, row]))
  const triggerPrompt = (id: string) => {
    if (isTriggerFingerprint(receipts.get(id)?.fingerprint)) return true
    const data = originalQueue.has(id) && member(before, 'legacy_outbox_items', 'item', id)?.data
    return typeof data === 'string' && !!legacyTriggerOptions(JSON.parse(data))
  }
  const plan = plans.get(key)
  if (plan) for (const id of plan.companionReceipts) receipts.delete(id)
  const reconciled = new Map<SQLOutputValue, Row>()
  for (const row of related(after, 'queue_reconciliations', 'session', key)) {
    requireEvidence(!reconciled.has(row.item), '存在反复核对的投递 ' + row.item)
    reconciled.set(row.item, row)
  }
  const processed = new Set<string>()
  const identities = new Map<string, { identity: Identity; old: boolean }>()
  const retired: Retired[] = []
  function plannedFiles(input: PlanInput, destination: SessionRef) {
    const refs = input.attachments.map(({ sha256, ...ref }) => ref)
    const files = readAttachments(after, JSON.stringify(refs), keyOf(destination), input.id, budget)
    requireEvidence(files.every((file, index) => createHash('sha256').update(file.bytes).digest('hex') === input.attachments[index]?.sha256),
      '排程分支附件摘要不一致 ' + input.id)
    return files
  }
  for (const branch of plans.values()) {
    if (branch.source !== key) continue
    for (const input of branch.inputs) {
      const original = originalQueue.get(input.id)
      const files = plannedFiles(input, branch.attachmentSession)
      const text = wireText(input.text, 200_000, input.id, true, !!files.length)
      const createdAt = millis(input.createdAt, input.id)
      let identity: Identity
      if (input.prior) {
        requireEvidence(plan?.consumedBy === branch && !original, '中间排程分支来源无效 ' + input.id)
        identity = plan.identity
      } else if (original) {
        plainQueue(original, previous, input.id)
        identity = plainLegacyQueue(before, original, key)
        const resolution = member(after, 'legacy_queue_resolutions', 'item', input.id)
        requireEvidence(original.text === text && original.created === createdAt &&
          member(before, 'receipts', 'id', input.id)?.fingerprint === input.fingerprint &&
          resolution?.source_item === identity.id && resolution.source_request === identity.requestId &&
          reconciled.get(input.id)?.decision === 'restore-queue' &&
          isDeepStrictEqual(readAttachments(before, original.attachments, key, input.id, budget), files),
        '已派生的旧队列缺少原始投递证据 ' + input.id)
      } else {
        requireEvidence(validKey(input.id, 8, 64) && !member(before, 'receipts', 'id', input.id) &&
          !member(after, 'legacy_queue_resolutions', 'item', input.id), '排程原队列编号无效 ' + input.id)
        plainReceipt({ id: input.id, fingerprint: input.fingerprint }, target, folder, text, files, settings, previous, !!old, parent, [undefined])
        identity = { id: input.id, requestId: input.id }
      }
      processed.add(input.id)
      identities.set(input.id, { identity, old: !!original })
      retired.push({ ...identity, text, createdAt, settledAt: branch.created, existing: !!original,
        branch: { ...branch.session, item: branch.identity.id }, ...encodeAttachments(files) })
    }
  }
  function identify(item: string, text: string, files: RollbackFile[], queued?: Row, control?: WireControl,
    removed = false, cancellation?: Row): DeliveryIdentity {
    const receipt = receipts.get(item)
    requireEvidence(receipt && !processed.has(item) && !member(after, 'peer_task_turns', 'id', item) &&
      (automatic || plan?.primary === item || !member(after, 'queue_plan_sources', 'item', item)) &&
      !member(after, 'queue_steered_messages', 'message', item),
      '找不到单一的普通网页提交回执 ' + item)
    processed.add(item)
    const priority = guides.has(item)
    if (plan?.primary === item) {
      const expected = plan.inputs.flatMap(input => input.attachments)
      requireEvidence(!priority && !control && !queued?.not_before && text === plan.task && files.length === expected.length && files.every((file, index) =>
        file.id === expected[index]?.id && createHash('sha256').update(file.bytes).digest('hex') === expected[index]?.sha256),
      '排程分支输入已变更 ' + item)
      identities.set(item, { identity: plan.identity, old: false })
      return plan.identity
    }
    const original = originalQueue.get(item)
    const resolution = member(after, 'legacy_queue_resolutions', 'item', item)
    const held = member(after, 'legacy_outbox_items', 'item', item)
    const decision = reconciled.get(item)
    const fingerprint = receipt.fingerprint
    if (isTriggerFingerprint(fingerprint)) {
      const linkage = member(after, 'session_trigger_messages', 'item', item)?.name
      const name = fingerprint === triggerReceiptPrefix ? linkage ?? cancellation?.name : fingerprint.slice(triggerReceiptPrefix.length + 1)
      requireEvidence(includeCards && !original && !control && !priority && !queued?.not_before && !removed && !held && !resolution && !decision &&
        (validKey(item, 8, 64) || /^trigger-[0-9a-f]{64}$/.test(item)) && !files.length &&
        !member(before, 'receipts', 'id', item) &&
        (queued ? !!linkage && linkage === name : linkage === undefined),
        '触发投递缺少全量回切或队列归属证据 ' + item)
      const identity = { id: item, requestId: item, trigger: name === undefined ? null : wireText(name, 160, item) }
      identities.set(item, { identity, old: false })
      return identity
    }
    let identity: DeliveryIdentity
    if (original) {
      identity = plainLegacyQueue(before, original, key, control?.kind, true,
        !removed && !cancellation && (!held || state?.sourceStopped === true))
      requireEvidence(!queued || (held ? !priority : priority === !!identity.guide), '旧队列的引导状态已变化 ' + item)
      const ordinary = !control && !identity.legacyTrigger && !identity.guide
      plainQueue(original, previous, item, !!control, ordinary)
      requireEvidence(ordinary || !queued?.not_before, '特殊队列项含定时发送 ' + item)
      if (ordinary && (original.not_before || queued?.not_before)) identity.expectedNotBefore = millis(original.not_before ?? 0, item)
      if (identity.legacyTrigger) {
        const name = identity.legacyTrigger.session_trigger ?? identity.legacyTrigger.maintenance_agent
        const linkage = member(after, 'session_trigger_messages', 'item', item)?.name
        requireEvidence(!files.length && linkage === (queued && !held ? name : undefined),
          '旧触发投递缺少队列归属证据 ' + item)
      }
      requireEvidence(original.text === text && isDeepStrictEqual(receipt, member(before, 'receipts', 'id', item)) &&
        (queued === undefined || original.created === queued.created), '旧队列的原始提交已变化 ' + item)
      // Imported receipts identify the old item only. The sealed queue proves its ordered files.
      requireEvidence(isDeepStrictEqual(readAttachments(before, original.attachments, key, item), files),
        '旧队列的原始附件已变化 ' + item)
      if (held) {
        requireEvidence(queued?.state === 'uncertain' && queued.not_before === original.not_before && !resolution && !decision &&
          isDeepStrictEqual(held, member(before, 'legacy_outbox_items', 'item', item)), '旧队列隔离证据已变化 ' + item)
      } else {
        requireEvidence(resolution?.source_item === identity.id && resolution.source_request === identity.requestId &&
          (decision?.decision === 'restore-queue' ||
            ((control && removed || cancellation && identity.legacyTrigger) && decision?.decision === 'discard')),
          '旧队列缺少恢复投递的证据 ' + item)
      }
    } else {
      requireEvidence(!held && !resolution && !decision && validKey(item, 8, 64), '新提交含回切不支持的来源或编号 ' + item)
      // LingNet has one client submission number. Reserve it in both legacy namespaces.
      identity = { id: item, requestId: item }
      if (!control) {
        const recorded = member(after, 'submission_schedules', 'item', item)
        // Old workspaces have no immutable schedule. A still-pending item can prove its
        // original timestamp through its fingerprint when the scheduled time is unchanged.
        const schedules = recorded ? [millis(recorded.not_before, item)] :
          queued?.not_before != null ? [undefined, millis(queued.not_before, item)] : [undefined]
        const submitted = plainReceipt(receipt, target, folder, text, files, settings, queued ? settings : previous, !!old,
          parent, schedules, priority || !queued, !!automatic)
        if (submitted.notBefore !== undefined) identity.submittedNotBefore = submitted.notBefore
        if (priority || submitted.guide) identity.guide = 'new'
      }
    }
    identities.set(item, { identity, old: !!original })
    return identity
  }

  function queueItemControl(row: Row): WireControl {
    const id = String(row.id)
    const original = originalQueue.get(id)
    if (original) {
      requireEvidence(original.kind === row.kind, '旧队列控制项类型已变更 ' + id)
      const baseline = legacyControl(before, original)
      if (['resume_at', 'control_model', 'control_effort', 'reset_model', 'control_runtime']
        .every(field => original[field] === row[field])) return baseline
      requireEvidence(original.control_runtime === null && row.control_runtime === null, '旧队列运行设置控制项已变更 ' + id)
      return { ...wireNativeControl(nativeControl(row, target.ai)), expectedOptions: baseline.options }
    }
    const decoded = nativeControl(row, target.ai)
    const suppliers = mapping?.get(target.ai)
    const submitted = wireNativeControl(controlReceipt(after, row, receipts.get(id), decoded), suppliers)
    const current = wireNativeControl(decoded, suppliers)
    return isDeepStrictEqual(submitted.options, current.options) ? current : { ...current, submittedOptions: submitted.options }
  }
  const completed: Completed[] = []
  let turn: Completed | undefined
  for (const row of currentHistory.slice(history.length)) {
    const files = readAttachments(after, row.attachments, key, String(row.id), budget)
    const next = message(row, mids, files, row.role === 'user' && triggerPrompt(String(row.id)))
    if (next.role === 'user') {
      requireEvidence(!turn || turn.messages.length >= 2, '一轮缺少已完成答复 ' + turn?.id)
      requireEvidence(!pending.has(next.id), '正文所属轮次仍在队列 ' + next.id)
      const identity = identify(next.id, next.text, files)
      turn = { ...identity, messages: [next] }
      completed.push(turn)
    } else {
      requireEvidence(turn && next.createdAt >= turn.messages.at(-1)!.createdAt &&
        !(row.model === '' && next.text.endsWith('本轮已中断，继续发送引导。')), '答复未完成或缺少对应提示词 ' + next.id)
      turn.messages.push(next)
    }
  }
  requireEvidence(!turn || turn.messages.length >= 2, '一轮缺少已完成答复 ' + turn?.id)
  requireEvidence(currentHistory.length - history.length + (base ?? 0) < cursorLimit, '旧版历史游标超限 ' + key)

  let lastGuideSequence = 0
  const items = queue.map(row => {
    const id = String(row.id)
    // A new snapshot's supplier is checked against its own control and receipt below.
    const ownSupplier = row.kind === 'model' && !originalQueue.has(id) && typeof row.control_runtime === 'string'
    plainQueue(row, ownSupplier ? { ...settings, supplier: row.supplier ?? null } : settings, id, row.control !== null, row.control === null)
    requireEvidence((row.state === 'pending' || (row.state === 'uncertain' && originalQueue.has(id))) &&
      row.error === '' && !after.prepare('SELECT 1 FROM messages WHERE id=?').get(id),
      '队列含未决投递 ' + id)
    requireEvidence(row.model === null || !settings.model || row.model === settings.model, '队列含独立模型设置 ' + id)
    const files = readAttachments(after, row.attachments, key, id, budget)
    if (row.control !== null) {
      requireEvidence(row.text === '' && !files.length, '队列控制项含消息正文或附件 ' + id)
      const control = queueItemControl(row)
      return { ...identify(id, '', files, row, control), control, text: '', createdAt: millis(row.created, id) }
    }
    const text = wireText(row.text, 200_000, id, !triggerPrompt(id), !!files.length)
    const notBefore = row.not_before == null ? 0 : millis(row.not_before, id)
    const identity = identify(id, text, files, row)
    if (identity.guide) {
      requireEvidence(!notBefore && !identity.expectedNotBefore && !identity.submittedNotBefore &&
        typeof row.seq === 'number' && row.seq > lastGuideSequence, '待发引导顺序或发送时间无法回切 ' + id)
      lastGuideSequence = row.seq
    }
    return { ...identity, text, createdAt: millis(row.created, id),
      ...(notBefore ? { notBefore } : {}), ...encodeAttachments(files) }
  })
  const settledControls: SettledControl[] = []
  for (const receipt of receipts.values()) {
    const id = String(receipt.id)
    const data = member(after, 'queue_control_history', 'item', id)?.settled
    if (typeof data !== 'string') continue
    const row = JSON.parse(data) as Row
    requireEvidence(row.id === id && !pending.has(id), '队列控制项的执行证据冲突 ' + id)
    const createdAt = millis(row.created, id), settledAt = millis(row.settledAt, id)
    const control = queueItemControl(row)
    const removed = row.removed as unknown === true
    requireEvidence(settledAt >= createdAt && (removed || control.kind !== 'pause' ||
      (control.options.resume_at && settledAt >= Math.round(control.options.resume_at * 1000))),
    '暂停控制项尚未到达执行时间 ' + id)
    settledControls.push({ ...identify(id, '', [], undefined, control, removed), text: '', createdAt, control, settledAt,
      ...(removed ? { removed } : {}) })
  }
  const cancellations = related(after, 'session_trigger_cancellations', 'session', key)
  if (state?.hasDeliveryMetadata && !state.failedTurn && (state.manualPaused || state.sourceStopped) &&
      [null, 'completed'].includes(state.turnStatus) && !member(before, 'legacy_turn_checkpoints', 'session', key)) {
    const recorded = new Set(cancellations.map(row => row.item))
    for (const [item, decision] of reconciled) {
      if (typeof item !== 'string' || recorded.has(item) || decision.decision !== 'discard') continue
      const source = originalQueue.get(item)
      const data = source && member(before, 'legacy_outbox_items', 'item', item)?.data
      const trigger = typeof data === 'string' ? legacyTriggerOptions(JSON.parse(data)) : undefined
      // Older builds stored the explicit review without a separate cancellation record.
      if (source && trigger) cancellations.push({ item, name: trigger.name, text: source.text!,
        created: source.created!, cancelled: decision.created! })
    }
  }
  const cancelledTriggers = cancellations.map(row => {
    const id = String(row.item)
    const text = wireText(row.text, 200_000, id)
    const createdAt = millis(row.created, id), cancelledAt = millis(row.cancelled, id)
    requireEvidence(cancelledAt >= createdAt && !pending.has(id) && !mids.has(id) &&
      !member(before, 'session_trigger_cancellations', 'item', id) &&
      !member(after, 'native_attempts', 'id', id) && !member(after, 'session_trigger_messages', 'item', id) &&
      (!originalQueue.has(id) || originalQueue.get(id)?.created === createdAt),
    '触发取消缺少未投递证据 ' + id)
    const identity = identify(id, text, [], undefined, undefined, false, row)
    requireEvidence((identity.trigger ?? identity.legacyTrigger?.session_trigger ?? identity.legacyTrigger?.maintenance_agent) === row.name,
      '触发取消与原回执归属不符 ' + id)
    return { ...identity, text, createdAt, cancelledAt }
  })
  requireEvidence([...receipts.keys()].every(id => typeof id === 'string' && processed.has(id)) &&
    [...originalQueue.keys()].every(id => processed.has(id)) &&
    [...reconciled.keys()].every(item => processed.has(String(item))), '存在无法还原的队列删除、控制项或未决回执 ' + key)
  const expectedPause = state?.operatorPaused ?? !!state?.manualPaused
  const paused = !!member(after, 'queue_pauses', 'session', key)
  if (reopened) {
    requireEvidence(base !== null && base > 0 && (completed.length || items.length), '归档续问缺少原生历史边界或续问记录 ' + key)
    requireEvidence(items.length || expectedPause === paused || !state?.manualPaused || typeof state.operatorPaused === 'boolean',
      '归档旧快照缺少明确的手动暂停状态 ' + key)
  }
  requireEvidence(old || completed.length || items.length || settledControls.length || retired.length || cancelledTriggers.length,
    '新会话缺少可迁回正文或队列 ' + key)
  requireEvidence(review?.historyState !== 'registered-without-transcript' || !(completed.length || items.length),
    '旧会话已登记但没有可恢复的原生历史 ' + key)
  const delta: Session = { ...target, folder, name, base, completed, queue: items }
  if (automatic) {
    requireEvidence(!old && folder === terminalPlanFolder && base === null && (completed.length || items.length),
      '终端并行会话缺少可迁回记录 ' + key)
    delta.automatic = true
    delta.planSources = automatic
  }
  if (reopened) delta.reopened = true
  if (nameChange) delta.nameChange = nameChange
  if (runtime) delta.runtime = runtime
  if (settledControls.length) delta.settledControls = settledControls
  if (retired.length) delta.retired = retired
  if (cancelledTriggers.length) delta.cancelledTriggers = cancelledTriggers
  if (items.some(row => 'guide' in row && row.guide) ||
    (!items.length && expectedPause !== paused && (old || completed.length || settledControls.length || retired.length || cancelledTriggers.length))) {
    delta.queuePause = { expected: expectedPause, paused }
  }
  return { delta, identities }
}

function checkNumber(db: DatabaseSync, want: string, item: string, session: string, kind: 'id' | 'requestId', migrated: boolean) {
  const sources = kind === 'id' ? ['outbox'] : ['outbox-request', 'outbox-current-request']
  const reservations = db.prepare('SELECT session,source FROM legacy_submission_keys WHERE id=?').all(want)
  requireEvidence((!migrated || reservations.length) &&
    reservations.every(row => migrated && row.session === session && sources.includes(String(row.source))) &&
    (want === item || !db.prepare('SELECT 1 FROM receipts WHERE id=?').get(want)), '旧版编号已被其他提交占用 ' + want)
}

function projectTerminalPlanDestinations(db: DatabaseSync, enabled: boolean) {
  const result = new Map<string, { target: SessionRef; item: string; sources: QueuePlanSource[];
    images: { name: string; digest: string }[] }>()
  if (!enabled || !table(db, 'terminal_queue_transfers') || !db.prepare('SELECT 1 FROM terminal_queue_transfers LIMIT 1').get()) return result
  const access = new FolderAccess(db)
  const grants = access.read(terminalPlanFolder)
  requireEvidence(member(db, 'folder_sources', 'folder', terminalPlanFolder)?.source === 'automatic' &&
    member(db, 'folder_sharing', 'folder', terminalPlanFolder)?.owner === '' && !access.legacyDefault(terminalPlanFolder) &&
    folderRoles.every(role => grants[role].length === 0), '终端并行分组的管理员访问范围无法核对')
  const destinations = db.prepare(`SELECT destination,branch_item FROM terminal_queue_transfers
    GROUP BY destination,branch_item ORDER BY destination`).all()
  const items = db.prepare(`SELECT q.id,q.text FROM terminal_queue_transfers t JOIN terminal_queue q ON q.id=t.item
    WHERE t.destination=? AND t.branch_item=?`)
  const files = db.prepare('SELECT name,digest FROM terminal_queue_images WHERE item=? ORDER BY slot')
  for (const { destination, branch_item: item } of destinations) {
    requireEvidence(validKey(item) && typeof destination === 'string' && !result.has(destination), '终端并行分支回执不唯一')
    const session = member(db, 'sessions', 'key', destination)
    requireEvidence(session?.ai === 'claude-code' && validKey(session.id) && session.folder === terminalPlanFolder &&
      destination === keyOf({ ai: 'claude-code', id: session.id }), '终端并行分支目录不一致 ' + destination)
    const original = new Map(items.all(destination, item).map(source => [source.id, source.text]))
    const saved = member(db, 'queue_plan_sources', 'item', item)?.sources
    const sources = typeof saved === 'string' ? JSON.parse(saved) as QueuePlanSource[] : undefined
    const missing = '终端并行分支原文或附件记录缺失 ' + destination
    requireEvidence(Array.isArray(sources) && sources.length > 0 && sources.length <= 100 && sources.length === original.size, missing)
    const images: { name: string; digest: string }[] = []
    for (const source of sources) {
      requireEvidence(source && validKey(source.id) && typeof source.text === 'string' &&
        Object.keys(source).every(key => key === 'id' || key === 'text' || key === 'files') &&
        original.get(source.id) === source.text, missing)
      original.delete(source.id)
      const attached = files.all(source.id)
      requireEvidence(isDeepStrictEqual(source.files ?? [], attached.map(file => file.name)), missing)
      for (const { name, digest } of attached) {
        requireEvidence(typeof name === 'string' && typeof digest === 'string', missing)
        images.push({ name, digest })
      }
    }
    result.set(destination, { target: { ai: 'claude-code', id: session.id }, item, sources, images })
  }
  requireEvidence(db.prepare('SELECT key FROM sessions WHERE folder=?').all(terminalPlanFolder).every(row =>
    typeof row.key === 'string' && result.has(row.key)), '终端并行分组含缺少来源的会话')
  return result
}

function project(before: DatabaseSync, after: DatabaseSync, evidence: Evidence,
  scope: ReturnType<typeof selection>, mapping?: SupplierMapping, sealedTriggers: readonly Record<string, unknown>[] = [],
  repair: ReadonlyMap<string, LegacyFolderDefaults> = new Map()) {
  const reviews = new Map(evidence.sessions.map(row => [keyOf(row.source), row]))
  requireEvidence(reviews.size === evidence.sessions.length, '批量清单会话编号重复')
  const terminalBranches = projectTerminalPlanDestinations(after, scope.allWebChanges)
  const folders = new Set(scope.folders), access = new Set(scope.access)
  if (terminalBranches.size) {
    folders.delete(terminalPlanFolder)
    access.delete(terminalPlanFolder)
  }
  const { memos: memoChanges, excerpts: excerptChanges } = scope.allWebChanges
    ? projectLegacyWebCards(before, after) : { memos: [], excerpts: [] }
  const documentChanges = scope.allWebChanges ? projectLegacyWebDocuments(before, after) : []
  const autoPlanChanges = scope.allWebChanges ? projectAutoPlanChanges(before, after) : []
  const triggerChanges = scope.allWebChanges ? projectLegacyTriggerChanges(after, sealedTriggers) : []
  const changedRules = new Set(triggerChanges.map(change => change.name))
  const planBranches = scope.allWebChanges
    ? projectPlanBranches(before, after, new Set([...terminalBranches.values()].map(row => row.item)))
    : new Map<string, PlanBranch>()
  const favoriteChanges = scope.allWebChanges ? projectLegacyWebFavorites(before, after) : []
  const feedbackCategoryChanges = scope.allWebChanges ? projectLegacyFeedbackCategories(before, after, evidence.feedbackCategoryCount) : []
  const itemIds = new Set<string>(), requestIds = new Set<string>()
  const sessions: Session[] = []
  const queueTargets = new Map<string, { session: string; item: string; text: string; existingItem: boolean; completedMessage?: string }>()
  const deleted = new Set([...folders].filter(folder => member(after, 'folder_layout', 'folder', folder)?.removed === 1))
  const created = new Set([...folders].filter(folder => !deleted.has(folder) &&
    !member(before, 'folders', 'id', folder) && member(after, 'folders', 'id', folder)))
  const edits = { ...scope, folders, access, deleted, created, repair, mapping }
  requireEvidence(!scope.accounts.length || access.size || created.size, '账号映射仅用于所选分组授权或新分组')
  const original = deleted.size || created.size ? webPlacements(before) : new Map<string, PlacementRow>()
  const archivedRows = deleted.size || created.size ? webPlacements(after, true) : new Map<string, PlacementRow>()
  const targets = new Map(scope.sessions.map(target => [keyOf(target), target]))
  for (const [key, branch] of terminalBranches) targets.set(key, branch.target)
  if (changedRules.size) {
    const legacyQueues = before.prepare(`SELECT s.ai,s.id,l.data FROM legacy_outbox_items l
      JOIN queue q ON q.id=l.item JOIN sessions s ON s.key=q.session`)
    for (const row of legacyQueues.iterate()) {
      const trigger = legacyTriggerOptions(JSON.parse(String(row.data)))
      if (trigger && changedRules.has(trigger.name)) {
        const target = { ai: row.ai as SessionRef['ai'], id: String(row.id) }
        targets.set(keyOf(target), target)
      }
    }
  }
  if (created.size) {
    for (const [key, row] of webPlacements(after)) {
      if (created.has(row.folder)) targets.set(key, { ai: row.ai, id: row.id })
    }
  }
  for (const [key, row] of original) {
    if (deleted.has(row.folder)) targets.set(key, { ai: row.ai, id: row.id })
  }
  for (const [key, row] of archivedRows) {
    if (!deleted.has(row.folder) && !created.has(row.folder)) continue
    if (original.has(key) || !member(before, 'sessions', 'key', key)) targets.set(key, { ai: row.ai, id: row.id })
  }
  const { folderChanges, folderDeletes, folderOrder } = projectFolders(before, after, evidence, edits, mapping)
  const toLegacy = access.size || created.size ? rollbackAccounts(evidence, new FolderAccess(before), scope.accounts) : undefined
  const folderCreates = toLegacy ? projectCreatedFolders(after, edits, toLegacy, mapping) : []
  const folderAccess = toLegacy ? projectFolderAccess(before, after, evidence, edits, toLegacy) : []
  const layout = projectLayout(before, after, [...targets.values()], evidence, edits)
  const placements = new Set(layout.flatMap(({ expected, current }) => [...expected, ...current]).map(keyOf))
  const parents = new Map(layout.flatMap(folder => folder.current).map(row => [keyOf(row), row.parent]))
  const archived = new Set(layout.flatMap(folder => folder.archived ?? []).map(keyOf))
  const budget = { remaining: maxBytes }
  const terminalTargets = new Map<string, string>()
  const terminalCommentChanges = scope.allWebChanges ? projectLegacyTerminalComments(after) : []
  const terminalModelSettings = scope.allWebChanges ? projectTerminalModelSettings(after) : []
  const terminalAutoPlans = scope.allWebChanges ? projectTerminalAutoPlans(after) : []
  const terminalChanges = scope.allWebChanges ? projectLegacyTerminalRollback(after, budget, terminalTargets) : []
  const terminalLegacyChanges = scope.allWebChanges ? projectInheritedTerminalRollback(after, evidence.node, terminalTargets, budget) : []
  const terminalQueueOrder = projectTerminalQueueOrder(after, [...terminalChanges, ...terminalLegacyChanges])
  for (const key of [...targets.keys()].sort()) {
    const target = targets.get(key)!
    const placement = archived.has(key) ? 'archived' : placements.has(key) ? 'placed' : 'ordinary'
    const archivedParent = archivedRows.get(key)?.parent
    const parent = archivedParent ? archivedRows.get(archivedParent) : undefined
    const review = reviews.get(key)
    const terminalBranch = terminalBranches.get(key)
    const { delta, identities } = sessionDelta(before, after, target, review, budget,
      placement, parents.get(key) ?? (parent ? { ai: parent.ai, id: parent.id } : null),
      edits, mapping, scope.allWebChanges, planBranches, terminalBranch?.sources)
    if (terminalBranch) {
      const delivery = delta.queue.find(item => item.id === terminalBranch.item) ??
        delta.completed.find(item => item.id === terminalBranch.item)?.messages[0]
      requireEvidence(delivery, '终端并行分支缺少对应投递回执 ' + key)
      requireEvidence(isDeepStrictEqual((delivery.attachments ?? []).map(({ name, sha256 }) => ({ name, digest: sha256 })),
        terminalBranch.images), '终端并行分支图片与原始队列不一致 ' + key)
      requireEvidence(!delta.completed.length || scope.nativeContinuity, '已完成的终端并行会话需一并回切原生历史 ' + key)
    }
    if (scope.nativeContinuity && delta.base && review?.rawHistorySha256) {
      delta.prefixSha256 = review.rawHistorySha256
      if (review.prefixToolSha256 && (delta.completed.length || member(after, 'native_threads', 'session', key))) {
        delta.prefixToolSha256 = review.prefixToolSha256
      }
    }
    const pending = new Map(delta.queue.filter(row => !row.control).map(row => [row.id, row]))
    const completed = new Map(delta.completed.map(row => [row.id, row.messages[0]!]))
    for (const [item, { identity, old }] of identities) {
      const queued = pending.get(identity.id)
      const sent = old ? completed.get(identity.id) : undefined
      if (queued) queueTargets.set(item, { session: key, item: identity.id, text: queued.text, existingItem: old })
      if (sent) queueTargets.set(item, { session: key, item: identity.id, text: sent.text, existingItem: true, completedMessage: sent.id })
      for (const [kind, seen] of [['id', itemIds], ['requestId', requestIds]] as const) {
        const number = identity[kind]
        requireEvidence(!seen.has(number), '包内编号重复 ' + number)
        seen.add(number)
        checkNumber(before, number, item, key, kind, old)
        checkNumber(after, number, item, key, kind, old)
      }
    }
    if (delta.completed.length || delta.queue.length || delta.nameChange || delta.runtime ||
      delta.settledControls?.length || delta.queuePause || delta.retired?.length || delta.cancelledTriggers?.length) sessions.push(delta)
  }
  const bundled = new Map(sessions.map(row => [keyOf(row), row]))
  const triggerTargets = new Map(triggerChanges.filter(change => change.current?.enabled)
    .map(change => [change.name, keyOf({ ai: change.current!.ai, id: change.current!.session_id })]))
  for (const session of sessions) for (const item of session.queue) {
    const previous = item.legacyTrigger?.session_trigger ?? item.legacyTrigger?.maintenance_agent
    const name = item.trigger ?? previous
    if (item.trigger !== undefined || (previous && changedRules.has(previous))) {
      requireEvidence(typeof name === 'string' && triggerTargets.get(name) === keyOf(session),
        '待发触发投递缺少匹配的回切规则 ' + item.id)
    }
  }
  for (const [key, branch] of planBranches) {
    const output = bundled.get(key)
    const dispatches = branch.consumedBy ? output?.retired : output && [...output.queue, ...output.completed]
    requireEvidence(dispatches?.some(item => item.id === branch.identity.id) &&
      bundled.get(branch.source)?.retired?.filter(item => item.branch.item === branch.identity.id).length === branch.inputs.length,
    '排程分支缺少可迁回的去向或防重回执 ' + branch.primary)
  }
  const automatic = new Set(terminalBranches.keys())
  const { changes: queueCommentChanges, promoted } = scope.allWebChanges ? projectQueueComments(before, after, (ref, item) => {
    const key = keyOf(ref)
    const projected = queueTargets.get(item)
    if (projected) {
      requireEvidence(projected.session === key, '排队评论会话归属冲突 ' + item)
      const { session, ...target } = projected
      return target
    }
    const unchangedQueue = queueRows(before, key).find(row => row.id === item)
    const current = queueRows(after, key).find(row => row.id === item)
    requireEvidence(!bundled.has(key) && reviews.has(key) && unchangedQueue && unchangedQueue.control === null &&
      unchangedQueue.state === 'uncertain' && unchangedQueue.attempt === null && isDeepStrictEqual(unchangedQueue, current) &&
      isDeepStrictEqual(member(before, 'legacy_outbox_items', 'item', item), member(after, 'legacy_outbox_items', 'item', item)),
    '排队评论所属待发项缺少回切证据 ' + item)
    const identity = plainLegacyQueue(before, unchangedQueue, key, undefined, true)
    const target = { item: identity.id, existingItem: true, text: wireText(unchangedQueue.text, 200_000, item, !identity.legacyTrigger, true) }
    queueTargets.set(item, { session: key, ...target })
    return target
  }, automatic) : { changes: [], promoted: new Map<string, string>() }
  const commentChanges = scope.allWebChanges ? projectLegacyWebComments(before, after, promoted, automatic) : []
  requireEvidence([...memoChanges, ...excerptChanges, ...documentChanges].every(change => change.expectedFolder !== null ||
    bundled.get(keyOf(change))?.base === null), '新建会话的私人内容缺少可回切的会话记录')
  requireEvidence(autoPlanChanges.every(change => change.expectedFolder !== null ||
    bundled.get(keyOf(change))?.base === null), '新建会话的自动排程缺少可回切的会话记录')
  for (const change of excerptChanges) if (change.imported) {
    requireEvidence(bundled.get(keyOf(change))?.completed.some(turn => turn.messages.some(message =>
      message.id === change.message && message.role === change.role && message.createdAt === change.ts)),
    '摘录引用的新消息未包含在回切包 ' + change.message)
  }
  for (const change of [...favoriteChanges, ...commentChanges]) if (change.imported) {
    requireEvidence(bundled.get(keyOf(change))?.completed.some(turn => turn.messages.some(message =>
      message.id === change.message && message.role === change.role && message.createdAt === change.snapshot?.ts)),
    '评论或收藏引用的新消息未包含在回切包 ' + change.message)
  }
  requireEvidence(sessions.length || memoChanges.length || excerptChanges.length || favoriteChanges.length || commentChanges.length || queueCommentChanges.length ||
    documentChanges.length || autoPlanChanges.length || feedbackCategoryChanges.length || layout.length || folderChanges.length || folderDeletes.length ||
    folderCreates.length || folderAccess.length || folderOrder || triggerChanges.length || terminalChanges.length || terminalLegacyChanges.length ||
    terminalCommentChanges.length || terminalModelSettings.length || terminalAutoPlans.length,
    '所选范围没有可导出的正文、队列、目录或运行设置')
  return { format, node: evidence.node, sessions, ...(layout.length ? { layout } : {}),
    ...(memoChanges.length ? { memoChanges } : {}),
    ...(documentChanges.length ? { documentChanges } : {}),
    ...(autoPlanChanges.length ? { autoPlanChanges } : {}),
    ...(triggerChanges.length ? { triggerChanges } : {}),
    ...(terminalChanges.length ? { terminalChanges } : {}),
    ...(terminalLegacyChanges.length ? { terminalLegacyChanges } : {}),
    ...(terminalQueueOrder.length ? { terminalQueueOrder } : {}),
    ...(terminalCommentChanges.length ? { terminalCommentChanges } : {}),
    ...(terminalModelSettings.length ? { terminalModelSettings } : {}),
    ...(terminalAutoPlans.length ? { terminalAutoPlans } : {}),
    ...(excerptChanges.length ? { excerptChanges } : {}),
    ...(favoriteChanges.length ? { favoriteChanges } : {}),
    ...(commentChanges.length ? { commentChanges } : {}),
    ...(queueCommentChanges.length ? { queueCommentChanges } : {}),
    ...(feedbackCategoryChanges.length ? { feedbackCategoryChanges } : {}),
    ...(folderChanges.length ? { folderChanges } : {}), ...(folderDeletes.length ? { folderDeletes } : {}),
    ...(folderAccess.length ? { folderAccess } : {}),
    ...(folderCreates.length ? { folderCreates } : {}),
    ...(folderOrder ? { folderOrder } : {}) }
}

export async function publishWebRollbackArtifact(output: string, payload: string) {
  const path = resolve(output)
  const temporary = join(dirname(path), '.web-rollback-' + randomUUID() + '.tmp')
  const file = await open(temporary, 'wx', 0o600)
  try {
    try { await file.writeFile(payload, 'utf8'); await file.sync() }
    finally { await file.close() }
    try { await link(temporary, path) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const stat = await lstat(path)
      requireEvidence(stat.isFile() && stat.size === Buffer.byteLength(payload) &&
        (await readFile(path)).equals(Buffer.from(payload)), '输出已存在且内容不同')
    }
  } finally { await unlink(temporary) }
}

/** Project the selected web sessions offline. The stopped backup and sealed baseline are read-only. */
export async function exportLegacyWebRollback(acl: string, batch: string, backup: string, selectionFile: string,
  output: string, sourceStopped: boolean, supplierMappingFile?: string) {
  requireEvidence(sourceStopped, '须确认 LingNet 已停止写入')
  const stat = await lstat(selectionFile)
  requireEvidence(stat.isFile() && stat.size <= 256 * 1024, '选择文件须为不超过 256 KiB 的普通 JSON 文件')
  const scope = selection(JSON.parse((await readFile(selectionFile, 'utf8')).replace(/^\uFEFF/, '')))
  const supplierMapping = supplierMappingFile ? await readLegacySupplierMapping(supplierMappingFile) : undefined
  const verified = await verifyWorkspace(backup)
  requireEvidence(verified.mode === 'native', '须使用原生工作区备份')
  const database = join(resolve(backup), 'workspace.sqlite')
  const { result: bundle } = await checkedLegacyAcl(acl, undefined, async (before, seal, binding) => {
    const evidence = await legacyBatchRollbackEvidence(batch, seal)
    if (supplierMapping && evidence.supplierMappingDigest) {
      requireEvidence(legacySupplierMappingDigest(supplierMapping) === evidence.supplierMappingDigest,
        '供应映射与原迁移候选封存不符')
    }
    const after = new Repository(database, false, true, false, true, binding)
    try {
      const markers = after.db.prepare(`SELECT id FROM workspace_migrations
        WHERE id IN ('legacy-hosted-takeover', 'legacy-hosted-takeover-started')`).all()
      requireEvidence(after.hostedTakeoverSourceDigest() === seal.databaseSha256 && after.legacyBatchEvidence() === seal.evidenceSha256 &&
        markers.length === 2,
        '原生备份与 ACL 基线锚点不匹配')
      let effective = scope
      if (scope.allWebChanges) {
        requireEvidence(evidence.completeDirectory, '自动识别全部回切变更要求全量目录封存')
        const { ranksChanged, ...changed } = changedLegacyWebScope(before.db, after.db)
        effective = { ...scope, ...changed, folderOrder: ranksChanged ||
          !isDeepStrictEqual(webFolderOrder(before.db), webFolderOrder(after.db)) }
      }
      const repair = after.legacyFolderDefaultsProof()
      const sealedWebFolders = new Set(evidence.folders.filter(row => !row.source.source).map(row => row.source.id))
      requireEvidence([...repair.keys()].every(folder => sealedWebFolders.has(folder)), '分组补迁凭据超出原接管分组范围')
      const wire = project(before.db, after.db, evidence, effective, supplierMapping, after.hostedGoalProof()?.triggers, repair)
      requireEvidence(await workspaceFileDigest(database) === verified.sha256 &&
        await workspaceFileDigest(join(resolve(acl), databaseName('demo'))) === seal.databaseSha256, '校验后的输入已变化')
      return wire
    } finally { after.close() }
  })
  requireEvidence(bundle, '无法生成回切包')
  const payload = JSON.stringify(scope.nativeContinuity ? { ...bundle, sourceWorkspaceSha256: verified.sha256 } : bundle)
  requireEvidence(Buffer.byteLength(payload) <= maxBytes, '回切包超过 128 MiB')
  await publishWebRollbackArtifact(output, payload)
  const archived = bundle.layout?.reduce((count, group) => count + (group.archived?.length ?? 0), 0) ?? 0
  const retired = bundle.sessions.reduce((count, session) => count + (session.retired?.length ?? 0), 0)
  const cancelledTriggers = bundle.sessions.reduce((count, session) => count + (session.cancelledTriggers?.length ?? 0), 0)
  return { node: bundle.node, sessions: bundle.sessions.length,
    ...(bundle.terminalChanges ? { terminalChanges: bundle.terminalChanges.length } : {}),
    ...(bundle.terminalLegacyChanges ? { terminalLegacyChanges: bundle.terminalLegacyChanges.length } : {}),
    ...(bundle.terminalCommentChanges ? { terminalCommentChanges: bundle.terminalCommentChanges.length } : {}),
    ...(bundle.terminalModelSettings ? { terminalModelSettings: bundle.terminalModelSettings.length } : {}),
    ...(bundle.terminalAutoPlans ? { terminalAutoPlans: bundle.terminalAutoPlans.length } : {}),
    ...(cancelledTriggers ? { cancelledTriggers } : {}),
    ...(scope.allWebChanges ? { allWebChanges: true } : {}),
    ...(bundle.memoChanges ? { memoChanges: bundle.memoChanges.length } : {}),
    ...(bundle.documentChanges ? { documentChanges: bundle.documentChanges.length } : {}),
    ...(bundle.excerptChanges ? { excerptChanges: bundle.excerptChanges.length } : {}),
    ...(bundle.favoriteChanges ? { favoriteChanges: bundle.favoriteChanges.length } : {}),
    ...(bundle.commentChanges ? { commentChanges: bundle.commentChanges.length } : {}),
    ...(bundle.queueCommentChanges ? { queueCommentChanges: bundle.queueCommentChanges.length } : {}),
    ...(bundle.feedbackCategoryChanges ? { feedbackCategoryChanges: bundle.feedbackCategoryChanges.length } : {}),
    ...(bundle.autoPlanChanges ? { autoPlanChanges: bundle.autoPlanChanges.length } : {}),
    ...(bundle.triggerChanges ? { triggerChanges: bundle.triggerChanges.length } : {}),
    ...(bundle.layout ? { catalogFolders: bundle.layout.length } : {}),
    ...(bundle.folderChanges ? { folderChanges: bundle.folderChanges.length } : {}),
    ...(bundle.folderDeletes ? { deletedFolders: bundle.folderDeletes.length } : {}),
    ...(bundle.folderAccess ? { folderAccessChanges: bundle.folderAccess.length } : {}),
    ...(bundle.folderCreates ? { createdFolders: bundle.folderCreates.length } : {}),
    ...(bundle.folderOrder ? { reorderedFolders: bundle.folderOrder.current.length } : {}),
    ...(archived ? { archivedSessions: archived } : {}),
    ...(retired ? { retired } : {}),
    completed: bundle.sessions.reduce((count, session) => count + session.completed.length, 0),
    queued: bundle.sessions.reduce((count, session) => count + session.queue.length, 0) }
}
