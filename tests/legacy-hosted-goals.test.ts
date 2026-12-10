import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtempDisposable, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { promisify } from 'node:util'
import { zstdCompressSync } from 'node:zlib'
import { catalogObject, withCatalogProcess } from '../server/catalog-process.ts'
import { codexGoalControl, storedCodexGoal } from '../server/codex-goal.ts'
import { historicalGoalSupplier, legacyGoalTransfer, proveHostedGoals } from '../server/legacy-hosted-goals.ts'
import { proveHostedThreads, restoreHostedCodexThread, verifyHostedThread } from '../server/legacy-hosted-threads.ts'
import { attemptPrompt, initialAttempt } from '../server/native-recovery.ts'
import { sealCombinationStage } from '../server/runtime-combination.ts'
import { NativeRunner } from '../server/harness.ts'
import { rollbackImageFile, rollbackTextFile, rollbackWireFiles, stoppedNativeTurnBackup } from './native-candidate-fixture.ts'
import { sendCodexFixtureReply } from './host-peer-tasks.ts'

const execute = promisify(execFile)
const codex = process.env.LINGNET_TEST_LEGACY_CODEX ?? process.env.LINGNET_SMOKE_CODEX
const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacy = process.env.LINGNET_TEST_LEGACY_ROOT

test('the old custom provider alias requires a unique managed route for the recorded model', () => {
  const settings = { LINGNET_CODEX_SUPPLIER_CUSTOM_LEGACY_RESOURCE: 'old-custom',
    LINGNET_CODEX_SUPPLIER_OTHER_LEGACY_RESOURCE: 'old-other' }
  assert.equal(historicalGoalSupplier('old-model', { 'old-model': ['default', 'custom'], current: ['other'] }, settings), 'custom')
  assert.equal(historicalGoalSupplier('old-model', { 'old-model': ['custom', 'other'] }, settings), undefined)
  assert.equal(historicalGoalSupplier('old-model', { 'old-model': ['custom', 'unverified'] }, settings), undefined)
  assert.equal(historicalGoalSupplier('old-model', { current: ['custom'] }, settings), undefined)
  assert.equal(historicalGoalSupplier('old-model', { 'old-model': ['default'] }, settings), undefined)
})

test('a real old mirror and Codex preserve Goal state and resume an original archived thread',
  { skip: !codex || !python || !legacy, timeout: 90_000 }, async t => {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-goal-migration-'))
    const home = join(scratch.path, '.codex')
    await mkdir(home)
    const providerInputs: string[] = []
    const provider = createServer(async (req, res) => {
      if (req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer isolated-goal-migration') {
        return res.writeHead(401).end()
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      providerInputs.push(Buffer.concat(chunks).toString('utf8'))
      sendCodexFixtureReply(res, '隔离原生记录已保存')
    }).listen(0, '127.0.0.1')
    t.after(async () => {
      const closed = new Promise<void>(done => provider.close(() => done()))
      provider.closeAllConnections()
      await closed
    })
    const env = { ...process.env, CODEX_HOME: home, LINGNET_GOAL_MIGRATION_KEY: 'isolated-goal-migration' }
    async function resumeCli(id: string, prompt: string, runtimeEnv = env) {
      const run = execute(codex!, ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-m', 'gpt-5.5', 'resume',
        id, prompt], { cwd: scratch.path, env: runtimeEnv, windowsHide: true, timeout: 30_000 })
      run.child.stdin?.end()
      return (await run).stdout
    }
    async function start(prompt: string, provider?: string) {
      const run = execute(codex!, ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only',
        ...(provider ? ['-c', 'model_provider=' + JSON.stringify(provider)] : []),
        '-m', 'gpt-5.5', prompt], { cwd: scratch.path, env, windowsHide: true, timeout: 30_000 })
      run.child.stdin?.end()
      const { stdout } = await run
      const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
      const id = events.find(row => row.type === 'thread.started')?.thread_id
      assert.equal(typeof id, 'string')
      assert.match(stdout, /隔离原生记录已保存/)
      return id as string
    }
    let threadId: string
    let quietId: string
    let compressedId: string
    let revertedId: string
    let historicalId: string
    const keptPrompt = '撤回前保留的原生历史'
    const removedPrompt = '必须被撤回的轮次'
    const nextKept = '两次撤回之间保留的轮次'
    const nextRemoved = '第二次撤回删除的轮次'
    {
      await once(provider, 'listening')
      const address = provider.address()
      assert.ok(address && typeof address !== 'string')
      await writeFile(join(home, 'config.toml'), [
        'model_provider = "fixture"', 'check_for_update_on_startup = false',
        '[features]', 'goals = true', 'plugins = false', 'plugin_discovery_prefetch = false',
        '[model_providers.fixture]', 'name = "LingNet goal migration test"',
        'base_url = "http://127.0.0.1:' + address.port + '/v1"',
        'env_key = "LINGNET_GOAL_MIGRATION_KEY"', 'wire_api = "responses"',
        '[model_providers.lingnet_combo]', 'name = "Legacy combination"',
        'base_url = "http://127.0.0.1:' + address.port + '/v1"',
        'env_key = "LINGNET_GOAL_MIGRATION_KEY"', 'wire_api = "responses"',
      ].join('\n') + '\n')
      threadId = await start('保存目标迁移验收记录')
      quietId = await start('这条归档历史的原始提示')
      compressedId = await start('压缩档案里的唯一历史提示')
      revertedId = await start(keptPrompt)
      historicalId = await start('旧组合供应的已完成目标', 'lingnet_combo')
      assert.match(await resumeCli(revertedId, removedPrompt), /隔离原生记录已保存/)
    }
    const objective = '核对一代目标的进度与状态'
    async function native<T>(action: (request: (method: string, params: Record<string, unknown>) =>
      Promise<Record<string, unknown>>) => Promise<T>, runtimeEnv = env) {
      return withCatalogProcess(codex!, scratch.path, runtimeEnv, ['app-server', '--listen', 'stdio://'],
        AbortSignal.timeout(12_000), async (send, read) => {
          let number = 0
          async function request(method: string, params: Record<string, unknown>) {
            const id = ++number
            send({ id, method, params })
            for (;;) {
              const message = await read()
              if (message.id !== id || message.method) continue
              assert.equal(message.error, undefined)
              return catalogObject(message.result)
            }
          }
          await request('initialize', { clientInfo: { name: 'goal-migration', version: '1' }, capabilities: { experimentalApi: true } })
          send({ method: 'initialized' })
          return action(request)
        })
    }
    const revert = (index: number, removed: string) => native(async request => {
      const { thread } = await request('thread/resume', { threadId: revertedId, cwd: scratch.path,
        sandbox: 'read-only', approvalPolicy: 'never' })
      const turns = catalogObject(thread).turns as Record<string, unknown>[]
      assert.equal(turns.length, index + 1)
      assert.match(JSON.stringify(turns[index]), new RegExp(removed))
      await request('thread/revert', { threadId: revertedId, beforeTurnId: turns[index]!.id })
      const reverted = await request('thread/read', { threadId: revertedId, includeTurns: true })
      assert.match(JSON.stringify(reverted), new RegExp(keptPrompt))
      assert.doesNotMatch(JSON.stringify(reverted), new RegExp(removed))
    })
    await revert(1, removedPrompt)
    await resumeCli(revertedId, nextKept)
    await resumeCli(revertedId, nextRemoved)
    await revert(2, nextRemoved)
    const goal = await native(async request => {
      await request('thread/archive', { threadId: quietId })
      await request('thread/archive', { threadId: compressedId })
      await request('thread/archive', { threadId: revertedId })
      await request('thread/goal/set', { threadId, objective, status: 'paused', tokenBudget: 900, origin: 'user' })
      await request('thread/goal/set', { threadId: historicalId, objective: '已完成的旧组合目标', status: 'complete', origin: 'user' })
      return codexGoalControl(request, threadId)()
    })
    assert.ok(goal)
    assert.equal(goal.objective, objective)
    assert.equal(goal.status, 'paused')
    assert.equal(goal.tokenBudget, 900)

    const archiveDir = join(home, 'archived_sessions')
    const revertedFiles = (await readdir(archiveDir)).filter(name => name.includes(revertedId) && name.endsWith('.jsonl')).sort()
    assert.equal(revertedFiles.length, 3)
    const baseBytes = await readFile(join(archiveDir, revertedFiles[0]!))
    const intermediateBytes = await readFile(join(archiveDir, revertedFiles[1]!))
    const segmentPath = join(archiveDir, revertedFiles[2]!)
    const segmentBytes = await readFile(segmentPath)
    await writeFile(segmentPath + '.zst', zstdCompressSync(segmentBytes))
    await unlink(segmentPath)
    const compressedName = (await readdir(archiveDir)).find(name => name.endsWith(`${compressedId}.jsonl`))
    assert.ok(compressedName)
    const originalFile = join(archiveDir, compressedName)
    const originalBytes = await readFile(originalFile)
    await writeFile(originalFile + '.zst', zstdCompressSync(originalBytes))
    await unlink(originalFile)
    const newHome = join(scratch.path, 'new-codex-profile')
    await mkdir(newHome)
    await writeFile(join(newHome, 'config.toml'), await readFile(join(home, 'config.toml')))

    const source = join(scratch.path, 'legacy')
    const mirror = join(scratch.path, 'mirror')
    await mkdir(source)
    const pythonOptions = { cwd: legacy!, env: { ...env, PYTHONUTF8: '1', HOME: scratch.path, USERPROFILE: scratch.path,
      CLAUDE_CONFIG_DIR: join(scratch.path, '.claude'), DSH_HOME: join(scratch.path, '.dsh') }, windowsHide: true, timeout: 20_000 }
    await execute(python!, ['-c', [
      'from pathlib import Path',
      'import sys',
      'from lingnet import Lingnet, ServiceHost',
      'node = Lingnet(ServiceHost(Path(sys.argv[1]))).node',
      'node.config()',
      'node.store.add_web_session("codex", sys.argv[2])',
      'node.store.add_web_session("codex", sys.argv[3])',
      'node.store.add_web_session("codex", sys.argv[4])',
      'node.store.add_web_session("codex", sys.argv[5])',
      'node.store.add_web_session("codex", sys.argv[6])',
      'node.store.set_goal_cadence(sys.argv[2], 45.5)',
      'node.session_triggers.configure("goal-proof-clock", ai="codex", session_id=sys.argv[2],',
      '    label="隔离维护", message="核对隔离任务", enabled=False,',
      '    schedule={"kind": "interval", "seconds": 60, "anchor": 1795000000})',
    ].join('\n'), source, threadId, quietId, compressedId, revertedId, historicalId], pythonOptions)
    const copied = await execute(python!, ['-m', 'lingnet', '--data-dir', source, 'stage-migration-mirror', mirror,
      '--source-stopped', '--runner-home', scratch.path], pythonOptions)
    const { node_id: node, copy_id: copyId, codex_goals: goalSeal } = JSON.parse(copied.stdout)
    assert.equal(typeof goalSeal?.sha256, 'string')
    const { admin_token: token } = JSON.parse(await readFile(join(mirror, 'node.json'), 'utf8'))
    const mirroredHome = join(mirror, 'runner-home')
    const processEnv = { ...pythonOptions.env, HOME: mirroredHome, USERPROFILE: mirroredHome,
      CODEX_HOME: join(mirroredHome, '.codex'), CLAUDE_CONFIG_DIR: join(mirroredHome, '.claude'), DSH_HOME: join(mirroredHome, '.dsh') }
    const child = spawn(python!, ['-m', 'lingnet', '--data-dir', mirror, 'serve-migration-mirror', '--port', '0'],
      { cwd: legacy!, env: processEnv, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    const exited = once(child, 'close')
    const lines = createInterface({ input: child.stderr })
    const startDeadline = setTimeout(() => child.kill(), 15_000).unref()
    try {
      let origin: string | undefined
      for await (const line of lines) {
        origin = /(http:\/\/127\.0\.0\.1:\d+)/.exec(line)?.[1]
        if (origin) break
      }
      clearTimeout(startDeadline)
      assert.ok(origin, '旧版只读镜像未启动')
      const oldHistory = await fetch(origin + '/api/lingnet/admin/chat/codex/sessions/' + revertedId + '/messages?limit=100',
        { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10_000) })
      assert.equal(oldHistory.status, 200)
      const assertRevertedHistory = (history: string) => {
        assert.match(history, new RegExp(keptPrompt))
        assert.match(history, new RegExp(nextKept))
        assert.doesNotMatch(history, new RegExp(removedPrompt + '|' + nextRemoved))
      }
      const oldDisplay = await oldHistory.json()
      assertRevertedHistory(JSON.stringify(oldDisplay))
      const target = { ai: 'codex', id: threadId } as const
      const settings = { LINGNET_CODEX_HOME: home, LINGNET_CODEX_EXECUTABLE: codex }
      const destination = join(scratch.path, 'native-candidate')
      const proof = await proveHostedGoals(mirror, destination, origin, token, node, copyId, [target], () => null, settings)
      assert.equal(proof.node, node)
      assert.equal(proof.copyId, copyId)
      assert.deepEqual(proof.bindings, [{ target, supplier: null, home, goal, cadenceMs: 45_500 }])
      const goalTransfer = legacyGoalTransfer(python!, mirror)
      const goalHome = join(scratch.path, 'cold-goal-profile')
      await mkdir(goalHome)
      const cold = () => proveHostedGoals(mirror, destination, origin, token, node, copyId, [target], () => 'restored',
        { ...settings, LINGNET_CODEX_SUPPLIER_RESTORED_HOME: goalHome }, goalTransfer)
      const requestsBeforeStaging = providerInputs.length
      const seeded = await cold()
      assert.partialDeepStrictEqual(seeded.bindings[0], { target, supplier: 'restored', home: goalHome, goal, cadenceMs: 45_500 })
      assert.equal(seeded.bindings[0]?.thread?.target.id, target.id)
      await verifyHostedThread(seeded.bindings[0]!.thread!)
      assert.deepEqual(await cold(), seeded)
      assert.equal(providerInputs.length, requestsBeforeStaging)
      const combinationFile = join(scratch.path, 'historical-combination.json')
      await writeFile(combinationFile, JSON.stringify(sealCombinationStage({
        sourceDigest: 'a'.repeat(64), emptyHarnesses: [], unsupportedHarnesses: [], blockedModels: [],
        policies: { codex: { model: 'current-model', routes: { 'current-model': ['default'], 'gpt-5.5': ['default', 'restored'] } } },
      })))
      const historical = { ai: 'codex', id: historicalId } as const
      const migratedGoals = await proveHostedGoals(mirror, destination, origin, token, node, copyId, [target, historical],
        ref => ref.id === target.id ? 'restored' : undefined, {
          ...settings, LINGNET_COMBINATION_FILE: combinationFile, LINGNET_CODEX_SUPPLIER_RESTORED_HOME: goalHome,
          LINGNET_CODEX_SUPPLIER_RESTORED_LEGACY_RESOURCE: 'old-custom',
        }, goalTransfer)
      const historicalGoal = migratedGoals.bindings.find(row => row.target.id === historicalId)
      assert.partialDeepStrictEqual(historicalGoal, { target: historical, supplier: 'restored', historicalModel: 'gpt-5.5',
        goal: { threadId: historicalId, status: 'complete', objective: '已完成的旧组合目标' } })
      assert.equal(providerInputs.length, requestsBeforeStaging)
      assert.equal((await storedCodexGoal(codex!, goalHome, { ...env, CODEX_HOME: goalHome }, threadId, 'resume',
        AbortSignal.timeout(12_000)))?.status, 'active')
      await assert.rejects(goalTransfer(node, copyId, [target.id], goalHome), /目标接管(?:命令执行失败|未返回结果|线程不唯一)/)
      assert.deepEqual(await storedCodexGoal(codex!, home, env, threadId, undefined, AbortSignal.timeout(12_000)), goal)
      assert.equal(proof.triggers.length, 1)
      assert.partialDeepStrictEqual(proof.triggers[0], { name: 'goal-proof-clock', ai: 'codex', session_id: threadId,
        enabled: false, schedule: { kind: 'interval', seconds: 60, anchor: 1795000000 } })
      assert.partialDeepStrictEqual(proof.triggers[0]?.rollback_record, { name: 'goal-proof-clock', session_id: threadId,
        enabled: false })
      const quiet = { target: { ai: 'codex', id: quietId } as const, supplier: null }
      const wrongSupplier = { target, supplier: 'missing' }
      const threads = await proveHostedThreads(mirror, destination, node, copyId, [quiet, wrongSupplier], settings)
      assert.equal(threads.unverified, 1)
      assert.equal(threads.bindings.length, 1)
      const binding = threads.bindings[0]!
      assert.deepEqual(binding.target, quiet.target)
      assert.match(binding.rollout, /^archived_sessions\//)
      await verifyHostedThread(binding)
      const archivedRollout = join(home, binding.rollout)
      const archivedBytes = await readFile(archivedRollout)
      await appendFile(archivedRollout, '\n')
      const restore = () => restoreHostedCodexThread(binding, codex!, env, AbortSignal.timeout(12_000))
      await assert.rejects(restore(), /已验封的 Codex 原始记录变化/)
      assert.equal((await proveHostedThreads(mirror, destination, node, copyId, [quiet], settings)).unverified, 1)
      await writeFile(archivedRollout, archivedBytes)
      await restore()
      await restore()
      const resumed = await native(request => request('thread/resume', { threadId: quietId, cwd: scratch.path,
        sandbox: 'read-only', approvalPolicy: 'never' }))
      assert.equal(catalogObject(resumed.thread).id, quietId)
      assert.match(JSON.stringify(resumed.thread), /这条归档历史的原始提示/)
      const compressed = { target: { ai: 'codex', id: compressedId } as const, supplier: 'restored' }
      const deferred = await proveHostedThreads(mirror, destination, node, copyId, [compressed],
        { ...settings, LINGNET_CODEX_SUPPLIER_RESTORED_HOME: newHome })
      assert.equal(deferred.unverified, 0)
      const pending = deferred.bindings[0]!
      assert.match(pending.source!.rollout, /\.jsonl\.zst$/)
      const restoredPath = join(newHome, pending.rollout)
      await assert.rejects(readFile(restoredPath), { code: 'ENOENT' })
      await verifyHostedThread(pending)
      const newEnv = { ...env, CODEX_HOME: newHome }
      await restoreHostedCodexThread(pending, codex!, newEnv, AbortSignal.timeout(12_000))
      await restoreHostedCodexThread(pending, codex!, newEnv, AbortSignal.timeout(12_000))
      assert.deepEqual(await readFile(restoredPath), originalBytes)
      const restored = await native(request => request('thread/resume', { threadId: compressedId, cwd: scratch.path,
        sandbox: 'read-only', approvalPolicy: 'never' }), newEnv)
      assert.equal(catalogObject(restored.thread).id, compressedId)
      assert.match(JSON.stringify(restored.thread), /压缩档案里的唯一历史提示/)
      const nextPrompt = '沿压缩档案发送续问'
      assert.ok((await resumeCli(compressedId, nextPrompt, newEnv)).includes(compressedId))
      const request = providerInputs.find(body => body.includes(nextPrompt))
      assert.match(request ?? '', /压缩档案里的唯一历史提示/)

      const reverted = { target: { ai: 'codex', id: revertedId } as const, supplier: 'restored' }
      const restoredSettings = { ...settings, LINGNET_CODEX_SUPPLIER_RESTORED_HOME: newHome }
      const proveSegments = () => proveHostedThreads(mirror, destination, node, copyId, [reverted], restoredSettings)
      const stagedSegments = await proveSegments()
      assert.equal(stagedSegments.unverified, 0)
      const segmented = stagedSegments.bindings[0]!
      assert.equal(segmented.predecessors?.length, 2)
      assert.match(segmented.source!.rollout, /\.zst$/)
      const base = segmented.predecessors![0]!
      const sourceBase = join(base.source!.home, base.source!.rollout)
      const targetBase = join(newHome, base.rollout)
      const targetHead = join(newHome, segmented.rollout)
      const restoreSegments = () => restoreHostedCodexThread(segmented, codex!, newEnv, AbortSignal.timeout(12_000))
      await appendFile(sourceBase, '\n')
      await assert.rejects(restoreSegments(), /已验封的 Codex 原始记录变化/)
      await assert.rejects(readFile(targetBase), { code: 'ENOENT' })
      await writeFile(sourceBase, baseBytes)
      await mkdir(dirname(targetBase), { recursive: true })
      await writeFile(targetBase, baseBytes)
      await assert.rejects(readFile(targetHead), { code: 'ENOENT' })
      assert.equal((await proveSegments()).unverified, 0)
      await restoreSegments()
      await restoreSegments()
      assert.deepEqual(await readFile(join(newHome, segmented.predecessors![1]!.rollout)), intermediateBytes)
      assert.deepEqual(await readFile(targetHead), segmentBytes)
      assert.equal((await proveSegments()).bindings[0]?.source, undefined)
      const revertFollowUp = '沿撤回后的原线程继续'
      assert.ok((await resumeCli(revertedId, revertFollowUp, newEnv)).includes(revertedId))
      const revertedRequest = providerInputs.find(body => body.includes(revertFollowUp)) ?? ''
      assertRevertedHistory(revertedRequest)

      const returnedHome = join(scratch.path, 'returned-codex')
      await mkdir(returnedHome)
      const logical = { ai: 'codex', id: 'logical-web-session' } as const
      const backup = await stoppedNativeTurnBackup(scratch.path, logical, revertFollowUp,
        { text: '隔离原生记录已保存', model: 'gpt-5.5', nativeId: revertedId }, 'restored')
      const transfer = (directory: string) => execute(process.execPath, ['server/recovery-cli.ts', 'stage-legacy-native-rollback',
        backup.archive, logical.ai, logical.id, directory, '--source-stopped'], { windowsHide: true, timeout: 15_000,
        env: { ...process.env, LINGNET_CODEX_HOME: home, LINGNET_CODEX_SUPPLIER_RESTORED_HOME: newHome } })
      await assert.rejects(transfer(newHome), /原生隔离目录须与迁移数据分开/)
      const firstTransfer = JSON.parse((await transfer(returnedHome)).stdout)
      assert.partialDeepStrictEqual(firstTransfer, { session: logical, nativeId: revertedId, supplier: 'restored', workspaceSha256: backup.sha256 })
      assert.equal(firstTransfer.records.length, 3)
      assert.deepEqual(JSON.parse((await transfer(returnedHome)).stdout), firstTransfer)
      await writeFile(join(returnedHome, 'config.toml'), await readFile(join(newHome, 'config.toml')))
      const returnFollowUp = '回切后沿用二代轮次'
      assert.ok((await resumeCli(revertedId, returnFollowUp, { ...env, CODEX_HOME: returnedHome })).includes(revertedId))
      const returnedRequest = providerInputs.find(body => body.includes(returnFollowUp)) ?? ''
      assertRevertedHistory(returnedRequest)
      assert.match(returnedRequest, new RegExp(revertFollowUp))
      await assert.rejects(transfer(returnedHome), /与回切目录冲突/)

      const webRollback = join(scratch.path, 'aliased-web-rollback')
      const oldProfile = join(webRollback, 'old-codex')
      await mkdir(oldProfile, { recursive: true })
      await writeFile(join(oldProfile, 'config.toml'), 'model = "gpt-5.5"\n' + await readFile(join(newHome, 'config.toml'), 'utf8'))
      const webSession = { ai: 'codex', id: 'old-web-address' } as const
      const oldData = join(webRollback, 'legacy-data')
      await mkdir(oldData)
      await writeFile(join(oldData, 'node.json'), JSON.stringify({ node_id: node }))
      const oldOptions = { ...pythonOptions, timeout: 45_000, env: { ...pythonOptions.env, CODEX_HOME: oldProfile } }
      await execute(python!, ['-B', '-c',
        'import sys; from pathlib import Path; from lingnet.store import Store; Store(Path(sys.argv[1]) / "lingnet.db").add_web_session("codex", sys.argv[2])',
        oldData, webSession.id], oldOptions)
      const successorPrompt = '换新供应后的用户问题'
      const successorContext = [keptPrompt, nextKept, revertFollowUp].join('\n')
      const files = [rollbackTextFile, rollbackImageFile]
      const runtime = new NativeRunner(scratch.path, {
        LINGNET_WORKDIR: scratch.path,
        LINGNET_CODEX_HOME: home, LINGNET_CODEX_EXECUTABLE: codex, LINGNET_CODEX_MODEL: 'gpt-5.5',
        LINGNET_CODEX_ENV_LINGNET_GOAL_MIGRATION_KEY: 'isolated-goal-migration',
      })
      const successor = await runtime.run({ ai: 'codex', model: 'gpt-5.5', cwd: scratch.path, files,
        prompt: attemptPrompt({ ...initialAttempt(), phase: 'supplier', context: successorContext }, successorPrompt).prompt,
        signal: AbortSignal.timeout(20_000), delta() {},
      })
      assert.ok(successor.nativeId)
      const successorId = successor.nativeId
      const attachedRequest = providerInputs.find(body => body.includes(successorPrompt) && body.includes('回切附件原文')) ?? ''
      assert.ok(attachedRequest.includes(rollbackImageFile.bytes.toString('base64')))
      assert.doesNotMatch(attachedRequest, /could not read the local image/i)
      const aliasBackup = await stoppedNativeTurnBackup(webRollback, webSession, revertFollowUp,
        { text: '隔离原生记录已保存', model: 'gpt-5.5', nativeId: revertedId }, undefined, {
          prompt: successorPrompt, answer: successor, files,
          supplier: 'successor',
        })
      const bundle = join(webRollback, 'rollback.json')
      const prefix = createHash('sha256')
      for (const { kind, mid, text } of oldDisplay.items.toReversed()) {
        prefix.update(JSON.stringify([kind, mid ?? null, text ?? null]) + '\n')
      }
      const resumedPrompt = '由一代发件箱接着提问'
      await writeFile(bundle, JSON.stringify({ format: 'lingnet-web-session-rollback-v1', node,
        sourceWorkspaceSha256: aliasBackup.sha256, sessions: [{
        ...webSession, folder: 'initial-web', name: '原网页会话', base: oldDisplay.total, prefixSha256: prefix.digest('hex'),
        completed: [{ id: 'new-turn', requestId: 'new-turn-request', messages: [
          { id: 'new-user', role: 'user', text: revertFollowUp, createdAt: Date.now() - 100 },
          { id: 'new-reply', role: 'assistant', text: '隔离原生记录已保存', createdAt: Date.now() },
        ] }, { id: 'successor-turn', requestId: 'successor-request', messages: [
          { id: 'successor-user', role: 'user', text: successorPrompt, attachments: rollbackWireFiles(files), createdAt: Date.now() + 100 },
          { id: 'successor-reply', role: 'assistant', text: '隔离原生记录已保存', createdAt: Date.now() + 200 },
        ] }],
        queue: [{ id: 'resume-in-v1', requestId: 'resume-in-v1-request', text: resumedPrompt, createdAt: Date.now() }],
      }] }))
      const profiles = join(webRollback, 'runner-profiles.json')
      const manifest = join(webRollback, 'native-manifest.json')
      await writeFile(profiles, JSON.stringify({ codex: oldProfile }))
      const stageAlias = () => execute(process.execPath, ['server/recovery-cli.ts', 'stage-legacy-web-native-rollback',
        aliasBackup.archive, bundle, profiles, manifest, '--source-stopped'], { windowsHide: true, timeout: 15_000,
        env: { ...process.env, LINGNET_CODEX_HOME: newHome, LINGNET_CODEX_SUPPLIER_SUCCESSOR_HOME: home } })
      const staged = JSON.parse((await stageAlias()).stdout)
      assert.partialDeepStrictEqual(staged, { sessions: 1, threads: 2 })
      const { reports: [chain] } = JSON.parse(await readFile(manifest, 'utf8'))
      assert.partialDeepStrictEqual(chain, { nativeId: successorId, supplier: 'successor',
        predecessors: [{ nativeId: revertedId, supplier: null }] })
      assert.equal(chain.predecessors[0].records.length, 3)
      assert.deepEqual(JSON.parse((await stageAlias()).stdout), staged)
      await execute(python!, ['-m', 'lingnet.web_session_rollback', '--data-dir', oldData, '--target-stopped',
        '--native-manifest', manifest, bundle], oldOptions)
      const resumedLegacy = await execute(python!, [join(import.meta.dirname, 'legacy-web-native-return.py'),
        oldData, webSession.id, successorId, codex!], oldOptions)
      const restoredHistory = JSON.parse(resumedLegacy.stdout)
      assert.partialDeepStrictEqual(restoredHistory, { resumed: successorId, webSession: webSession.id, delivered: true })
      assert.deepEqual(restoredHistory.history.slice(-4), ['new-user', 'new-reply', 'successor-user', 'successor-reply'])
      assert.deepEqual(restoredHistory.files, rollbackWireFiles(files).map(({ name, sha256 }) => ({ name, sha256 })))
      const resumedLegacyRequest = providerInputs.find(body => body.includes(resumedPrompt)) ?? ''
      assert.equal(JSON.parse(resumedLegacyRequest).model, 'gpt-5.5')
      assertRevertedHistory(resumedLegacyRequest)
      assert.match(resumedLegacyRequest, new RegExp(revertFollowUp))
      assert.match(resumedLegacyRequest, new RegExp(successorPrompt))
      assert.match(resumedLegacyRequest, /回切附件原文/)
      assert.ok(resumedLegacyRequest.includes(rollbackImageFile.bytes.toString('base64')))

      const archivedHome = join(scratch.path, 'codex-archive-copy')
      const destinationArchive = join(archivedHome, 'archived_sessions')
      await mkdir(destinationArchive, { recursive: true })
      await writeFile(join(archivedHome, 'config.toml'), await readFile(join(newHome, 'config.toml')))
      await writeFile(join(destinationArchive, revertedFiles[0]!), baseBytes)
      await writeFile(join(destinationArchive, revertedFiles[1]!), intermediateBytes)
      await writeFile(join(destinationArchive, revertedFiles[2]!), segmentBytes)
      const resident = await proveHostedThreads(mirror, destination, node, copyId, [reverted],
        { ...settings, LINGNET_CODEX_SUPPLIER_RESTORED_HOME: archivedHome })
      assert.equal(resident.unverified, 0)
      const residentBinding = resident.bindings[0]!
      assert.equal(residentBinding.source, undefined)
      const archiveEnv = { ...env, CODEX_HOME: archivedHome }
      await restoreHostedCodexThread(residentBinding, codex!, archiveEnv, AbortSignal.timeout(12_000))
      const archivedFollowUp = '从原生分段归档续问'
      assert.ok((await resumeCli(revertedId, archivedFollowUp, archiveEnv)).includes(revertedId))
      const archivedRequest = providerInputs.find(body => body.includes(archivedFollowUp)) ?? ''
      assertRevertedHistory(archivedRequest)

      const active = await storedCodexGoal(codex!, home, env, threadId, 'resume', AbortSignal.timeout(12_000))
      assert.equal(active?.status, 'active')
      await assert.rejects(proveHostedGoals(mirror, destination, origin, token, node, copyId, [target], () => null, settings),
        /目标快照与一代状态不一致/)
    } finally {
      clearTimeout(startDeadline)
      lines.close()
      child.kill()
      await exited
    }
  })
