import { open, readdir, realpath, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { ChatMessage, Conversation, Folder, HistoryCursor, HistoryPage, Session, SessionRef } from '../src/domain.ts'
import { iterm2, type TerminalDesktop, type TerminalTab } from './iterm2.ts'
import { ServiceError } from './service-error.ts'
import type { TerminalCommentBinding, TerminalCommentRecord, TerminalHistory } from './terminal-history.ts'
import { offlineClaudeArchives } from './claude-archive-catalog.ts'
import { parseTerminalChoice, type TerminalScreenView, type TerminalState } from '../src/terminal-choice.ts'
import { handoffPartCharacters, handoffRecentParts, sessionHandoff } from './session-handoff.ts'
import { keyOf } from '../src/domain.ts'
import type { SessionOutput } from '../src/domain.ts'
import type { ClaudeTranscriptOutput } from './output-rate.ts'

const terminalFolder = 'local-claude-terminals'
const automaticFolder = 'local-claude-automatic'
const nativeId = /^[a-z0-9][\w-]{0,79}$/i
const transcriptWindow = 2 * 1024 * 1024
const imageTranscriptWindow = 24 * 1024 * 1024
const failureWindow = 512 * 1024

type Registration = { pid: number; sessionId: string; entrypoint?: string; name?: string; cwd?: string
  status?: string; statusUpdatedAt?: number; updatedAt?: number; startedAt?: number }
type TerminalReply = Pick<ChatMessage, 'id' | 'createdAt'>
type TerminalReader = { reader: string; remember: boolean }
type LiveRow = { session: Session; process: Registration; tab?: TerminalTab; reply?: TerminalReply }
type AutomaticArchive = { session: Session; path: string }
export interface TerminalCheckpoint {
  thread: string
  offset: number
  pid?: number
  idle: boolean
  ready?: boolean
  guideReady?: boolean
  failure?: { id: string; offset: number; reason: string }
  lastAssistant?: number
  lastUser?: number
  task?: { request: string; context: string; images?: string[] }
}

const acceptsGuide = (status?: string) => status === 'idle' || status === 'working' || status === 'running' || status === 'busy'

function terminalState(status?: string): TerminalState {
  if (status === 'waiting' || status === 'shell') return status
  return status === 'busy' || status === 'working' || status === 'running' ? 'running' : 'idle'
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

function date(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? (value < 1e11 ? value * 1000 : value) : 0
}

async function member(root: string, path: string) {
  const actual = await realpath(path).catch(() => undefined)
  if (!actual) return
  const rest = relative(root, actual)
  return rest && rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest) ? actual : undefined
}

function registration(value: any): Registration | undefined {
  if (value?.kind !== 'interactive' || !Number.isSafeInteger(value.pid) || value.pid <= 0 ||
    typeof value.sessionId !== 'string' || !nativeId.test(value.sessionId)) return
  return value
}

export class LiveClaudeTerminals {
  private checked?: { until: number; rows: Promise<LiveRow[]> }
  private readonly home: string
  private readonly desktop?: TerminalDesktop
  private readonly isAlive: (pid: number) => boolean
  private readonly threads?: TerminalHistory
  private readonly legacyAutomaticIds: boolean

  constructor(home: string, desktop = process.platform === 'darwin' ? iterm2() : undefined, isAlive = alive,
    threads?: TerminalHistory, legacyAutomaticIds = false) {
    if (!isAbsolute(home)) throw new Error('LINGNET_TERMINAL_CLAUDE_HOME 需要绝对路径')
    this.home = home
    this.desktop = desktop
    this.isAlive = isAlive
    this.threads = threads
    this.legacyAutomaticIds = legacyAutomaticIds
  }

  static matches(target: SessionRef) {
    return target.ai === 'claude-code' && /^(local-iterm-|local-claude-)/.test(target.id)
  }

  private rows() {
    if (!this.checked || this.checked.until <= Date.now()) {
      const snapshot = { until: Infinity, rows: this.discover().then(rows => {
        for (const row of rows) if (row.tab) this.threads?.remember(row.session, row.process.sessionId)
        return Promise.all(rows.map(async row => {
          if (row.session.status === 'busy') return row
          const path = await this.transcript(row.process.sessionId)
          if (!path) return row
          const segment = row.tab ? this.threads?.segment(row.session, row.process.sessionId)?.seq : undefined
          const { failed, reply } = await terminalSidebarTail(path, segment)
          return { ...row, reply, session: failed ? { ...row.session, sidebarState: { failed: true } } : row.session }
        }))
      }).finally(() => { snapshot.until = Date.now() + 2000 }) }
      this.checked = snapshot
    }
    return this.checked.rows
  }

  private async discover(deduplicate = true): Promise<LiveRow[]> {
    const root = await realpath(this.home).catch(() => undefined)
    const sessions = root && await member(root, join(root, 'sessions'))
    if (!sessions) return []
    const entries = await readdir(sessions, { withFileTypes: true }).catch(() => [])
    const processes: Registration[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !/^\d+\.json$/.test(entry.name)) continue
      const pid = Number(entry.name.slice(0, -5))
      if (!Number.isSafeInteger(pid) || pid <= 0 || !this.isAlive(pid)) continue
      const path = await member(sessions, join(sessions, entry.name))
      if (!path) continue
      const file = await open(path).catch(() => undefined)
      if (!file) continue
      try {
        const buffer = Buffer.alloc(32 * 1024 + 1)
        const { bytesRead } = await file.read(buffer)
        if (bytesRead === buffer.length) continue
        const item = registration(JSON.parse(buffer.toString('utf8', 0, bytesRead)))
        if (item?.pid === pid) processes.push(item)
      } catch { /* A registration can be replaced while Claude updates it. */ }
      finally { await file.close() }
    }
    const candidates = new Set(processes.filter(item => !item.entrypoint || item.entrypoint === 'cli').map(item => item.pid))
    const tabs = await this.desktop?.tabs([...candidates].sort((a, b) => a - b)).catch(() => undefined)
    const rows = processes.map((item): LiveRow => {
      const tab = candidates.has(item.pid) ? tabs?.get(item.pid) : undefined
      const title = tab?.title && !['Chat', 'Claude Code'].includes(tab.title) ? tab.title : item.name
      const session: Session = {
        ai: 'claude-code', id: tab ? 'local-iterm-' + tab.id : this.legacyAutomaticIds ? item.sessionId : 'local-claude-' + item.sessionId,
        name: typeof title === 'string' && title.trim() ? title.slice(0, 240) : item.sessionId,
        folder: tab ? terminalFolder : automaticFolder, parent: null,
        cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
        updatedAt: date(item.statusUpdatedAt) || date(item.updatedAt) || date(item.startedAt),
        status: ['busy', 'waiting', 'shell', 'working', 'running'].includes(item.status ?? '') ? 'busy' : 'idle',
        liveTerminal: tab ? 'iterm2' : 'automatic', archived: false, memoCount: 0, queueCount: 0,
        ...(!tab && item.status === 'waiting' ? { sidebarState: { waiting: true as const } } : {}),
        ...(tab ? { terminalState: terminalState(item.status) } : {}),
      }
      return { process: item, session, tab }
    })
    rows.sort((left, right) => (left.tab?.position ?? Infinity) - (right.tab?.position ?? Infinity) ||
      right.session.updatedAt - left.session.updatedAt)
    if (!deduplicate) return rows
    const seenTabs = new Set<string>()
    const seenSessions = new Set<string>()
    return rows.filter(row => {
      if (seenTabs.has(row.session.id) || seenSessions.has(row.process.sessionId)) return false
      seenTabs.add(row.session.id)
      seenSessions.add(row.process.sessionId)
      return true
    })
  }

  async overview(reading?: TerminalReader & { visible: (session: Session) => boolean }): Promise<{ folders: Folder[]; sessions: Session[] }> {
    const sessions = (await this.rows()).filter(row => this.isAlive(row.process.pid))
      .map(row => reading?.visible(row.session) ? this.readingSession(row, reading) : row.session)
    const folders: Folder[] = []
    for (const [id, name, source] of [[terminalFolder, 'iTerm2', 'terminal'], [automaticFolder, '自动', 'automatic']] as const) {
      if (sessions.some(session => session.folder === id)) {
        folders.push({ id, name, source, harness: 'claude-code', color: '#6e8099', writable: false })
      }
    }
    return { folders, sessions }
  }

  private readingSession({ session, reply }: LiveRow, { reader, remember }: TerminalReader): Session {
    if (!this.threads) return session
    const stored = this.threads.seenThrough(reader, session)
    const seen = stored ?? Date.now()
    if (stored === undefined && remember) this.threads.startReading(reader, session, seen)
    if (!reply || reply.createdAt <= seen) return session
    return { ...session, unreadReplyId: reply.id, sidebarState: { ...session.sidebarState, unseen: true } }
  }

  markRead({ session, reply }: LiveRow, reader: string, message: string) {
    // A late acknowledgement cannot cover an answer that the browser has yet to receive.
    return reply?.id === message && this.threads?.markRead(reader, session, reply.createdAt)
  }

  async activityFiles(visible: ReadonlySet<string>) {
    const sources = new Map<string, string[]>()
    for (const row of await this.rows()) {
      const key = keyOf(row.session)
      if (!visible.has(key) || !this.isAlive(row.process.pid)) continue
      const paths: string[] = []
      const thread = row.process.sessionId
      const latest = await this.transcript(thread)
      if (latest) paths.push(latest)
      let segment = row.tab ? this.threads?.segment(row.session, thread) : undefined
      for (let count = 1; segment && count < 30; count++) {
        segment = this.threads?.previous(row.session, segment.seq)
        if (!segment) break
        const path = await this.transcript(segment.thread)
        if (path) paths.push(path)
      }
      sources.set(key, paths)
    }
    return sources
  }

  async sidebarOutput(visible: ReadonlySet<string>, output: ClaudeTranscriptOutput) {
    const states = new Map<string, SessionOutput>()
    for (const row of await this.rows()) {
      const key = keyOf(row.session)
      if (!visible.has(key) || row.session.status !== 'busy' || !this.isAlive(row.process.pid)) continue
      const transcript = await this.transcript(row.process.sessionId)
      if (transcript) states.set(key, await output.session(transcript))
    }
    return states
  }

  async find(target: SessionRef) {
    if (target.ai !== 'claude-code' || (!LiveClaudeTerminals.matches(target) && !this.legacyAutomaticIds)) return
    return (await this.rows()).find(row => (row.session.id === target.id ||
      (this.legacyAutomaticIds && !row.tab && target.id === 'local-claude-' + row.process.sessionId)) &&
      this.isAlive(row.process.pid))
  }

  async legacyTab(thread: string) {
    if (!nativeId.test(thread)) return
    return (await this.legacyTabs(new Set([thread]))).get(thread)
  }

  async legacyTabs(threads: ReadonlySet<string>) {
    const matching = new Map<string, SessionRef>()
    const repeated = new Set<string>()
    const tabs = new Map<string, number>()
    for (const { session, process, tab } of await this.discover(false)) {
      if (!tab || !this.isAlive(process.pid)) continue
      tabs.set(session.id, (tabs.get(session.id) ?? 0) + 1)
      if (!threads.has(process.sessionId)) continue
      if (matching.has(process.sessionId)) repeated.add(process.sessionId)
      matching.set(process.sessionId, { ai: session.ai, id: session.id })
    }
    return new Map([...matching].filter(([source, target]) => !repeated.has(source) && tabs.get(target.id) === 1))
  }

  async conversation(row: LiveRow, reading?: TerminalReader): Promise<Conversation> {
    const terminalThread = row.tab ? this.threads?.segment(row.session, row.process.sessionId)?.seq : undefined
    return { session: reading ? this.readingSession(row, reading) : row.session,
      ...await this.history(row), terminalThread, queue: [], turn: null, memos: [], excerpts: [] }
  }

  archived(target: SessionRef) {
    return this.threads?.archived(target)
  }

  async archivedConversation(archive: NonNullable<ReturnType<TerminalHistory['archived']>>): Promise<Conversation> {
    const { session, thread } = archive
    const terminalThread = this.threads?.segment(session, thread)?.seq
    const comments = this.threads?.unattachedComments(session)
    return { session, ...await this.threadHistory(session, thread, this.threads), terminalThread,
      ...(comments?.length ? { terminalUnattachedComments: comments } : {}),
      queue: [], turn: null, memos: [], excerpts: [] }
  }

  archivedHistory(archive: NonNullable<ReturnType<TerminalHistory['archived']>>, before: HistoryCursor) {
    return this.threadHistory(archive.session, archive.thread, this.threads, before)
  }

  async rememberAutomatic(session: Session, current: () => boolean) {
    if (!this.legacyAutomaticIds || session.liveTerminal !== 'automatic' || !this.threads) return false
    const path = await this.transcript(session.id)
    if (!path || basename(path) !== session.id + '.jsonl') return false
    const file = await stat(path).catch(() => undefined)
    if (!file?.isFile() || !current()) return false
    return this.threads.rememberAutomatic(session, basename(dirname(path)), Math.max(session.updatedAt, Math.trunc(file.mtimeMs)))
  }

  async automaticArchive(target: SessionRef): Promise<AutomaticArchive | undefined> {
    if (!this.legacyAutomaticIds || target.ai !== 'claude-code') return
    const id = target.id.replace(/^local-claude-/, '')
    if (!nativeId.test(id)) return
    const observed = this.threads?.automaticArchive(id)
    if (!observed || observed.project === '.' || observed.project === '..' || /[\\/\0]/.test(observed.project)) return
    const projects = await this.projectsDirectory()
    if (!projects) return
    const source = join(projects, observed.project, id + '.jsonl')
    const path = await member(projects, source)
    if (path !== source) return
    const file = await stat(path).catch(() => undefined)
    if (file?.isFile()) return { path, session: { ...observed.session,
      updatedAt: Math.max(observed.session.updatedAt, Math.trunc(file.mtimeMs)) } }
  }

  async rememberOfflineAutomatic(visible: (target: SessionRef, updatedAt?: number) => boolean, signal: AbortSignal) {
    const threads = this.threads
    if (!this.legacyAutomaticIds || !threads) return false
    const projects = await this.projectsDirectory()
    if (!projects) return false
    const running = new Set((await this.rows()).map(row => row.process.sessionId.toLowerCase()))
    const current = (target: SessionRef, updatedAt?: number) => {
      if (running.has(target.id.toLowerCase()) || !visible(target, updatedAt)) return false
      const saved = threads.automaticArchive(target.id)
      return updatedAt === undefined || !saved || updatedAt > saved.session.updatedAt
    }
    let recorded = false
    for await (const entry of offlineClaudeArchives(projects, current, signal)) {
      if (!current(entry, entry.updatedAt)) continue
      const previous = threads.automaticArchive(entry.id)
      const session = previous?.session ?? entry
      if (threads.rememberAutomatic(session, entry.project, entry.updatedAt)) recorded = true
    }
    return recorded
  }

  automaticHistory(archive: AutomaticArchive, before?: number) {
    return readHistory(archive.path, archive.session.updatedAt, before)
  }

  async screen(row: LiveRow): Promise<TerminalScreenView | undefined> {
    if (!row.tab || !this.desktop) return
    const current = (await this.desktop.tabs([row.process.pid])).get(row.process.pid)
    if (current?.id !== row.tab.id) return
    const text = await this.desktop.screen(current.id)
    const state = terminalState(row.process.status)
    const menu = state === 'waiting' ? parseTerminalChoice(text) : undefined
    const choice = menu && { ...menu, token: createHash('sha256').update(JSON.stringify([
      current.id, row.process.pid, row.process.sessionId, row.process.statusUpdatedAt,
      menu.question, menu.options.map(({ key, label }) => [key, label]),
    ])).digest('hex') }
    return { text, state, ...(choice ? { choice } : {}) }
  }

  async answerChoice(target: SessionRef, key: string, token: string, parts: string[], current: () => boolean) {
    const live = (await this.discover().catch(() => [])).find(row => row.session.id === target.id && this.isAlive(row.process.pid))
    if (!live?.tab || !this.desktop || live.process.status !== 'waiting') return 'stale'
    const screen = await this.screen(live).catch(() => undefined)
    if (screen?.choice?.token !== token || !screen.choice.options.some(option => option.key === key)) return 'stale'
    return this.desktop.write(live.tab.id, live.process.pid, parts, false, current)
  }

  async write(target: SessionRef, parts: string[], submit: boolean, current: () => boolean,
    expected?: TerminalCheckpoint & { unchanged?: true }, guide = false) {
    const live = (await this.discover().catch(() => [])).find(row => row.session.id === target.id && this.isAlive(row.process.pid))
    if (!live?.tab || !this.desktop) return false
    if (expected && (live.process.sessionId !== expected.thread ||
        (expected.pid !== undefined && live.process.pid !== expected.pid) ||
        (guide ? !acceptsGuide(live.process.status) : live.process.status !== 'idle'))) return false
    if (expected?.unchanged) {
      const path = await this.transcript(expected.thread, true)
      const size = path && (await stat(path).catch(() => undefined))?.size
      if ((size || 0) !== expected.offset) return false
    }
    if (expected?.failure && !guide) {
      const path = await this.transcript(expected.thread)
      const size = path && (await stat(path).catch(() => undefined))?.size
      if (!path || !size || (await terminalTail(path, size)).failure?.id !== expected.failure.id) return false
    }
    return this.desktop.write(live.tab.id, live.process.pid, parts, submit, current)
  }

  async history(row: LiveRow, before?: HistoryCursor): Promise<HistoryPage<HistoryCursor>> {
    return this.threadHistory(row.session, row.process.sessionId, row.tab ? this.threads : undefined, before)
  }

  private async threadHistory(session: Session, thread: string, threads?: TerminalHistory, before?: HistoryCursor): Promise<HistoryPage<HistoryCursor>> {
    const current = threads?.segment(session, thread)
    if (threads && current) {
      const start = typeof before === 'string' ? threads.resolve(session, before) : { segment: current, offset: before }
      const chunks: ChatMessage[][] = []
      let segment = start.segment
      let offset = start.offset
      let count = 0
      for (let visited = 0; visited < 12; visited++) {
        const path = await this.transcript(segment.thread)
        const page = path ? await readHistory(path, session.updatedAt, offset, segment.seq, threads.comments(session, segment.thread))
          : { messages: [], nextBefore: null }
        chunks.unshift(page.messages)
        count += page.messages.length
        if (page.nextBefore !== null) return { messages: chunks.flat(), nextBefore: threads.cursor(segment.seq, page.nextBefore) }
        const older = threads.previous(session, segment.seq)
        if (!older || count >= 35 || visited === 11) {
          return { messages: chunks.flat(), nextBefore: older ? threads.cursor(older.seq) : null }
        }
        segment = older
        offset = undefined
      }
    }
    if (typeof before === 'string') throw new ServiceError(400, '终端历史游标无效')
    const path = await this.transcript(thread)
    return path ? readHistory(path, session.updatedAt, before) : { messages: [], nextBefore: null }
  }

  async checkpoint(target: SessionRef): Promise<TerminalCheckpoint | undefined> {
    const row = await this.find(target)
    if (!row?.tab) return
    const thread = row.process.sessionId
    const path = await this.transcript(thread)
    const size = path && (await stat(path).catch(() => undefined))?.size
    const ready = row.process.status === 'idle'
    const transcript = path ? await terminalTail(path, size || 0) : undefined
    return { thread, pid: row.process.pid, offset: size || 0, ready, guideReady: acceptsGuide(row.process.status),
      idle: ready && !transcript?.failure, ...transcript }
  }

  async manualHandoff(target: SessionRef, expectedThread: string, signal?: AbortSignal) {
    const row = await this.find(target)
    if (!row?.tab || row.process.sessionId !== expectedThread || row.process.status !== 'idle') {
      throw new ServiceError(409, '原标签或会话状态已变化，请等会话空闲后重试')
    }
    const path = await this.transcript(expectedThread, true)
    const offset = path && (await stat(path).catch(() => undefined))?.size
    if (!path || !offset) throw new ServiceError(409, '找不到可交接的终端记录')
    const first = await firstHandoffQuestion(path, offset, signal)
    if (!first) throw new ServiceError(409, '没有可交接的首条提问')
    const recent: ChatMessage[] = []
    let before: number | null = offset
    while (before !== null && recent.length <= handoffRecentParts) {
      signal?.throwIfAborted()
      const page: HistoryPage = await readHistory(path, row.session.updatedAt, before, undefined, undefined, handoffRows)
      recent.unshift(...page.messages)
      if (page.nextBefore === null || page.nextBefore >= before) break
      before = page.nextBefore
    }
    const afterFirst = recent.slice(recent.findIndex(message => message.id === first.id) + 1)
      .filter((message): message is ChatMessage & { role: 'user' | 'assistant' } => message.role === 'user' || message.role === 'assistant')
    return {
      thread: expectedThread, pid: row.process.pid, offset,
      document: sessionHandoff({ ...row.session, nativeId: expectedThread }, { role: 'user', text: first.text },
        afterFirst.slice(-handoffRecentParts), afterFirst.length > handoffRecentParts).file.bytes.toString('utf8'),
    }
  }

  async acknowledged(thread: string, offset: number, text: string, imageCount = 0) {
    return (await this.findAcknowledgement(thread, offset, text, imageCount, true)) !== undefined
  }

  /** A queued attachment confirms delivery but only the native user record starts the recovered turn. */
  async acknowledgedAt(thread: string, offset: number, text: string, imageCount = 0) {
    return this.findAcknowledgement(thread, offset, text, imageCount, false)
  }

  private async findAcknowledgement(thread: string, offset: number, text: string, imageCount: number, allowQueued: boolean) {
    const path = await this.transcript(thread)
    if (!path) return
    const data = await transcriptSlice(path, offset, imageCount ? imageTranscriptWindow : transcriptWindow)
    const normalized = imageCount ? withoutImageTags : plain
    const expected = normalized(text)
    let cursor = offset
    for (const line of completeLines(data)) {
      const position = cursor
      cursor += line.length + 1
      let record
      try { record = JSON.parse(line.toString('utf8')) }
      catch { continue }
      if (!allowQueued && record?.type !== 'user') continue
      const rows = chatMessages(record, position, 0).filter(message => message.role === 'user')
      if (!rows.length) continue
      const visible = rows.map(message => message.text).join(' ')
      if (imageCount) {
        const pictures = rows.reduce((sum, message) => sum + (message.images?.length ?? 0), 0)
        if (Math.max(pictures, visible.match(imageTags)?.length ?? 0) < imageCount) continue
      }
      if (normalized(visible) === expected) return position
    }
  }

  /** Resolve the actual user record after a recorded write, without binding to a temporary queued echo. */
  async locateCommentRecord(target: SessionRef, thread: string, offset: number, text: string,
    imageDigests: readonly string[]): Promise<TerminalCommentRecord | undefined> {
    if (!this.threads?.segment(target, thread) || !Number.isSafeInteger(offset) || offset < 0) return
    const path = await this.transcript(thread, true)
    if (!path) return
    const size = (await stat(path).catch(() => undefined))?.size
    const limit = imageDigests.length ? imageTranscriptWindow : transcriptWindow
    if (size === undefined || size <= offset || size - offset > limit) return
    const start = offset > 0 ? offset - 1 : 0
    const data = await transcriptSlice(path, start, limit + 1)
    if (data.length !== size - start || (offset > 0 && data[0] !== 10)) return
    const normalize = imageDigests.length ? withoutImageTags : plain
    const expected = normalize(text)
    let cursor = offset
    let match: TerminalCommentRecord | undefined
    for (const line of completeLines(offset > 0 ? data.subarray(1) : data)) {
      const position = cursor
      cursor += line.length + 1
      let record
      try { record = JSON.parse(line.toString('utf8')) }
      catch { continue }
      if (record?.type !== 'user') continue
      const blocks = chatMessages(record, position, 0)
      if (!blocks.length) continue
      const equal = (!record.sessionId || record.sessionId === thread) &&
        normalize(blocks.map(block => block.text).join(' ')) === expected
      const digests = blocks.flatMap(block => (block.images ?? []).map(value =>
        createHash('sha256').update(Buffer.from(value.slice(value.indexOf(',') + 1), 'base64')).digest('hex')))
      const agrees = equal && digests.length === imageDigests.length && digests.every((value, index) => value === imageDigests[index])
      if (!match && !agrees) return
      if (!agrees) continue
      if (match) return
      match = { offset: position, message: blocks[0]!.id, sha256: createHash('sha256').update(line).digest('hex') }
    }
    return match
  }

  private async projectsDirectory() {
    const root = await realpath(this.home).catch(() => undefined)
    return root && member(root, join(root, 'projects'))
  }

  private async transcript(thread: string, unique = false) {
    if (!nativeId.test(thread)) return
    const projects = await this.projectsDirectory()
    if (!projects) return
    const entries = await readdir(projects, { withFileTypes: true }).catch(() => [])
    let found: string | undefined
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const path = await member(projects, join(projects, entry.name, thread + '.jsonl'))
      if (!path) continue
      if (!unique) return path
      if (found) return
      found = path
    }
    return found
  }
}

const plain = (text: string) => text.trim().replace(/\s+/g, ' ')
const imageTags = /\[Image #\d+\]/g
const withoutImageTags = (text: string) => text.replace(imageTags, '').replace(/\s+/g, '')

/** Claude can print its original paste numbers, even when the request starts at a later number. */
function taskRequest(content: ChatMessage[], count: number) {
  const text = content.map(message => message.text).filter(Boolean).join('\n')
  if (!count) return text
  const tags = [...new Set(text.match(imageTags) ?? [])]
  if (tags.length === count) {
    const seen = new Set<string>()
    return text.replace(imageTags, tag => {
      const slot = tags.indexOf(tag) + 1
      if (seen.has(tag)) return '（原图 ' + slot + '）'
      seen.add(tag)
      return '[Image #' + slot + ']'
    })
  }
  let slot = 0
  const placed = content.map(message => message.images?.length ? '[Image #' + ++slot + ']'
    : message.text.replace(imageTags, '')).filter(Boolean)
  while (slot < count) placed.push('[Image #' + ++slot + ']')
  return placed.join('\n')
}

async function transcriptSlice(path: string, start: number, limit: number) {
  const info = await stat(path).catch(() => undefined)
  if (!info?.isFile() || info.size <= start) return Buffer.alloc(0)
  const file = await open(path).catch(() => undefined)
  if (!file) return Buffer.alloc(0)
  try {
    const data = Buffer.alloc(Math.min(info.size - start, limit))
    const { bytesRead } = await file.read(data, 0, data.length, start)
    return data.subarray(0, bytesRead)
  } finally { await file.close() }
}

function completeLines(data: Buffer) {
  const lines: Buffer[] = []
  for (let start = 0, end = data.indexOf(10); end >= 0; start = end + 1, end = data.indexOf(10, start)) {
    lines.push(data.subarray(start, end))
  }
  return lines
}

async function terminalSidebarTail(path: string, segment?: number): Promise<{ failed?: boolean; reply?: TerminalReply }> {
  const size = (await stat(path).catch(() => undefined))?.size ?? 0
  if (!size) return {}
  const first = Math.max(0, size - failureWindow)
  const data = await transcriptSlice(path, first, failureWindow).catch(() => Buffer.alloc(0))
  let failed: boolean | undefined
  for (let end = data.lastIndexOf(10); end >= 0;) {
    const previous = end > 0 ? data.lastIndexOf(10, end - 1) : -1
    if (previous < 0 && first) break
    const start = previous + 1
    const line = data.subarray(start, end)
    end = previous
    try {
      const row = JSON.parse(line.toString('utf8'))
      if (!row || row.isSidechain || row.isMeta || row.isCompactSummary || (row.type !== 'assistant' && row.type !== 'user')) continue
      const apiError = row.type === 'assistant' && row.isApiErrorMessage === true
      failed ??= apiError
      if (failed) break
      if (row.type !== 'assistant' || apiError) continue
      const reply = chatMessages(row, first + start, 0).findLast(message => message.text.trim() || message.images?.length)
      if (reply && reply.createdAt > 0) return { reply: { id: segment === undefined ? reply.id : `terminal-${segment}:${reply.id}`,
        createdAt: reply.createdAt } }
    } catch { /* An incomplete or malformed record cannot establish an API failure. */ }
  }
  return { failed }
}

async function terminalTail(path: string, size: number, limit = failureWindow): Promise<Pick<TerminalCheckpoint, 'failure' | 'lastAssistant' | 'lastUser' | 'task'>> {
  let offset = Math.max(0, size - limit)
  const lines = completeLines(await transcriptSlice(path, offset, limit))
  const tail: ChatMessage[] = []
  let failure: TerminalCheckpoint['failure']
  let lastAssistant: number | undefined
  let lastUser: number | undefined
  let lastRequest: string | undefined
  let images: string[] = []
  let queued: { text: string; images: string[] } | undefined
  for (const [index, line] of lines.entries()) {
    const start = offset
    offset += line.length + 1
    if (index === 0 && start > 0) continue
    try {
      const row = JSON.parse(line.toString('utf8'))
      if (!row || row.isSidechain || row.isMeta) continue
      if (row.type !== 'assistant' && row.type !== 'user' && row.type !== 'attachment') continue
      const content = chatMessages(row, start, 0)
      const visible = content.filter(message => message.text.trim())
      if (row.type === 'attachment') {
        const pictures = content.flatMap(message => message.images ?? [])
        if (pictures.length) queued = { text: withoutImageTags(visible.map(message => message.text).join(' ')), images: pictures }
        continue
      }
      if (row.type === 'assistant' && row.isApiErrorMessage === true) {
        failure = { id: createHash('sha256').update(String(start)).update(line).digest('hex'), offset: start,
          reason: visible.map(message => message.text).join('\n').slice(0, 4000) || 'Claude API Error' }
      } else {
        failure = undefined
        if (row.type === 'assistant' && visible.length) lastAssistant = start
        if (row.type === 'user' && content.length) {
          lastUser = start
          images = content.flatMap(message => message.images ?? [])
          const text = visible.map(message => message.text).join(' ')
          if (!images.length && queued && text.match(imageTags)?.length === queued.images.length &&
            withoutImageTags(text) === queued.text) images = queued.images
          queued = undefined
          lastRequest = taskRequest(content, images.length)
        }
        tail.push(...visible)
        if (tail.length > 12) tail.splice(0, tail.length - 12)
      }
    } catch { /* Skip partial and malformed records. */ }
  }
  // A single user record with image bytes can exceed the normal tail window.
  const missingPicture = failure && !images.length && lastRequest?.match(imageTags)
  if (size > limit && limit < imageTranscriptWindow &&
    (missingPicture || (lastUser === undefined && (failure || lastAssistant === undefined)))) {
    return terminalTail(path, size, imageTranscriptWindow)
  }
  const request = failure && lastRequest
  return { failure, lastAssistant, lastUser, task: request || (failure && images.length) ? { request: request || '',
    ...(images.length ? { images } : {}),
    context: tail.map(message => (message.role === 'user' ? '用户 ' : '助手 ') + message.text.slice(-900)).join('\n') } : undefined }
}

function messages(raw: Buffer, offset: number, updatedAt: number): ChatMessage[] {
  let record: any
  try { record = JSON.parse(raw.toString('utf8')) }
  catch { return [] }
  return chatMessages(record, offset, updatedAt)
}

function handoffRows(raw: Buffer, offset: number, updatedAt: number) {
  let record: any
  try { record = JSON.parse(raw.toString('utf8')) }
  catch { return [] }
  if (!record || record.isApiErrorMessage || (record.type !== 'user' && record.type !== 'assistant')) return []
  return chatMessages(record, offset, updatedAt).flatMap(row => {
    const text = row.text.trim()
    return text && text !== '继续' ? [{ ...row, text: text.slice(0, handoffPartCharacters + 1) }] : []
  })
}

async function firstHandoffQuestion(path: string, end: number, signal?: AbortSignal) {
  const stream = createReadStream(path, { start: 0, end: end - 1, signal })
  let pending: Buffer[] = []
  let offset = 0
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let start = 0
    for (let line = chunk.indexOf(10); line >= 0; line = chunk.indexOf(10, start)) {
      const piece = chunk.subarray(start, line)
      const record = pending.length ? Buffer.concat([...pending, piece]) : piece
      const first = handoffRows(record, offset, 0).find(row => row.role === 'user')
      if (first) return first
      start = line + 1
      offset += record.length + 1
      pending = []
    }
    if (start < chunk.length) pending.push(chunk.subarray(start))
  }
}

function chatMessages(record: any, offset: number, updatedAt: number): ChatMessage[] {
  if (!record || record.isMeta || record.isSidechain || record.isCompactSummary) return []
  const attachment = record.attachment
  const queued = record.type === 'attachment' && attachment?.type === 'queued_command' &&
    (!attachment.origin || attachment.origin.kind === 'human')
  const role = queued || record.type === 'user' ? 'user' : record.type === 'assistant' ? 'assistant' : undefined
  if (!role) return []
  const content = queued ? attachment.prompt : record.message?.content
  const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content }]
  const createdAt = (typeof record.timestamp === 'string' && Date.parse(record.timestamp)) || updatedAt
  const id = typeof record.uuid === 'string' && nativeId.test(record.uuid) ? record.uuid : 'byte-' + offset
  return blocks.flatMap((block, index): ChatMessage[] => {
    if (block?.type === 'image' && block.source?.type === 'base64' &&
      /^image\/(png|jpeg|gif|webp)$/.test(block.source.media_type) && typeof block.source.data === 'string' &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(block.source.data)) {
      return [{ id: id + '.' + index, role, createdAt, text: '', images: ['data:' + block.source.media_type + ';base64,' + block.source.data] }]
    }
    const text = block?.type === 'text' && typeof block.text === 'string' ? block.text : ''
    if (!text.trim() || (role === 'user' && /^\s*(?:<system-reminder>|<command-|<local-command-|<task-notification>|Caveat:|This session is being continued)/.test(text))) return []
    return [{ id: id + '.' + index, role, createdAt, text,
      model: role === 'assistant' && typeof record.message?.model === 'string' ? record.message.model : undefined }]
  })
}

async function readHistory(path: string, updatedAt: number, before?: number, segment?: number,
  comments?: ReadonlyMap<number, TerminalCommentBinding>, decode = messages): Promise<HistoryPage> {
  if (!(await stat(path).catch(() => undefined))?.isFile()) return { messages: [], nextBefore: null }
  const file = await open(path).catch(() => undefined)
  if (!file) return { messages: [], nextBefore: null }
  try {
    const stat = await file.stat()
    if (!stat.isFile()) return { messages: [], nextBefore: null }
    const end = Math.min(before ?? stat.size, stat.size)
    const page = async (window: number): Promise<HistoryPage> => {
      const start = Math.max(0, end - window)
      const buffer = Buffer.alloc(end - start)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
      const data = buffer.subarray(0, bytesRead)
      const found: ChatMessage[][] = []
      let count = 0
      let nextBefore = start
      // A trailing partial line belongs to Claude until it has written the newline.
      for (let lineEnd = data.lastIndexOf(10); lineEnd >= 0;) {
        const delimiter = lineEnd > 0 ? data.lastIndexOf(10, lineEnd - 1) : -1
        if (delimiter < 0 && start > 0) {
          // Keep the end of a boundary record so the next page can read it whole.
          nextBefore = count ? start + lineEnd + 1 : start
          break
        }
        nextBefore = start + delimiter + 1
        const line = data.subarray(delimiter + 1, lineEnd)
        let row = decode(line, nextBefore, updatedAt)
        const note = comments?.get(nextBefore)
        const bound = note && note.sha256 === createHash('sha256').update(line).digest('hex') ? note : undefined
        if (segment !== undefined) row = row.map((message, index) => ({ ...message, id: 'terminal-' + segment + ':' + message.id,
          terminalPosition: [segment, nextBefore, index],
          ...(bound?.message === message.id && message.role === 'user' ? { terminalComments: bound.comments } : {}) }))
        if (row.length) found.push(row)
        count += row.length
        if (count >= 35) break
        lineEnd = delimiter
      }
      return { messages: found.reverse().flat(), nextBefore: nextBefore || null }
    }
    const ordinary = await page(transcriptWindow)
    // Inline Claude images can occupy a record larger than a normal history page.
    return !ordinary.messages.length && ordinary.nextBefore ? page(imageTranscriptWindow) : ordinary
  } finally { await file.close() }
}
