import { backupWorkspace, databaseName, restoreWorkspace, verifyWorkspace } from './storage-snapshot.ts'
import { backupWorkspaceScope } from './migration-hold.ts'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { isDeepStrictEqual } from 'node:util'
import { stageLegacyBatch, stageLegacyFolders, stageLegacyHistory, verifyLegacyHistory } from './legacy-stage.ts'
import { stageLegacyFolderRepair } from './legacy-folder-repair.ts'
import { legacyDeliverySelectionLimit, legacyDeliverySource } from './legacy-delivery-source.ts'
import { legacyTerminalSource } from './legacy-terminal-source.ts'
import { auditLegacyMigration, readSharedMigrationActivity } from './legacy-migration-audit.ts'
import { LegacyReader } from './legacy-reader.ts'
import { legacyPersonalSource } from './legacy-personal-cards.ts'
import { legacyPrivateCensus } from './legacy-private-scope.ts'
import { ServiceError } from './service-error.ts'
import { auditLegacyAclAccounts, auditLegacyPrivateScope, stageLegacyAcl, stageLegacyHostedTakeover, stageLegacyWriteRehearsal,
  verifyLegacyAcl, verifyLegacyHostedTakeover } from './legacy-acl.ts'
import { rehearseLegacyNative } from './legacy-native-rehearsal.ts'
import { readHostedCheckpointSelection } from './legacy-hosted-checkpoints.ts'
import { legacyGoalTransfer } from './legacy-hosted-goals.ts'
import { backfillLegacyPeerRuntimes, stagePeerDirectory } from './peer-directory.ts'
import { stageLegacyPeerHistory, verifyLegacyPeerHistory } from './legacy-peer-history.ts'
import { openLegacyPeerTasks, stageLegacyPeerTasks, stageLegacyPeerTaskStream } from './legacy-peer-tasks.ts'
import { auditLegacyPeerNativeThreads, auditLegacyPeerTakeover, stageLegacyPeerNativeThreads, stageLegacyPeerTakeover,
  verifyLegacyPeerTakeover } from './legacy-peer-task-takeover.ts'
import { exportLegacyPeerRollback } from './legacy-peer-rollback.ts'
import { exportLegacyWebRollback } from './legacy-web-rollback.ts'
import { stageLegacyNativeRollback, stageLegacyWebNativeRollback } from './legacy-native-rollback.ts'
import { PeerTrash } from './peer-trash.ts'
import { auditLegacyCombinations, combinationStageReport, stageLegacyCombinations } from './legacy-combination.ts'
import { readCombinationStage } from './runtime-combination.ts'
import { NativeRunner } from './harness.ts'
import { harnesses, type Harness, type SessionRef } from '../src/domain.ts'

const help = `LingNet recovery (local workspace data only)
  npm run recovery -- backup <demo|native> <data-dir> <new-backup-dir> [--runtime-hold-url <loopback-status-url> --runtime-hold-id <id>]
  npm run recovery -- verify <backup-dir>
  npm run recovery -- restore <backup-dir> <new-data-dir>
  npm run recovery -- stage-legacy-history <ai> <session-id> <new-data-dir>
  npm run recovery -- stage-legacy-directory <new-data-dir> --delivery-python <python> --delivery-data <old-data-dir> [--stopped-source] [--supplier-mapping <mapping.json> --combinations <candidate.json> [--combination-source <loopback-origin>]]
  npm run recovery -- stage-legacy-batch <selection.json> <new-data-dir> [--include-outbox [--delivery-python <python> --delivery-data <old-data-dir>]] [--all-folders] [--complete-directory] [--supplier-mapping <mapping.json> --combinations <candidate.json>]
  npm run recovery -- stage-legacy-folders <new-data-dir>
  npm run recovery -- audit-legacy-folder-repair <original-batch-dir> [new-proof.json]
    Uses LINGNET_LEGACY_URL and LINGNET_LEGACY_TOKEN; opens in recovery mode only.
  npm run recovery -- audit-legacy-migration <old-python> <old-data-dir> [--shared-active-audit <report.json>]
  npm run recovery -- audit-legacy-private-scope <old-python> <old-data-dir> [--compare <batch-dir> <acl-map.json>]
    Uses the same legacy URL and token. Compares read-only catalog and delivery snapshots.
  npm run recovery -- verify-legacy-history <data-dir>
  npm run recovery -- audit-legacy-acl-accounts <batch-dir> <mapping.json>
    Uses LINGNET_TARGET_ADMIN_TOKEN. Read-only.
  npm run recovery -- stage-legacy-acl <batch-dir> <mapping.json> <new-data-dir> [--verify-target-accounts] [--cards-python <python> --cards-data <old-data-dir>]
  npm run recovery -- stage-legacy-write-rehearsal <acl-dir> <new-data-dir>
  npm run recovery -- stage-legacy-hosted-takeover <acl-dir> <new-data-dir> --source-stopped [--native-checkpoints <sessions.json>] [--same-host-native-backup <stopped-native-backup-dir>] [--goal-source <batch-dir> <python> <stopped-legacy-data-dir>] [--peer-history-origin <loopback-origin>]
  npm run recovery -- verify-legacy-hosted-takeover <data-dir> [--complete-baseline <acl-dir> <batch-dir> [--stopped-delivery <python> <old-data-dir> [--stopped-source <read-only-mirror-origin> [--private-mapping <acl-map.json>]]]]
  npm run recovery -- verify-legacy-hosted-takeover <data-dir> --workspace-scope
  npm run recovery -- stage-legacy-peers <roster.json> <new-data-dir> <local-node-id>
  npm run recovery -- backfill-legacy-peer-runtimes <existing-data-dir> <local-node-id> < roster.json
  npm run recovery -- stage-legacy-peer-history <local-node-id> <new-data-dir>
  npm run recovery -- verify-legacy-peer-history <data-dir>
  npm run recovery -- stage-legacy-peer-tasks <legacy-node-id> <new-data-dir>
  npm run recovery -- stage-legacy-peer-task-stream <legacy-node-id> <new-data-dir> (NDJSON on stdin)
  npm run recovery -- verify-legacy-peer-tasks <data-dir>
  npm run recovery -- inspect-legacy-peer-tasks <data-dir> [session-id]
  npm run recovery -- stage-legacy-peer-takeover <archive-dir> <session-id|--all> <new-data-dir> --source-stopped [--codex-evidence <bindings.json>] [--claude-evidence <bindings.json>]
  npm run recovery -- verify-legacy-peer-takeover <staged-data-dir>
  npm run recovery -- audit-legacy-peer-takeover <archive-dir> <staged-data-dir> [--codex-evidence <bindings.json>] [--claude-evidence <bindings.json>]
  npm run recovery -- audit-legacy-peer-native-threads <archive-dir>
  npm run recovery -- stage-legacy-peer-native-threads <archive-dir> <new-profile-dir> --source-stopped
    Original profiles use LINGNET_PEER_LEGACY_CODEX_HOME, LINGNET_PEER_LEGACY_CLAUDE_HOME and LINGNET_PEER_LEGACY_DSH_HOME.
  npm run recovery -- export-legacy-peer-rollback <archive-dir> <native-backup-dir> <new-bundle.json> --source-stopped
  npm run recovery -- export-legacy-web-rollback <acl-dir> <batch-dir> <native-backup-dir> <selection.json> <bundle.json> --source-stopped [--supplier-mapping <mapping.json>]
  npm run recovery -- stage-legacy-native-rollback <native-backup-dir> <ai> <session-id> <isolated-legacy-runner-dir> --source-stopped [--acl <acl-dir>]
  npm run recovery -- stage-legacy-web-native-rollback <native-backup-dir> <bundle.json> <legacy-runner-dirs.json> <native-manifest.json> --source-stopped [--acl <acl-dir>]
    Selection is a JSON array of {ai,id}. The original batch manifest supplies the native history boundary.
  npm run recovery -- stage-legacy-combinations <supplier-mapping.json> <new-file.json>
  npm run recovery -- audit-legacy-combinations
  npm run recovery -- verify-legacy-combinations <candidate.json> [--runtime]
  npm run recovery -- verify-legacy-trash
    Uses LINGNET_PEER_LEGACY_TRASH_DIR and LINGNET_PEER_TRASH_PATHS. Read-only.
  npm run recovery -- rehearse-legacy-native <acl-dir> <ai> <session-id>
  npm run recovery -- verify-legacy-acl <data-dir>`

function nativeBindings(args: string[]) {
  const bindings: Parameters<typeof stageLegacyPeerTakeover>[4] = {}
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]
    const path = args[index + 1]
    const runtime = flag === '--codex-evidence' ? 'codex' : flag === '--claude-evidence' ? 'claude-code' : undefined
    if (!runtime || bindings[runtime] || !path || path.startsWith('--')) throw new Error('原生接管映射参数无效')
    bindings[runtime] = path
  }
  return bindings
}

async function readAclMapping(path: string): Promise<unknown> {
  const file = await lstat(path)
  if (!file.isFile() || file.size > 1024 * 1024) throw new Error('权限映射须为不超过 1 MiB 的普通 JSON 文件')
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
}

async function readPeerRoster() {
  if (process.stdin.isTTY) throw new Error('请从标准输入传入旧节点通讯录')
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk)
    total += bytes.length
    if (total > 16 * 1024 * 1024) throw new Error('旧通讯录超过 16 MiB')
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks, total).toString('utf8').replace(/^\uFEFF/, '')) as unknown }
  catch { throw new Error('旧通讯录 JSON 无效') }
}

async function main(args: string[]) {
  const [command, first, second, third] = args
  if (!args.length || command === '--help') { console.log(help); return }
  if (command === 'backup' && (first === 'demo' || first === 'native') && second && third) {
    if (args.length === 4) return backupWorkspace(first, second, third)
    if (args.length === 8 && args[4] === '--runtime-hold-url' && args[5] && args[6] === '--runtime-hold-id' && args[7]) {
      return backupWorkspace(first, second, third, { url: args[5], id: args[7], token: process.env.LINGNET_RUNTIME_HOLD_TOKEN })
    }
  }
  if (command === 'verify' && args.length === 2) return verifyWorkspace(first!)
  if (command === 'restore' && args.length === 3) return restoreWorkspace(first!, second!)
  const rollbackAcl = args.length === 8 && args[6] === '--acl' && args[7] ? args[7] : undefined
  const nativeRollback = args[5] === '--source-stopped' && (args.length === 6 || rollbackAcl)
  if (command === 'stage-legacy-native-rollback' && nativeRollback) {
    const ai = harnesses.find(value => value === second)
    if (!ai || !third) throw new Error('缺少受支持的运行器或会话编号')
    return stageLegacyNativeRollback(first!, { ai, id: third }, args[4]!, true, undefined, rollbackAcl)
  }
  if (command === 'stage-legacy-web-native-rollback' && nativeRollback) {
    return stageLegacyWebNativeRollback(first!, second!, third!, args[4]!, true, undefined, rollbackAcl)
  }
  if (command === 'verify-legacy-history' && args.length === 2) return verifyLegacyHistory(first!)
  if (command === 'audit-legacy-private-scope' &&
      (args.length === 3 || (args.length === 6 && third === '--compare' && !args.slice(4).some(path => path.startsWith('--'))))) {
    const report = await auditLegacyPrivateScope(legacyPrivateCensus(first!, second!),
      third ? { batch: args[4]!, mapping: await readAclMapping(args[5]!) } : undefined)
    if (report.complete === false) process.exitCode = 1
    return report
  }
  if (command === 'verify-legacy-hosted-takeover') {
    if (args.length === 2) return verifyLegacyHostedTakeover(first!)
    if (args.length === 3 && second === '--workspace-scope') {
      const report = await verifyLegacyHostedTakeover(first!)
      return { ...report, workspace: backupWorkspaceScope(join(first!, databaseName('native'))) }
    }
    const [batch, stoppedFlag, python, data, mirrorFlag, mirror, privateFlag, privateMap] = args.slice(4)
    const withDelivery = stoppedFlag === '--stopped-delivery' && python && data && ![python, data].some(path => path.startsWith('--'))
    const withMirror = mirrorFlag === '--stopped-source' && mirror && !mirror.startsWith('--')
    const withPrivate = privateFlag === '--private-mapping' && privateMap && !privateMap.startsWith('--')
    if (second === '--complete-baseline' && third && batch && ![third, batch].some(path => path.startsWith('--')) &&
      (args.length === 5 || (withDelivery && (args.length === 8 ||
        (withMirror && (args.length === 10 || (args.length === 12 && withPrivate))))))) {
      return verifyLegacyHostedTakeover(first!, { acl: third, batch,
        stoppedDelivery: python && data ? legacyDeliverySource(python, data) : undefined,
        stoppedTerminals: mirror && python && data ? legacyTerminalSource(python, data) : undefined,
        stoppedSource: mirror ? { origin: mirror, token: process.env.LINGNET_LEGACY_TOKEN ?? '' } : undefined,
        stoppedPrivateCensus: mirror && python && data ? legacyPrivateCensus(python, data) : undefined,
        stoppedPrivate: privateMap && python && data ? { mapping: await readAclMapping(privateMap), env: process.env,
          cardsSource: legacyPersonalSource(python, data) } : undefined })
    }
  }
  if (command === 'stage-legacy-hosted-takeover' && third === '--source-stopped') {
    let checkpoints: string | undefined, backup: string | undefined, peerHistoryOrigin: string | undefined
    let goalSource: Parameters<typeof stageLegacyHostedTakeover>[6]
    for (let i = 4; i < args.length; i += 2) {
      const [flag, path] = args.slice(i, i + 2)
      if (!path || path.startsWith('--')) throw new Error(help)
      if (flag === '--native-checkpoints' && !checkpoints) checkpoints = path
      else if (flag === '--same-host-native-backup' && !backup) backup = path
      else if (flag === '--peer-history-origin' && !peerHistoryOrigin) peerHistoryOrigin = path
      else if (flag === '--goal-source' && !goalSource) {
        const [python, data] = args.slice(i + 2, i + 4)
        const { LINGNET_LEGACY_URL: origin, LINGNET_LEGACY_TOKEN: token } = process.env
        if (!python || !data || [python, data].some(value => value.startsWith('--')) || !origin || !token) throw new Error(help)
        goalSource = { batch: path, legacyDir: data, origin, token, stoppedDelivery: legacyDeliverySource(python, data),
          terminals: legacyTerminalSource(python, data), transfer: legacyGoalTransfer(python, data) }
        i += 2
      }
      else throw new Error(help)
    }
    if (peerHistoryOrigin) {
      const token = process.env.LINGNET_LEGACY_TOKEN
      const url = new URL(peerHistoryOrigin)
      if (!goalSource || !backup || !token || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
          !url.port || url.origin !== peerHistoryOrigin) throw new Error('节点聊天迁移要求本机停派来源和二代备份')
      goalSource.peerHistory = { origin: peerHistoryOrigin, token }
    }
    const targets = checkpoints ? await readHostedCheckpointSelection(checkpoints) : undefined
    return stageLegacyHostedTakeover(first!, second!, true, targets, process.env, backup, goalSource)
  }
  if (command === 'verify-legacy-peer-history' && args.length === 2) return verifyLegacyPeerHistory(first!)
  if ((command === 'verify-legacy-peer-tasks' && args.length === 2) ||
    (command === 'inspect-legacy-peer-tasks' && [2, 3].includes(args.length))) {
    const archive = await openLegacyPeerTasks(first!)
    try {
      if (command === 'verify-legacy-peer-tasks') return archive.evidence
      return second === undefined ? archive.list() : archive.session(second)
    } finally { archive.close() }
  }
  if (command === 'stage-legacy-combinations' && args.length === 3) {
    return stageLegacyCombinations(process.env.LINGNET_LEGACY_URL ?? '', process.env.LINGNET_LEGACY_TOKEN ?? '', first!, second!)
  }
  if (command === 'audit-legacy-combinations' && args.length === 1) {
    return auditLegacyCombinations(process.env.LINGNET_LEGACY_URL ?? '', process.env.LINGNET_LEGACY_TOKEN ?? '')
  }
  if (command === 'verify-legacy-combinations' && (args.length === 2 || (args.length === 3 && second === '--runtime'))) {
    const stage = readCombinationStage(first!)
    if (second === '--runtime') {
      const file = resolve(first!)
      const root = dirname(file)
      const runner = new NativeRunner(root, { ...process.env, LINGNET_COMBINATION_FILE: file,
        LINGNET_WORKDIR: process.env.LINGNET_WORKDIR || root })
      if (runner.managedCombinations) await runner.refreshManagedCombinations(AbortSignal.timeout(10_000))
      for (const ai of harnesses) {
        const expected = stage.policies[ai]
        if (expected && !isDeepStrictEqual(runner.combinationSettings(ai).policy, expected)) {
          throw new Error('原生运行器加载后的供应顺序与候选不一致：' + ai)
        }
      }
    }
    return combinationStageReport(stage)
  }
  if (command === 'verify-legacy-trash' && args.length === 1) {
    const legacy = process.env.LINGNET_PEER_LEGACY_TRASH_DIR
    const roots = process.env.LINGNET_PEER_TRASH_PATHS
    if (!legacy || !roots) throw new Error('请配置旧回收站和允许恢复的目录')
    const root = process.env.LINGNET_DATA_DIR || join(homedir(), '.lingnet')
    const result = new PeerTrash(JSON.parse(roots), [root, process.cwd()], legacy).auditLegacy()
    if (result.unresolved.length) process.exitCode = 1
    return result
  }
  if (command === 'stage-legacy-peer-history' && args.length === 3) {
    return stageLegacyPeerHistory(process.env.LINGNET_LEGACY_URL ?? '', process.env.LINGNET_LEGACY_TOKEN ?? '', first!, second!)
  }
  if (command === 'stage-legacy-peer-tasks' && args.length === 3) {
    return stageLegacyPeerTasks(process.env.LINGNET_LEGACY_URL ?? '', process.env.LINGNET_LEGACY_TOKEN ?? '', first!, second!)
  }
  if (command === 'stage-legacy-peer-task-stream' && args.length === 3) {
    if (process.stdin.isTTY) throw new Error('请从标准输入传入旧版节点任务快照')
    return stageLegacyPeerTaskStream(Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>, first!, second!)
  }
  if (command === 'stage-legacy-peer-takeover' && args[4] === '--source-stopped') {
    return stageLegacyPeerTakeover(first!, second === '--all' ? undefined : second!, third!, true, nativeBindings(args.slice(5)))
  }
  if (command === 'verify-legacy-peer-takeover' && args.length === 2) return verifyLegacyPeerTakeover(first!)
  if (command === 'audit-legacy-peer-takeover' && first && second) return auditLegacyPeerTakeover(first, second, nativeBindings(args.slice(3)))
  if (command === 'audit-legacy-peer-native-threads' && args.length === 2) return auditLegacyPeerNativeThreads(first!)
  if (command === 'stage-legacy-peer-native-threads' && args.length === 4 && third === '--source-stopped') {
    return stageLegacyPeerNativeThreads(first!, second!)
  }
  if (command === 'export-legacy-peer-rollback' && args.length === 5 && args[4] === '--source-stopped') {
    return exportLegacyPeerRollback(first!, second!, third!, true)
  }
  if (command === 'export-legacy-web-rollback' && args[6] === '--source-stopped' &&
      (args.length === 7 || (args.length === 9 && args[7] === '--supplier-mapping'))) {
    return exportLegacyWebRollback(first!, second!, third!, args[4]!, args[5]!, true, args[8])
  }
  if (command === 'verify-legacy-acl' && args.length === 2) return verifyLegacyAcl(first!)
  if (command === 'stage-legacy-write-rehearsal' && args.length === 3) return stageLegacyWriteRehearsal(first!, second!)
  if (command === 'stage-legacy-peers' && args.length === 4) {
    const file = await lstat(first!)
    if (!file.isFile() || file.size > 16 * 1024 * 1024) throw new Error('旧通讯录须为不超过 16 MiB 的普通 JSON 文件')
    let roster: unknown
    try { roster = JSON.parse((await readFile(first!, 'utf8')).replace(/^\uFEFF/, '')) }
    catch { throw new Error('旧通讯录 JSON 无效') }
    return stagePeerDirectory(roster, second!, third!)
  }
  if (command === 'backfill-legacy-peer-runtimes' && args.length === 3) {
    return backfillLegacyPeerRuntimes(await readPeerRoster(), first!, second!)
  }
  if (command === 'rehearse-legacy-native' && args.length === 4) return rehearseLegacyNative(first!, { ai: second as Harness, id: third! })
  const auditOnly = command === 'audit-legacy-acl-accounts' && args.length === 3
  if (auditOnly || (command === 'stage-legacy-acl' && args.length >= 4)) {
    let auditStage = false
    let cardsPython: string | undefined, cardsData: string | undefined
    for (let index = 4; index < args.length; index++) {
      const flag = args[index]
      if (flag === '--verify-target-accounts' && !auditStage) auditStage = true
      else if (flag === '--cards-python' && !cardsPython && args[index + 1] && !args[index + 1]!.startsWith('--')) cardsPython = args[++index]
      else if (flag === '--cards-data' && !cardsData && args[index + 1] && !args[index + 1]!.startsWith('--')) cardsData = args[++index]
      else throw new Error(help)
    }
    if (!!cardsPython !== !!cardsData) throw new Error('私人卡片快照需要同时指定 --cards-python 和 --cards-data')
    const mapping = await readAclMapping(second!)
    if (auditOnly) {
      const result = await auditLegacyAclAccounts(first!, mapping, process.env.LINGNET_TARGET_ADMIN_TOKEN ?? '')
      if (!result.verified) process.exitCode = 1
      return result
    }
    return stageLegacyAcl(first!, third!, mapping, process.env, auditStage,
      cardsPython && cardsData ? legacyPersonalSource(cardsPython, cardsData) : undefined)
  }
  if (command === 'stage-legacy-folders' && args.length === 2) {
    return stageLegacyFolders(process.env.LINGNET_LEGACY_URL ?? '', process.env.LINGNET_LEGACY_TOKEN ?? '', first!)
  }
  if (command === 'audit-legacy-folder-repair' && (args.length === 2 || args.length === 3)) {
    return stageLegacyFolderRepair(first!, process.env.LINGNET_LEGACY_URL ?? '', process.env.LINGNET_LEGACY_TOKEN ?? '', second)
  }
  if (command === 'audit-legacy-migration' && (args.length === 3 || (args.length === 5 && args[3] === '--shared-active-audit'))) {
    const token = process.env.LINGNET_LEGACY_TOKEN
    if (!token?.trim()) throw new Error('需要授权的旧版管理令牌 LINGNET_LEGACY_TOKEN')
    const shared = args[4] ? await readSharedMigrationActivity(args[4]) : undefined
    return auditLegacyMigration(new LegacyReader(process.env.LINGNET_LEGACY_URL ?? '', token),
      legacyDeliverySource(first!, second!), shared)
  }
  const automaticDirectory = command === 'stage-legacy-directory'
  if ((automaticDirectory && args.length >= 2) || (command === 'stage-legacy-batch' && args.length >= 3)) {
    const destination = automaticDirectory ? first : second
    if (!destination || destination.startsWith('--')) throw new Error(help)
    let includeOutbox = automaticDirectory
    let includeAllFolders = automaticDirectory
    let completeDirectory = automaticDirectory
    let stoppedSource = false
    let mapping: string | undefined, combinations: string | undefined, combinationSource: string | undefined
    let deliveryPython: string | undefined, deliveryData: string | undefined
    for (let index = automaticDirectory ? 2 : 3; index < args.length; index++) {
      const flag = args[index]
      if (flag === '--include-outbox' && !includeOutbox) includeOutbox = true
      else if (flag === '--all-folders' && !includeAllFolders) includeAllFolders = true
      else if (flag === '--complete-directory' && !completeDirectory) completeDirectory = true
      else if (flag === '--stopped-source' && !stoppedSource) stoppedSource = true
      else if (flag === '--supplier-mapping' && !mapping && args[index + 1] && !args[index + 1]!.startsWith('--')) mapping = args[++index]
      else if (flag === '--combinations' && !combinations && args[index + 1] && !args[index + 1]!.startsWith('--')) combinations = args[++index]
      else if (flag === '--combination-source' && !combinationSource && args[index + 1] && !args[index + 1]!.startsWith('--')) combinationSource = args[++index]
      else if (flag === '--delivery-python' && !deliveryPython && args[index + 1] && !args[index + 1]!.startsWith('--')) deliveryPython = args[++index]
      else if (flag === '--delivery-data' && !deliveryData && args[index + 1] && !args[index + 1]!.startsWith('--')) deliveryData = args[++index]
      else throw new Error(help)
    }
    if (!!mapping !== !!combinations) throw new Error('会话供应迁移需要供应映射和组合路由候选')
    if (combinationSource && (!mapping || !stoppedSource)) throw new Error('单独的供应来源要求候选映射和停写镜像')
    if (automaticDirectory && !(deliveryPython && deliveryData)) {
      throw new Error('全量目录封存需要同时指定 --delivery-python 与 --delivery-data')
    }
    if ((deliveryPython || deliveryData) && !(deliveryPython && deliveryData && includeOutbox)) {
      throw new Error('旧版投递快照需要同时指定 --include-outbox、--delivery-python 与 --delivery-data')
    }
    let selection: readonly SessionRef[] | undefined
    if (!automaticDirectory) {
      const file = await lstat(first!)
      if (!file.isFile() || file.size > legacyDeliverySelectionLimit) throw new Error('批量选择须为不超过 1 MiB 的 JSON 文件')
      selection = JSON.parse((await readFile(first!, 'utf8')).replace(/^\uFEFF/, ''))
    }
    return stageLegacyBatch(process.env.LINGNET_LEGACY_URL ?? '', process.env.LINGNET_LEGACY_TOKEN ?? '', selection, destination,
      { includeOutbox, includeAllFolders, completeDirectory, stoppedSource,
        suppliers: mapping && combinations ? { mapping, combinations, sourceOrigin: combinationSource } : undefined,
        deliverySource: deliveryPython && deliveryData ? legacyDeliverySource(deliveryPython, deliveryData) : undefined })
  }
  if (command === 'stage-legacy-history' && args.length === 4) {
    return stageLegacyHistory(process.env.LINGNET_LEGACY_URL ?? '', process.env.LINGNET_LEGACY_TOKEN ?? '',
      { ai: first as Harness, id: second! }, third!)
  }
  throw new Error(help)
}

try {
  const result = await main(process.argv.slice(2))
  if (result) console.log(JSON.stringify(result))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  if (error instanceof ServiceError && error.cause instanceof Error) console.error(error.cause.message)
  process.exitCode = 1
}
