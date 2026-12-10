import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readdir, realpath, unlink, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix, relative, win32 } from 'node:path'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createZstdDecompress } from 'node:zlib'
import { harnessLabel, keyOf, type SessionRef } from '../src/domain.ts'
import { catalogObject, withCatalogProcess } from './catalog-process.ts'
import { isolatedEvidenceHome } from './legacy-native-evidence.ts'

export interface HostedThreadSource { target: SessionRef; supplier: string | null }
interface HostedThreadFile {
  rollout: string; sha256: string
  source?: { home: string; rollout: string }
}
export interface HostedThreadBinding extends HostedThreadSource, HostedThreadFile {
  home: string
  predecessors?: HostedThreadFile[]
}
interface CodexRolloutEvidence { precedingId?: string; precedingCut?: number; requiredCut?: number; lineBoundary?: boolean }
export interface HostedThreadProof { node: string; copyId: string; bindings: HostedThreadBinding[]; unverified: number }

const rolloutName = /^rollout-(\d{4})-(\d\d)-(\d\d)T[\d-]+-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(_[\da-f-]{36})?\.jsonl(?:\.zst)?$/
const claudeThreadName = /^([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl$/i
const dshRecordName = /^session(?:\.v(\d+))?\.jsonl\.zstd$/
const runnerDirectory = /^[^\\/:*?"<>|\x00-\x1f]+$/
const safeDirectory = (name: string) => runnerDirectory.test(name) && !/[. ]$/.test(name)
const missing = (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
const readEntries = (path: string) => readdir(path, { withFileTypes: true }).catch(error => {
  if (!missing(error)) throw error
  return []
})

async function codexRollouts(home: string, ids: ReadonlySet<string>) {
  const found = new Map<string, string[] | null>()
  async function scan(parts: string[]) {
    const directory = join(home, ...parts)
    const entries = await readEntries(directory)
    for (const entry of entries) {
      if (entry.isDirectory() && parts[0] === 'sessions' && parts.length < 4 && /^\d{2,4}$/.test(entry.name)) {
        await scan([...parts, entry.name])
        continue
      }
      const match = rolloutName.exec(entry.name)
      const id = match?.[4]
      if (!id || !ids.has(id)) continue
      const paths = found.get(id)
      if (paths === null || !entry.isFile()) found.set(id, null)
      else found.set(id, [...(paths ?? []), [...parts, entry.name].join('/')])
    }
  }
  for (const directory of ['sessions', 'archived_sessions']) {
    if (!ids.size) break
    const info = await lstat(join(home, directory)).catch(error => { if (!missing(error)) throw error })
    if (info?.isDirectory()) await scan([directory])
  }
  return found
}

const rolloutBasename = (path: string) => path.split('/').at(-1)!.replace(/\.zst$/, '')

function activeCodexRollout(path: string) {
  const name = rolloutBasename(path)
  const [, year, month, day] = rolloutName.exec(name)!
  return `sessions/${year}/${month}/${day}/${name}`
}

function onlyCodexRollout(paths: string[] | null | undefined) {
  if (!paths) return paths
  return paths.length === 1 && !rolloutName.exec(rolloutBasename(paths[0]!))?.[5] ? paths[0]! : null
}

async function dshRecords(home: string, ids: ReadonlySet<string>) {
  const found = new Map<string, string | null>()
  const root = join(home, 'sessions')
  if (!ids.size || !(await lstat(root).catch(error => { if (!missing(error)) throw error }))?.isDirectory()) return found
  for (const project of await readEntries(root)) {
    if (!project.isDirectory() || !safeDirectory(project.name)) continue
    for (const entry of await readEntries(join(root, project.name))) {
      if (!ids.has(entry.name) || !claudeThreadName.test(entry.name + '.jsonl')) continue
      if (!entry.isDirectory() || found.has(entry.name)) {
        found.set(entry.name, null)
        continue
      }
      const parts = ['sessions', project.name, entry.name]
      let version = -1n
      let record: string | null = null
      for (const file of await readEntries(join(home, ...parts))) {
        const match = dshRecordName.exec(file.name)
        if (!match) continue
        const current = BigInt(match[1] ?? '0')
        if (current < version) continue
        record = current === version || !file.isFile() ? null : [...parts, file.name].join('/')
        version = current
      }
      if (version >= 0n) found.set(entry.name, record)
    }
  }
  return found
}

async function threadFiles(home: string, ai: SessionRef['ai'], ids: ReadonlySet<string>) {
  if (!(await lstat(home).catch(error => { if (!missing(error)) throw error }))?.isDirectory()) return new Map<string, string | null>()
  if (ai === 'codex') {
    return new Map([...(await codexRollouts(home, ids))].map(([id, files]) => [id, onlyCodexRollout(files) ?? null]))
  }
  if (ai === 'dsh') return dshRecords(home, ids)
  const found = new Map<string, string | null>()
  const projects = join(home, 'projects')
  if (!ids.size || !(await lstat(projects).catch(error => { if (!missing(error)) throw error }))?.isDirectory()) return found
  for (const project of await readEntries(projects)) {
    if (!project.isDirectory() || !safeDirectory(project.name)) continue
    for (const entry of await readEntries(join(projects, project.name))) {
      const id = claudeThreadName.exec(entry.name)?.[1]
      if (id && ids.has(id)) {
        found.set(id, !entry.isFile() || found.has(id) ? null : `projects/${project.name}/${entry.name}`)
      }
    }
  }
  return found
}

async function rolloutPath(home: string, rollout: string, target: SessionRef, createDirectories = false) {
  const parts = rollout.split('/')
  const name = parts.at(-1) ?? ''
  const matched = target.ai === 'claude-code' ? parts.length === 3 && parts[0] === 'projects' &&
    safeDirectory(parts[1]!) && claudeThreadName.exec(name)?.[1] === target.id :
    target.ai === 'dsh' ? parts.length === 4 && parts[0] === 'sessions' && safeDirectory(parts[1]!) &&
      parts[2] === target.id && claudeThreadName.test(target.id + '.jsonl') && dshRecordName.test(name) :
    target.ai === 'codex' && rolloutName.exec(name)?.[4] === target.id && (
    parts[0] === 'archived_sessions' && parts.length === 2 ||
    parts[0] === 'sessions' && parts.length === 5 && parts.slice(1, 4).every(part => /^\d{2,4}$/.test(part))
    )
  if (!matched || !(await lstat(home)).isDirectory() || await realpath(home) !== home) return
  let path = home
  for (const part of parts.slice(0, -1)) {
    path = join(path, part)
    if (createDirectories) await mkdir(path).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(path)).isDirectory()) return
  }
  return join(path, parts.at(-1)!)
}

function transcriptIdentity(line: Buffer, target: SessionRef, evidence?: CodexRolloutEvidence): boolean | undefined {
  const text = line.toString('utf8')
  if (target.ai === 'claude-code' && !text.trim()) return
  try {
    const record = JSON.parse(text)
    if (target.ai === 'dsh') return record?.type === 'session' && record.id === target.id
    if (target.ai === 'codex') {
      if (record?.type !== 'session_meta' || record.payload?.id !== target.id) return false
      const base = record.payload.history_base
      if (base === undefined || base === null) return true
      if (!evidence || typeof base.thread_id !== 'string' || !Number.isSafeInteger(base.end_byte_offset) || base.end_byte_offset < 0) return false
      evidence.precedingId = base.thread_id
      evidence.precedingCut = base.end_byte_offset
      return true
    }
    if ((record?.type === 'user' || record?.type === 'assistant') && !record.isSidechain) {
      return record.sessionId === target.id && record.message?.role === record.type &&
        typeof record.uuid === 'string' && claudeThreadName.test(record.uuid + '.jsonl')
    }
  } catch { return false }
}

async function rolloutDigest(home: string, rollout: string, target: SessionRef, output?: FileHandle, signal?: AbortSignal,
  evidence?: CodexRolloutEvidence) {
  const path = await rolloutPath(home, rollout, target)
  if (!path || !(await lstat(path)).isFile()) return
  const file = await open(path, 'r')
  try {
    const start = await file.stat()
    const digest = createHash('sha256')
    const copyCompressed = target.ai === 'dsh'
    async function digestAndCopy(chunk: Buffer) {
      digest.update(chunk)
      await output?.writeFile(chunk)
    }
    let header: Buffer[] = []
    let headerBytes = 0
    const maxHeader = (target.ai === 'claude-code' ? 32 : 1) * 1024 * 1024
    let metadataMatches: boolean | undefined
    let bytes = 0
    async function consume(chunk: Buffer) {
      if (evidence?.requiredCut !== undefined) {
        const cut = evidence.requiredCut
        if (cut === 0 || cut > bytes && cut <= bytes + chunk.length && chunk[cut - bytes - 1] === 10) evidence.lineBoundary = true
        bytes += chunk.length
      }
      for (let offset = 0; metadataMatches === undefined && offset < chunk.length;) {
        const newline = chunk.indexOf(10, offset)
        const end = newline < 0 ? chunk.length : newline
        const fragment = chunk.subarray(offset, end)
        headerBytes += fragment.length
        if (headerBytes > maxHeader) { metadataMatches = false; break }
        header.push(fragment)
        if (newline >= 0) {
          metadataMatches = transcriptIdentity(header.length === 1 ? fragment : Buffer.concat(header, headerBytes), target, evidence)
          header = []
          headerBytes = 0
        }
        offset = end + 1
      }
      if (!copyCompressed) await digestAndCopy(chunk)
    }
    const input = file.createReadStream({ start: 0, autoClose: false })
    const sink = new Writable({ write(chunk: Buffer, _encoding, done) { void consume(chunk).then(() => done(), done) } })
    if (copyCompressed) {
      // DSH resumes from the original compressed record. Decode a copy to confirm the session identity.
      const relay = new Transform({
        transform(chunk: Buffer, _encoding, done) { void digestAndCopy(chunk).then(() => done(null, chunk), done) },
      })
      await pipeline(input, relay, createZstdDecompress(), sink, { signal })
    } else if (rollout.endsWith('.zst')) await pipeline(input, createZstdDecompress(), sink, { signal })
    else await pipeline(input, sink, { signal })
    const end = await lstat(path)
    if (!end.isFile() || start.dev !== end.dev || start.ino !== end.ino ||
        start.size !== end.size || start.mtimeMs !== end.mtimeMs) throw new Error('验封时原生线程记录已变化：' + keyOf(target))
    if (metadataMatches) return digest.digest('hex')
  } finally { await file.close() }
}

const dshTemporaryFile = /[\\/](lingnet-dsh-files-[a-z0-9]{6})[\\/][1-9]\d*\.([a-z0-9]{1,12})$/i

export async function historicalDshAttachments(home: string, id: string, names: ReadonlySet<string>, signal: AbortSignal) {
  const references = new Map<string, { name: string; directory: string; digest: string; filename: string }>()
  const target: SessionRef = { ai: 'dsh', id }
  const record = (await dshRecords(home, new Set([id]))).get(id)
  if (!record) return references.values()
  const path = await rolloutPath(home, record, target)
  const stat = await (path ? lstat(path).catch(error => { if (!missing(error)) throw error }) : undefined)
  if (!path || !stat?.isFile()) return references.values()
  const maxLineBytes = 32 * 1024 * 1024
  let validHeader = false
  let first = true
  let fragments: Buffer[] = []
  let bytes = 0
  const consume = (line: Buffer) => {
    if (first) {
      first = false
      validHeader = transcriptIdentity(line, target) === true
      return
    }
    if (!validHeader) return
    let event: Record<string, unknown>
    try { event = catalogObject(JSON.parse(line.toString('utf8'))) } catch { return }
    const message = catalogObject(event.data)
    if (event.type !== 'user/message' || catalogObject(message.source).kind !== 'user' || !Array.isArray(message.content)) return
    for (const value of message.content) {
      const part = catalogObject(value)
      if (part.type !== 'text' || typeof part.text !== 'string') continue
      const pattern = /\n\n(?:图片附件|文件附件) ("(?:[^"\\\r\n]|\\.)*") 的本机文件（sha256 ([a-f0-9]{64})）：\n("(?:[^"\\\r\n]|\\.)*")(?=\n\n|$)/g
      for (const [, label, digest, quoted] of part.text.matchAll(pattern)) {
        try {
          const name = JSON.parse(label!) as string
          if (!names.has(name)) continue
          const original = JSON.parse(quoted!) as string
          const parsed = dshTemporaryFile.exec(original)
          const format = posix.isAbsolute(original) ? posix : win32
          if (!parsed || !format.isAbsolute(original)) continue
          // The old directory is provenance only. The runner never accesses it.
          const directory = format.dirname(original)
          const filename = `${digest}.${parsed[2]!.toLowerCase()}`
          references.set(JSON.stringify([name, directory, filename]), { name, directory, digest: digest!, filename })
        } catch (error) { if (!(error instanceof SyntaxError)) throw error }
      }
    }
  }
  const file = await open(path, 'r')
  const decoder = () => createZstdDecompress()
    .on('data', (chunk: Buffer) => {
      for (let offset = 0; offset < chunk.length;) {
        const newline = chunk.indexOf(10, offset)
        const fragment = chunk.subarray(offset, newline < 0 ? chunk.length : newline)
        bytes += fragment.length
        if (bytes <= maxLineBytes) fragments.push(fragment)
        else fragments = []
        if (newline < 0) break
        if (bytes <= maxLineBytes) consume(fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments, bytes))
        else if (first) first = false
        bytes = 0
        fragments = []
        offset = newline + 1
      }
    })
    .on('error', () => {}) // Report decoding errors through the corresponding write callback.
  let frame = decoder()
  async function decodeFrames(input: Buffer) {
    let remaining = input
    while (remaining.length) {
      signal.throwIfAborted()
      const before = frame.bytesWritten
      await new Promise<void>((resolve, reject) => frame.write(remaining, error => error ? reject(error) : resolve()))
      const consumed = frame.bytesWritten - before
      if (consumed === remaining.length) return
      if (!before && !consumed) throw new Error('DSH 附件历史的 Zstandard 帧无效')
      // DSH appends independent frames. Node's decoder stops after its first frame.
      frame.destroy()
      frame = decoder()
      remaining = remaining.subarray(consumed)
    }
  }
  try {
    const opened = await file.stat()
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile()) return references.values()
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        void decodeFrames(chunk).then(() => done(), done)
      },
    })
    await pipeline(file.createReadStream({ start: 0, autoClose: false }), sink, { signal })
    if (fragments.length) consume(fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments, bytes))
    const end = await lstat(path)
    if (!end.isFile() || end.dev !== opened.dev || end.ino !== opened.ino ||
        end.size !== opened.size || end.mtimeMs !== opened.mtimeMs) references.clear()
    return references.values()
  } finally {
    frame.destroy()
    await file.close()
  }
}

async function proveCodexSegments(row: HostedThreadSource, home: string, sourceHome: string, originals: string[],
  installed: string[] | null | undefined): Promise<HostedThreadBinding | undefined> {
  if (installed === null) return
  const originalIndex = new Map(originals.map(path => [rolloutBasename(path), path]))
  if (originalIndex.size !== originals.length) return
  const segmentIds = new Map<string, string>()
  for (const name of originalIndex.keys()) {
    const [, , , , thread, segment] = rolloutName.exec(name)!
    const id = segment?.slice(1) ?? thread!
    if (segmentIds.has(id)) return
    segmentIds.set(id, name)
  }
  const existing = new Map(installed?.map(path => [rolloutBasename(path), path]))
  if (existing.size !== (installed?.length ?? 0) || installed?.some(path => path.endsWith('.zst'))) return
  const visited = new Set<string>()
  let name: string | undefined = [...originalIndex.keys()].sort().at(-1)
  const files: HostedThreadFile[] = []
  let requiredCut: number | undefined
  // A later revert can point to a previous segment UUID instead of the visible session ID.
  while (name !== undefined) {
    if (visited.has(name)) return
    visited.add(name)
    const path = originalIndex.get(name)!
    const evidence: CodexRolloutEvidence = { requiredCut }
    const sha256 = await rolloutDigest(sourceHome, path, row.target, undefined, undefined, evidence)
    if (!sha256 || requiredCut !== undefined && !evidence.lineBoundary) return
    const current = existing.get(name)
    if (current && sha256 !== await rolloutDigest(home, current, row.target, undefined, undefined, {})) return
    files.unshift({ rollout: current ?? activeCodexRollout(path), sha256, source: { home: sourceHome, rollout: path } })
    requiredCut = evidence.precedingCut
    if (evidence.precedingId === undefined) break
    name = segmentIds.get(evidence.precedingId)
    if (name === undefined) return
  }
  if (requiredCut !== undefined || files.length < 2 ||
      [...existing.keys()].some(name => !files.some(file => rolloutBasename(file.rollout) === name))) return
  if (files.length === existing.size) {
    for (const file of files) delete file.source
  } else if (files.some(file => file.rollout !== activeCodexRollout(file.rollout))) return
  return { ...row, home, ...files.pop()!, predecessors: files }
}

type HostedPaths = Map<string, string | string[] | null>

async function hostedPaths(home: string, ai: SessionRef['ai'], ids: ReadonlySet<string>): Promise<HostedPaths> {
  return ai === 'codex' ? codexRollouts(home, ids) : threadFiles(home, ai, ids)
}

/** Resolve recorded IDs inside the matching runtime home. Ignore copies with ambiguous names. */
export async function nativeActivityFiles(home: string, ai: SessionRef['ai'], ids: ReadonlySet<string>) {
  const result = new Map<string, string[]>()
  const root = await realpath(home).catch(() => undefined)
  if (!root) return result
  const found = await hostedPaths(root, ai, ids)
  for (const [id, records] of found) {
    const paths = !records ? [] : Array.isArray(records) ? records : [records]
    if (new Set(paths.map(rolloutBasename)).size !== paths.length) continue
    const valid: string[] = []
    for (const record of paths) {
      const file = await rolloutPath(root, record, { ai, id }).catch(() => undefined)
      if (file && (await lstat(file).catch(() => undefined))?.isFile()) valid.push(file)
    }
    if (valid.length) result.set(id, valid)
  }
  return result
}

export async function originalActivityFiles(binding: HostedThreadBinding) {
  const paths: string[] = []
  for (const record of [...(binding.predecessors ?? []), binding]) {
    const sources = [{ home: binding.home, rollout: record.rollout }, ...(record.source ? [record.source] : [])]
    for (const source of sources) {
      const file = await rolloutPath(source.home, source.rollout, binding.target).catch(() => undefined)
      if (!file || !(await lstat(file).catch(() => undefined))?.isFile()) continue
      paths.push(file)
      break
    }
  }
  return paths
}

async function planHostedThread(row: HostedThreadSource, home: string, sourceHome: string, originals: HostedPaths, copies: HostedPaths) {
  const { target } = row
  const recorded = originals.get(target.id)
  const installed = copies.get(target.id)
  const original = Array.isArray(recorded) ? onlyCodexRollout(recorded) : recorded
  if (!original && Array.isArray(recorded) && (installed == null || Array.isArray(installed))) {
    return proveCodexSegments(row, home, sourceHome, recorded, installed)
  }
  const rollout = Array.isArray(installed) ? onlyCodexRollout(installed) : installed
  if (!original || rollout === null || rollout?.endsWith('.zst')) return
  const sha256 = await rolloutDigest(sourceHome, original, target)
  if (!sha256) return
  if (rollout) {
    if (sha256 === await rolloutDigest(home, rollout, target)) return { ...row, home, rollout, sha256 }
    return
  }
  return { ...row, home, rollout: target.ai === 'codex' ? activeCodexRollout(original) : original, sha256,
    source: { home: sourceHome, rollout: original } }
}

/** Link a verified stopped-mirror record to the selected profile. Materialize missing records only on delivery. */
export async function proveHostedThreads(source: string, destination: string, node: string, copyId: string,
  targets: readonly { target: SessionRef; supplier: string | null | undefined }[], settings: NodeJS.ProcessEnv): Promise<HostedThreadProof> {
  const mirror = await realpath(source)
  const bindings: HostedThreadBinding[] = []
  for (const [ai, prefix, folder, sharedVariable] of [
    ['codex', 'CODEX', '.codex', 'CODEX_HOME'],
    ['claude-code', 'CLAUDE', '.claude', 'CLAUDE_CONFIG_DIR'],
    ['dsh', 'DSH', '.dsh', 'DSH_HOME'],
  ] as const) {
    const groups = new Map<string | null, HostedThreadSource[]>()
    for (const { target, supplier } of targets) {
      if (target.ai !== ai || supplier === undefined) continue
      if (!groups.has(supplier)) groups.set(supplier, [])
      groups.get(supplier)!.push({ target, supplier })
    }
    if (!groups.size) continue
    const originalHome = join(mirror, 'runner-home', folder)
    const targetIds = new Set([...groups.values()].flat().map(({ target }) => target.id))
    const originals = await hostedPaths(originalHome, ai, targetIds)
    for (const [supplier, rows] of groups) {
      const label = supplier ? prefix + '_SUPPLIER_' + supplier.toUpperCase() : prefix
      const configured = settings[`LINGNET_${label}_HOME`]
      if (!configured || !rows.some(({ target }) => originals.get(target.id))) continue
      const home = await isolatedEvidenceHome(configured, source, destination)
      for (const path of [join(homedir(), folder), process.env[sharedVariable], settings[sharedVariable]]) {
        if (path && !relative(await realpath(path).catch(error => { if (!missing(error)) throw error; return path }), home)) {
          throw new Error('历史接管核验必须使用独立运行目录：' + ai)
        }
      }
      const ids = new Set(rows.map(({ target }) => target.id))
      const copies = await hostedPaths(home, ai, ids)
      for (const row of rows) {
        const binding = await planHostedThread(row, home, originalHome, originals, copies)
        if (binding) bindings.push(binding)
      }
    }
  }
  bindings.sort((a, b) => keyOf(a.target).localeCompare(keyOf(b.target)))
  return { node, copyId, bindings, unverified: targets.length - bindings.length }
}

export async function verifyHostedThread(binding: HostedThreadBinding, signal?: AbortSignal) {
  for (const file of [...(binding.predecessors ?? []), binding]) {
    const { home, rollout } = file.source ?? { home: binding.home, rollout: file.rollout }
    if (await rolloutDigest(home, rollout, binding.target, undefined, signal, binding.predecessors ? {} : undefined) !== file.sha256) {
      throw new Error('启动前发现已验封的 ' + harnessLabel[binding.target.ai] + ' 原始记录变化：' + keyOf(binding.target))
    }
  }
}

async function writeHostedThreadFile(binding: HostedThreadBinding, file: HostedThreadFile, signal: AbortSignal) {
  const { target, home } = binding
  const { rollout, source, sha256 } = file
  if (!source) throw new Error('缺少已验封的原生历史来源')
  const destination = await rolloutPath(home, rollout, target, true)
  if (!destination) throw new Error('原生历史恢复目标目录无效')
  const temporary = join(dirname(destination), '.lingnet-' + randomUUID() + '.tmp')
  const output = await open(temporary, 'wx', 0o600)
  try {
    try {
      if (await rolloutDigest(source.home, source.rollout, target, output, signal, binding.predecessors ? {} : undefined) !== sha256) {
        throw new Error('待恢复的原生停写记录已变化：' + keyOf(target))
      }
      await output.sync()
    } finally { await output.close() }
    signal.throwIfAborted()
    // Publish the complete transcript atomically, without replacing a runner's existing file.
    await link(temporary, destination)
  } finally { await unlink(temporary) }
}

async function materializeHostedThread(binding: HostedThreadBinding, signal: AbortSignal) {
  const { home, rollout, target, sha256 } = binding
  const ids = new Set([target.id])
  const conflict = () => new Error('原生历史恢复与运行目录里的线程冲突：' + keyOf(target))
  if (!binding.predecessors) {
    const existing = (await threadFiles(home, target.ai, ids)).get(target.id)
    if (existing === rollout && await rolloutDigest(home, rollout, target) === sha256) return
    if (existing !== undefined) throw conflict()
    await writeHostedThreadFile(binding, binding, signal)
    return
  }
  const files = [...binding.predecessors, binding]
  const existing = (await codexRollouts(home, ids)).get(target.id)
  if (existing === null) throw conflict()
  for (const path of existing ?? []) {
    const expected = files.find(file => file.rollout === path)
    if (!expected || await rolloutDigest(home, path, target, undefined, signal, {}) !== expected.sha256) throw conflict()
  }
  if (existing?.length === files.length) return
  await verifyHostedThread(binding, signal)
  // Install the head last. After interruption a retry reuses the verified files already present.
  for (const file of files) {
    if (!existing?.includes(file.rollout)) await writeHostedThreadFile(binding, file, signal)
  }
}

type StoppedThreadSource = { row: HostedThreadSource; source: string; home: string }

async function stoppedThreadPaths(sources: StoppedThreadSource[]) {
  const scanKey = (home: string, ai: SessionRef['ai']) => JSON.stringify([home, ai])
  const scans = new Map<string, { home: string; ai: SessionRef['ai']; ids: Set<string> }>()
  for (const { row: { target }, source, home } of sources) {
    for (const profile of [source, home]) {
      const key = scanKey(profile, target.ai)
      const scan = scans.get(key) ?? { home: profile, ai: target.ai, ids: new Set<string>() }
      scan.ids.add(target.id)
      scans.set(key, scan)
    }
  }
  const paths = new Map(await Promise.all([...scans].map(async ([key, scan]) =>
    [key, await hostedPaths(scan.home, scan.ai, scan.ids)] as const)))
  return (home: string, ai: SessionRef['ai']) => paths.get(scanKey(home, ai))!
}

/** Verify originals and destination conflicts without registering or copying any transcript. */
export async function auditStoppedNativeThreads(sources: (StoppedThreadSource & { verifySourceOnly?: true })[], signal: AbortSignal) {
  const paths = await stoppedThreadPaths(sources)
  const results = []
  for (const { row, source, home, verifySourceOnly } of sources) {
    signal.throwIfAborted()
    const { target } = row
    const originals = paths(source, target.ai)
    const copies = verifySourceOnly ? new Map() : paths(home, target.ai)
    const binding = await planHostedThread(row, home, source, originals, copies)
    const present = originals.has(target.id)
    const status: 'missing' | 'unverified' | 'restorable' | 'installed' =
      !binding ? present ? 'unverified' : 'missing' : binding.source ? 'restorable' : 'installed'
    results.push({ target, status, binding })
  }
  return results
}

/** Verify each stopped thread before copying. Publish the active thread last. */
export async function stageStoppedNativeThreads(sources: StoppedThreadSource[], signal: AbortSignal) {
  const paths = await stoppedThreadPaths(sources)
  const bindings = []
  for (const { row, source, home } of sources) {
    const { target } = row
    const originals = paths(source, target.ai)
    const copies = paths(home, target.ai)
    const binding = await planHostedThread(row, home, source, originals, copies)
    if (!binding) throw new Error('停写原生线程缺少完整记录或与回切目录冲突：' + keyOf(target))
    await verifyHostedThread(binding, signal)
    bindings.push(binding)
  }
  const reports = []
  for (const binding of bindings) {
    if (binding.source) await materializeHostedThread(binding, signal)
    reports.push({ nativeId: binding.target.id, supplier: binding.supplier,
      records: [...(binding.predecessors ?? []), binding].map(({ rollout, sha256 }) => ({ path: rollout, sha256 })) })
  }
  return reports
}

export async function restoreHostedThread(binding: HostedThreadBinding, executable: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  if (binding.target.ai === 'codex') return restoreHostedCodexThread(binding, executable, env, signal)
  if (binding.source) return materializeHostedThread(binding, signal)
  await verifyHostedThread(binding, signal)
}

/** Unarchive only when delivery is about to resume this exact imported thread. */
export async function restoreHostedCodexThread(binding: HostedThreadBinding, executable: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  if (binding.source) return materializeHostedThread(binding, signal)
  if (!binding.rollout.startsWith('archived_sessions/')) return
  const { home, rollout, target } = binding
  if (!(await lstat(join(home, rollout)).catch(error => { if (!missing(error)) throw error }))) return
  await verifyHostedThread(binding, signal)
  await withCatalogProcess(executable, home, env, ['app-server', '--listen', 'stdio://', '-c', 'features.plugins=false',
    '-c', 'features.plugin_discovery_prefetch=false', '-c', 'check_for_update_on_startup=false'],
  AbortSignal.any([signal, AbortSignal.timeout(12_000)]), async (write, read) => {
    let sequence = 0
    async function call(method: string, params: Record<string, unknown>) {
      const id = ++sequence
      write({ id, method, params })
      for (;;) {
        const response = await read()
        if (response.id !== id || response.method) continue
        if (response.error || !response.result) throw new Error('Codex 未能恢复归档的原生线程')
        return catalogObject(response.result)
      }
    }
    await call('initialize', { clientInfo: { name: 'lingnet', version: '2' } })
    write({ method: 'initialized' })
    const result = await call('thread/unarchive', { threadId: target.id })
    if (catalogObject(result.thread).id !== target.id) throw new Error('Codex 返回的归档线程与续接目标不符')
  })
}
