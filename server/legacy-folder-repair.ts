import { createHash } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { harnesses, validFolderDisplayLimit, type Folder, type Harness } from '../src/domain.ts'
import { LegacyReader } from './legacy-reader.ts'
import { foldersForLegacySeal, verifiedLegacyBatch } from './legacy-stage.ts'
import { databaseName } from './storage-snapshot.ts'

const format = 'lingnet-legacy-folder-defaults-repair-v1'
const byteLimit = 512 * 1024
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const hash = (value: unknown) => typeof value === 'string' && /^[a-f\d]{64}$/.test(value)
const identifier = /^[a-z\d][a-z\d._-]{0,159}$/i
const fields = ['preferredHarness', 'displayLimit', 'runtimeDefaults', 'supplierDefaults', 'permissionDefaults'] as const
export type LegacyFolderDefaults = Pick<Folder, typeof fields[number]>
export type RepairFolder = LegacyFolderDefaults & Pick<Folder, 'id' | 'harness'>
type RepairEvidence = { format: typeof format | 'lingnet2-legacy-folder-defaults-repair-v1'; batchEvidence: string; node: string; folders: RepairFolder[] }
export type LegacyFolderRepair = RepairEvidence & { sha256: string }

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function validText(value: unknown, limit: number, allowEmpty = false) {
  return typeof value === 'string' && (allowEmpty || value.length > 0) && [...value].length <= limit && !/[\x00-\x1f\x7f]/.test(value)
}
function validHarness(value: unknown): value is Harness {
  return typeof value === 'string' && harnesses.includes(value as Harness)
}
function validRuntimeMap(value: unknown, valid: (config: unknown, ai: Harness) => boolean) {
  return value === undefined || (object(value) && Object.keys(value).length > 0 &&
    Object.entries(value).every(([ai, config]) => validHarness(ai) && valid(config, ai)))
}
function validFolder(value: unknown): value is RepairFolder {
  if (!object(value)) return false
  const { id, harness, preferredHarness, displayLimit, runtimeDefaults, supplierDefaults, permissionDefaults } = value
  return typeof id === 'string' && identifier.test(id) && validHarness(harness) &&
    Object.keys(value).every(key => key === 'id' || key === 'harness' || fields.some(field => field === key)) &&
    fields.some(field => value[field] !== undefined) &&
    (preferredHarness === undefined || validHarness(preferredHarness)) &&
    (displayLimit === undefined || validFolderDisplayLimit(displayLimit)) &&
    validRuntimeMap(runtimeDefaults, (config, ai) => ai !== harness && object(config) &&
      Object.keys(config).length > 0 && Object.entries(config).every(([key, value]) =>
        key === 'model' ? validText(value, 200) : key === 'effort' && validText(value, 50))) &&
    validRuntimeMap(supplierDefaults, config => object(config) && Object.keys(config).length === 1 &&
      validText(config.legacyResource, 200, true)) &&
    validRuntimeMap(permissionDefaults, mode => validText(mode, 100))
}
function validate(value: unknown): LegacyFolderRepair {
  if (!object(value)) throw new Error('旧版分组补迁凭据无效')
  const { sha256, ...evidence } = value
  const { batchEvidence, node, folders } = evidence
  if ((evidence.format !== format && evidence.format !== 'lingnet2-legacy-folder-defaults-repair-v1') ||
    Object.keys(evidence).length !== 4 || !hash(sha256) || digest(evidence) !== sha256 ||
    !hash(batchEvidence) || typeof node !== 'string' || !identifier.test(node) ||
    !Array.isArray(folders) || folders.length > 1024 || !folders.every(validFolder) ||
    new Set(folders.map(folder => folder.id)).size !== folders.length) throw new Error('旧版分组补迁凭据无效')
  return value as LegacyFolderRepair
}

export async function readLegacyFolderRepair(file: string) {
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size > byteLimit) throw new Error('旧版分组补迁凭据须为普通 JSON 文件')
  return validate(JSON.parse(await readFile(file, 'utf8')))
}

export async function stageLegacyFolderRepair(batch: string, origin: string, token: string, destination?: string) {
  if (!token.trim()) throw new Error('需要授权的旧版管理令牌 LINGNET_LEGACY_TOKEN')
  const original = await verifiedLegacyBatch(batch, join(resolve(batch), databaseName('demo')))
  const seal = original.stoppedSourceSeal
  if (!original.completeDirectory || !seal || !original.sourceNode) throw new Error('缺少原接管批次的旧版分组目录封存')
  const legacy = new LegacyReader(origin, token)
  const version = seal.folderSidebarSettings ?? 0
  async function capture() {
    const node = await legacy.migrationNodeId()
    const folders = await legacy.migrationWebFolders()
    if (node !== original.sourceNode || digest(foldersForLegacySeal(folders, seal?.folderSidebarSettings)) !== seal?.webFoldersSha256) {
      throw new Error('旧版节点或分组基线与原接管批次不一致')
    }
    return folders
  }
  const folders = await capture()
  if (digest(await capture()) !== digest(folders)) throw new Error('读取期间旧版分组配置发生变化')
  const patches: RepairFolder[] = folders.flatMap(folder => {
    const { id, harness, preferredHarness, displayLimit, runtimeDefaults, supplierDefaults, permissionDefaults } = folder
    const absent = { id, harness, preferredHarness: version < 1 ? preferredHarness : undefined,
      displayLimit: version < 1 ? displayLimit : undefined, runtimeDefaults: version < 2 ? runtimeDefaults : undefined,
      supplierDefaults: version < 3 ? supplierDefaults : undefined, permissionDefaults: version < 4 ? permissionDefaults : undefined }
    return fields.some(field => absent[field] !== undefined) ? [absent] : []
  })
  const evidence: RepairEvidence = { format, batchEvidence: original.evidenceSha256, node: original.sourceNode, folders: patches }
  const payload = { ...evidence, sha256: digest(evidence) }
  const encoded = JSON.stringify(payload)
  validate(JSON.parse(encoded))
  if (Buffer.byteLength(encoded) > byteLimit) throw new Error('旧版分组补迁凭据超出大小限制')
  if (destination) await writeFile(destination, encoded, { flag: 'wx', mode: 0o600 })
  return { verified: true, folders: patches.length, preferredHarnesses: patches.filter(folder => folder.preferredHarness).length,
    displayLimits: patches.filter(folder => folder.displayLimit !== undefined).length,
    runtimeDefaults: patches.reduce((total, folder) => total + Object.keys(folder.runtimeDefaults ?? {}).length, 0),
    supplierDefaults: patches.reduce((total, folder) => total + Object.keys(folder.supplierDefaults ?? {}).length, 0),
    permissionDefaults: patches.reduce((total, folder) => total + Object.keys(folder.permissionDefaults ?? {}).length, 0) }
}
