import { createHash } from 'node:crypto'
import { appendFile, lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { SessionRef } from '../src/domain.ts'
import { effortLevels } from '../src/runtime-efforts.ts'
import { NativeRunner } from './harness.ts'
import { nativeRehearsalInput } from './legacy-acl.ts'
import { runtimeLabels } from './runtime-combination.ts'
import { legacyCliPermission } from './legacy-native-permissions.ts'

export async function rehearseLegacyNative(source: string, target: SessionRef, settings = process.env) {
  if (!Object.hasOwn(runtimeLabels, target.ai)) throw new Error('此运行器没有原生演练适配器')
  const { checkpoint, plan, files, cwd, issuer, evidence } = await nativeRehearsalInput(source, target)
  const label = runtimeLabels[target.ai]
  const configuredHome = settings[`LINGNET_${label}_HOME`]
  if (!configuredHome || !isAbsolute(configuredHome)) throw new Error('需要已准备的隔离运行器目录')
  const home = await realpath(configuredHome)
  const candidate = await realpath(resolve(source))
  const overlaps = [relative(candidate, home), relative(home, candidate)]
    .some(path => !path || (!isAbsolute(path) && !/^\.\.(?:[\\/]|$)/.test(path)))
  if (overlaps) {
    throw new Error('隔离运行器目录必须与权限候选分开')
  }
  const isolated = { ...settings }
  // A sealed checkpoint is rehearsed against its isolated, explicit runner.
  delete isolated.LINGNET_COMBINATION_FILE
  for (const other of Object.values(runtimeLabels)) {
    if (other === label) continue
    delete isolated[`LINGNET_${other}_HOME`]
    delete isolated[`LINGNET_${other}_EXECUTABLE`]
  }
  const savedPermission = checkpoint.options.permission_mode
  const codexSandbox = target.ai === 'codex' && (savedPermission === 'read-only' || savedPermission === 'workspace-write')
    ? savedPermission : undefined
  const explicitPermission = savedPermission != null && savedPermission !== '' && !codexSandbox
    ? legacyCliPermission(target.ai, savedPermission, settings.LINGNET_LEGACY_NATIVE_PERMISSION) : undefined
  let isolatedDirectory: string | undefined
  if (explicitPermission) {
    const selected = settings.LINGNET_LEGACY_NATIVE_WORKDIR
    if (!selected || !isAbsolute(selected)) throw new Error('旧版权限演练需要明确的隔离工作目录')
    isolatedDirectory = await realpath(selected)
    const below = relative(home, isolatedDirectory)
    if (!below || isAbsolute(below) || /^\.\.(?:[\\/]|$)/.test(below)) {
      throw new Error('旧版权限演练的工作目录须位于隔离运行器目录内')
    }
    isolated.LINGNET_WORKDIR = isolatedDirectory
    isolated.LINGNET_WORKDIRS = '[]'
    isolated.LINGNET_WORKDIR_ROOTS = '[]'
  }
  const runner = new NativeRunner(home, isolated, explicitPermission)
  if (!runner.available(target.ai)) throw new Error('需要对应运行器的已隔离配置和程序')
  if (codexSandbox && !runner.codexSandboxes.includes(codexSandbox)) {
    throw new Error('旧版运行权限未在隔离运行器中开放')
  }
  const requestedCwd = typeof checkpoint.options.cwd === 'string' && checkpoint.options.cwd ? checkpoint.options.cwd : cwd
  const workingDirectory = runner.directories.forRun(isolatedDirectory ?? requestedCwd)
  const model = typeof checkpoint.options.model === 'string' && checkpoint.options.model ? checkpoint.options.model : undefined
  const catalog = runner.models(target.ai)
  if (model && !catalog?.models.includes(model)) throw new Error('旧版模型未配置在隔离运行器中')
  const savedEffort = checkpoint.options.effort
  const effort = savedEffort === '' || savedEffort === null ? undefined : savedEffort
  if (effort !== undefined && (typeof effort !== 'string' || !effortLevels(catalog, model).includes(effort))) {
    throw new Error('旧版思考强度未配置在隔离运行器中')
  }
  const directory = join(home, '.lingnet-native-rehearsal')
  await mkdir(directory, { recursive: true })
  const receiptDirectory = await lstat(directory)
  if (!receiptDirectory.isDirectory() || receiptDirectory.isSymbolicLink()) throw new Error('原生演练回执目录必须是实际目录')
  const id = createHash('sha256').update(JSON.stringify([target.ai, target.id, checkpoint.runId])).digest('hex')
  const receipt = join(directory, id + '.jsonl')
  const metadata = { ai: target.ai, session: target.id, issuer, action: plan.action, oldRun: checkpoint.runId,
    ...(explicitPermission || codexSandbox ? { permissionMode: explicitPermission?.mode ?? codexSandbox } : {}),
    evidence, startedAt: Date.now() }
  try {
    await writeFile(receipt, JSON.stringify({ ...metadata, status: 'started' }) + '\n',
      { flag: 'wx', mode: 0o600, flush: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('此隔离运行器已记录该轮演练，须先核对回执')
    throw error
  }
  let answer
  try {
    answer = await runner.run({
      ai: target.ai, nativeId: plan.nativeId, prompt: plan.previewPrompt!, files, model, effort,
      cwd: workingDirectory, sandbox: codexSandbox,
      signal: AbortSignal.timeout(120_000), idleTimeoutMs: 60_000, delta: () => {},
    })
    if (plan.action === 'new-thread' && answer.nativeId === checkpoint.nativeId) throw new Error('换线程演练返回了旧线程')
  } catch (error) {
    await appendFile(receipt, JSON.stringify({ status: 'unconfirmed', finishedAt: Date.now() }) + '\n', { flush: true })
    throw error
  }
  const result = { ...metadata, status: 'completed', nativeId: answer.nativeId, model: answer.model,
    answerBytes: Buffer.byteLength(answer.text), finishedAt: Date.now() }
  await appendFile(receipt, JSON.stringify(result) + '\n', { flush: true })
  return result
}
