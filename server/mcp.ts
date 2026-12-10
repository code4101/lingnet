/**
 * 灵网 MCP 服务（stdio）：把“联系其他设备”的能力交给本机 AI 运行时。
 *
 * 由灵网在启动运行时时拉起：node server/mcp.ts --workspace <灵网数据目录>；
 * 环境变量 LINGNET_TRACE 携带当前调用链，LINGNET_LOCAL_REF 标识发起会话。
 */
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, open, unlink } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { callPeer, inspectPeer, peerEndpoint, peerFileContents, sendPeerFile, sendPeerText, trashPeerPath } from './peer-client.ts'
import { peerNodeId } from './peer-identity.ts'
import { connectPeerTasks } from './peer-task-client.ts'

const SERVER_INFO = { name: 'lingnet', version: '0.2' }
const DEFAULT_PROTOCOL = '2025-06-18'
const LINK_IDLE_SECONDS = 2 * 3600

const TOOLS = [
  {
    name: 'list_peers',
    description: '列出灵网中已连接的其他设备（名称、职责、状态），决定该找谁。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'ask_peer',
    description: '向另一台设备的 AI 主体发消息并等待它的回复（对方 AI 的原话）。同一件事的后续消息自动接续对方的同一会话，'
      + '对方记得前文，不用重复背景；另起一件并行的事时给 topic 起个名，想彻底重开传 new。'
      + '首次联系时对方看不到你的上下文，要写清目标、具体路径、期望结果。',
    inputSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: '设备名称或 id（见 list_peers）' },
        instruction: { type: 'string' },
        request_type: { type: 'string', enum: ['ask', 'diagnose', 'delegate', 'repair'],
          description: '只读询问 ask，排查 diagnose，委托修改 delegate，修复 repair' },
        topic: { type: 'string', description: '话题名：同一话题接续对方同一会话，不同话题各开一个，可并行' },
        new: { type: 'boolean', description: '不接续，开新会话（之后该话题接续新会话）' },
        session_id: { type: 'string', description: '直接指定对方的会话 id（一般不用，按话题自动接续）' },
        runtime: { type: 'string', description: '仅本次使用的对端运行时，如 codex、claude-code；省略用对端默认值' },
        model: { type: 'string', description: '仅本次使用的模型；切换运行时且省略时使用该运行时自身默认值' },
        wait_seconds: { type: 'integer', description: '这次最多等多少秒，默认 600；0 只提交不等。没等到也不影响对方继续执行，用 get_turn 接着等' },
      },
      required: ['peer', 'instruction'],
    },
  },
  {
    name: 'get_turn',
    description: '查询之前发给某台设备的一轮请求的状态与回复；给 wait_seconds 则等到它结束（最多该秒数）。',
    inputSchema: {
      type: 'object',
      properties: { peer: { type: 'string' }, turn_id: { type: 'string' },
        wait_seconds: { type: 'integer', description: '最多等待秒数，默认 0 即只查不等' } },
      required: ['peer', 'turn_id'],
    },
  },
  {
    name: 'cancel_turn',
    description: '强制打断之前发给某台设备、仍在执行的一轮请求（对方的 AI 进程会被结束）。',
    inputSchema: {
      type: 'object',
      properties: { peer: { type: 'string' }, turn_id: { type: 'string' } },
      required: ['peer', 'turn_id'],
    },
  },
  {
    name: 'send_message',
    description: '给另一台设备发一条消息（显示在对方「会话」历史的“工程”里并通知对方的人），不会让对方 AI 执行任务。',
    inputSchema: {
      type: 'object',
      properties: { peer: { type: 'string' }, text: { type: 'string' } },
      required: ['peer', 'text'],
    },
  },
  {
    name: 'send_file',
    description: '把本机的文件或目录（自动打包 zip）发到另一台设备的收件目录，分块并行传输并校验，传完才返回。',
    inputSchema: {
      type: 'object',
      properties: { peer: { type: 'string' }, path: { type: 'string', description: '本机绝对路径' },
        text: { type: 'string', description: '附言，可不填' } },
      required: ['peer', 'path'],
    },
  },
  {
    name: 'fetch_file',
    description: '从另一台设备取回文件或目录（目录由对方打包成 zip），存到本机收件目录，返回本机路径。',
    inputSchema: {
      type: 'object',
      properties: { peer: { type: 'string' }, path: { type: 'string', description: '对方设备上的绝对路径' } },
      required: ['peer', 'path'],
    },
  },
  {
    name: 'run_command',
    description: '在另一台设备上直接运行一条命令行（macOS/Linux 用登录 shell，Windows 用 PowerShell），等它结束，返回退出码和输出。'
      + '适合查看、整理文件这类确定的操作；需要对方判断、多步处理的事用 ask_peer。',
    inputSchema: {
      type: 'object',
      properties: { peer: { type: 'string' }, command: { type: 'string' },
        cwd: { type: 'string', description: '工作目录，默认对方主目录' },
        timeout: { type: 'integer', description: '秒，默认 120，至多 3600' } },
      required: ['peer', 'command'],
    },
  },
  {
    name: 'delete_file',
    description: '删除另一台设备上的文件或目录：移进对方的回收站（原样保留、可恢复），返回删除记录。',
    inputSchema: {
      type: 'object',
      properties: { peer: { type: 'string' }, path: { type: 'string', description: '对方设备上的绝对路径' } },
      required: ['peer', 'path'],
    },
  },
]

type PeerRow = { id: string; name: string; url: string; token: string; notes: string; node_id: string;
  status: string; configured_runtime: string; capabilities: string }

type TurnRow = Record<string, unknown> & { id: string; session_id: string; status: string }

function record(input: unknown) {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
}

function string(input: unknown, limit: number) {
  if (typeof input !== 'string' || !input.trim() || input.length > limit) return undefined
  return input.trim()
}

function localRef(trace: Record<string, unknown>) {
  const explicit = process.env.LINGNET_LOCAL_REF || process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID
  return string(explicit, 120) ?? string(trace.trace_id, 120) ?? ''
}

function turnView(peer: string | undefined, turn: TurnRow, started: number) {
  const report = record(turn.result_report)
  const view: Record<string, unknown> = { peer, session_id: turn.session_id, turn_id: turn.id, status: turn.status,
    runtime: turn.runtime, model: turn.model }
  if (turn.status === 'pending' || turn.status === 'running') view.stage = turn.stage_label
  else view.reply = string(report.final_message, 200_000) ?? string(report.summary, 200_000)
    ?? string(turn.error_message, 200_000) ?? ''
  for (const key of ['findings', 'actions_taken', 'not_verified', 'suggested_next_steps']) {
    const value = report[key]
    if (value) view[key] = value
  }
  if (report.usage) view.usage = report.usage
  if (typeof turn.started_at === 'number' && typeof turn.finished_at === 'number') {
    view.seconds = Math.round(turn.finished_at - turn.started_at)
  } else view.waited_seconds = Math.round((performance.now() - started) / 1000)
  return view
}

export class Store {
  readonly peers: PeerRow[] = []
  private readonly links: DatabaseSync | undefined
  readonly workspace: string
  readonly nodeId: string
  readonly nodeName: string

  constructor(workspace: string, env: NodeJS.ProcessEnv) {
    this.workspace = workspace
    this.nodeId = string(env.LINGNET_NODE_ID, 100) ?? ''
    this.nodeName = string(env.LINGNET_NODE_NAME, 120) ?? this.nodeId
    if (!peerNodeId.test(this.nodeId)) throw new Error('灵网工具需要本机节点身份')
    this.peers = this.readPeers(join(workspace, 'node-peers.sqlite'))
    this.links = this.openLinks(join(workspace, 'mcp-links.sqlite'))
  }

  close() { this.links?.close() }

  private readPeers(file: string) {
    try {
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        return db.prepare('SELECT * FROM peers ORDER BY rowid').all() as unknown as PeerRow[]
      } finally { db.close() }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || /no such table/.test(String(error))) return []
      throw error
    }
  }

  private openLinks(file: string) {
    try {
      const db = new DatabaseSync(file)
      db.exec(`PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS links (
          peer TEXT NOT NULL, local_ref TEXT NOT NULL, topic TEXT NOT NULL, session_id TEXT NOT NULL, updated REAL NOT NULL,
          PRIMARY KEY (peer, local_ref, topic)
        )`)
      return db
    } catch { return undefined }
  }

  peer(query: string) {
    const value = query.trim()
    const found = this.peers.find(row => row.id === value || (row.node_id && row.node_id === value))
      ?? this.peers.find(row => row.name === value)
      ?? this.peers.find(row => row.name.toLowerCase() === value.toLowerCase())
    if (!found) throw new Error(`没有这台设备：${value}（先用 list_peers 查看）`)
    if (!found.node_id) throw new Error(`设备 ${found.name || found.id} 还没有节点身份，请先在本机通讯录里检查`)
    return found
  }

  link(peer: string, ref: string, topic: string) {
    if (!this.links || !ref) return undefined
    const row = this.links.prepare('SELECT session_id, updated FROM links WHERE peer=? AND local_ref=? AND topic=?')
      .get(peer, ref, topic) as { session_id: string; updated: number } | undefined
    if (!row) return undefined
    if (!topic && Date.now() / 1000 - row.updated > LINK_IDLE_SECONDS) return undefined
    return row.session_id
  }

  saveLink(peer: string, ref: string, topic: string, session: string) {
    if (!this.links || !ref) return
    this.links.prepare(`INSERT INTO links (peer, local_ref, topic, session_id, updated) VALUES (?,?,?,?,?)
      ON CONFLICT(peer, local_ref, topic) DO UPDATE SET session_id=excluded.session_id, updated=excluded.updated`)
      .run(peer, ref, topic, session, Date.now() / 1000)
  }

  list() {
    return this.peers.map(peer => ({ peer: peer.name || peer.id, id: peer.id, node_id: peer.node_id || null,
      status: peer.status, runtime: peer.configured_runtime || null, notes: peer.notes,
      capabilities: JSON.parse(peer.capabilities || '[]') }))
  }
}

export class Server {
  private readonly trace: Record<string, unknown>
  private readonly ref: string
  readonly data: Store

  constructor(data: Store) {
    this.data = data
    let parsed: unknown
    try { parsed = JSON.parse(process.env.LINGNET_TRACE || '{}') } catch { parsed = {} }
    this.trace = record(parsed)
    this.ref = localRef(this.trace)
  }

  private client(peer: PeerRow) {
    return connectPeerTasks(peer.url, peer.token, peer.node_id)
  }

  private target(query: string) {
    const peer = this.data.peer(query)
    if (this.trace.origin && peer.node_id === this.trace.origin) {
      throw new Error('不要把请求转回调用链的发起设备，直接在报告里说明需要它补充什么')
    }
    return peer
  }

  async askPeer(args: Record<string, unknown>) {
    const peer = this.target(String(args.peer))
    const instruction = string(args.instruction, 80_000)
    if (!instruction) throw new Error('任务正文必填且最多 80000 字节')
    const topic = string(args.topic, 120) ?? ''
    const requested = string(args.session_id, 100)
    if (requested && !peerNodeId.test(requested)) throw new Error('对端会话编号无效')
    const sessionId = requested ?? (args.new === true ? undefined : this.data.link(peer.id, this.ref, topic))
    const wait = args.wait_seconds === undefined ? 600 : Number(args.wait_seconds)
    if (!Number.isInteger(wait) || wait < 0 || wait > 3600) throw new Error('等待时间须为 0 至 3600 秒')
    const started = performance.now()
    const client = await this.client(peer)
    let turn = await client.submit(randomUUID().replace(/-/g, ''), {
      instruction, request_type: args.request_type ?? 'ask', title: topic || undefined,
      local_session: this.ref || undefined, runtime: args.runtime, model: args.model, steer: true, context: {},
    }, { id: this.data.nodeId, name: this.data.nodeName }, sessionId) as unknown as TurnRow
    this.data.saveLink(peer.id, this.ref, topic, turn.session_id)
    if (wait > 0) turn = await client.status(turn.id, wait) as unknown as TurnRow
    return turnView(peer.name || peer.id, turn, started)
  }

  async getTurn(args: Record<string, unknown>) {
    const peer = this.data.peer(String(args.peer))
    const turnId = string(args.turn_id, 100)
    if (!turnId || !peerNodeId.test(turnId)) throw new Error('对端轮次编号无效')
    const wait = args.wait_seconds === undefined ? 0 : Number(args.wait_seconds)
    const started = performance.now()
    const turn = await (await this.client(peer)).status(turnId, wait) as unknown as TurnRow
    return turnView(peer.name || peer.id, turn, started)
  }

  async cancelTurn(args: Record<string, unknown>) {
    const peer = this.data.peer(String(args.peer))
    const turnId = string(args.turn_id, 100)
    if (!turnId || !peerNodeId.test(turnId)) throw new Error('对端轮次编号无效')
    const turn = await (await this.client(peer)).cancel(turnId) as unknown as TurnRow
    return { session_id: turn.session_id, turn_id: turn.id, status: turn.status, stage_label: turn.stage_label }
  }

  async sendMessage(args: Record<string, unknown>) {
    const peer = this.data.peer(String(args.peer))
    const text = string(args.text, 20_000)
    if (!text) throw new Error('消息正文必填且最多 20000 字符')
    const receipt = await sendPeerText(peer.url, peer.token, peer.node_id, randomUUID().replace(/-/g, ''),
      this.data.nodeId, this.data.nodeName, text)
    return { status: receipt.status, error: null }
  }

  async sendFile(args: Record<string, unknown>) {
    const peer = this.data.peer(String(args.peer))
    const path = string(args.path, 4096)
    if (!path) throw new Error('请填写本机文件路径')
    const text = string(args.text, 20_000) ?? ''
    const receipt = await sendPeerFile(peer.url, peer.token, peer.node_id, randomUUID().replace(/-/g, ''),
      this.data.nodeId, this.data.nodeName, path, text)
    return { status: receipt.status, file_name: receipt.name, size: receipt.size, error: null }
  }

  async fetchFile(args: Record<string, unknown>) {
    const peer = this.data.peer(String(args.peer))
    const path = string(args.path, 4096)
    if (!path) throw new Error('请填写对端文件路径')
    const inbox = string(process.env.LINGNET_PEER_INBOX_DIR, 4096) ?? join(this.data.workspace, 'inbox')
    await mkdir(inbox, { recursive: true })
    const source = await peerFileContents(peer.url, peer.token, peer.node_id, path)
    const name = basename(source.proof.name) || 'download'
    const destination = await this.freePath(inbox, name)
    const handle = await open(destination, 'wx', 0o600)
    try { for await (const chunk of source.chunks()) await handle.writeFile(chunk) }
    finally { await handle.close() }
    return { status: 'received', file_name: name, size: source.proof.size, local_path: destination, error: null }
  }

  private async freePath(folder: string, name: string) {
    for (let index = 0; index < 1000; index++) {
      const candidate = resolve(folder, index ? `${name}.${index}` : name)
      if (!candidate.startsWith(resolve(folder))) throw new Error('收件文件名无效')
      if (!await open(candidate, 'wx').then(handle => handle.close().then(() => true), () => false)) continue
      await unlink(candidate).catch(() => {})
      return candidate
    }
    throw new Error('收件目录里同名文件过多，请先整理')
  }

  async runCommand(args: Record<string, unknown>) {
    const peer = this.data.peer(String(args.peer))
    const command = string(args.command, 20_000)
    if (!command) throw new Error('命令行必填')
    const timeout = Math.max(1, Math.min(Number(args.timeout ?? 120), 3600))
    const cwd = string(args.cwd, 4096) ?? ''
    const details = await inspectPeer(peer.url, peer.token, peer.node_id)
    const body = { command, cwd, timeout }
    const endpoint = peerEndpoint(peer.url)
    if (!details.capabilities.includes('exec_jobs')) {
      if (!details.capabilities.includes('exec')) throw new Error('对端（灵网原生节点）尚未开放远程命令，请改用 ask_peer 让对端自己执行')
      return callPeer(new URL('exec', endpoint), peer.token, body, undefined, (timeout + 30) * 1000, 8 * 1024 * 1024)
    }
    let job = await callPeer(new URL('exec', endpoint), peer.token, { ...body, background: true }, undefined, 30_000)
    const deadline = performance.now() + (timeout + 120) * 1000
    while (job.status === 'running' && performance.now() < deadline) {
      const url = new URL(`exec/${encodeURIComponent(String(job.job_id))}`, endpoint)
      url.searchParams.set('wait', '40')
      try { job = await callPeer(url, peer.token, undefined, undefined, 70_000, 8 * 1024 * 1024) }
      catch (error) {
        if (!(error instanceof Error && /HTTP (502|503|504)/.test(error.message))) throw error
        await new Promise(resolve => setTimeout(resolve, 3000))
      }
    }
    return job
  }

  async deleteFile(args: Record<string, unknown>) {
    const peer = this.data.peer(String(args.peer))
    const path = string(args.path, 4096)
    if (!path) throw new Error('请填写对端文件路径')
    const record = await trashPeerPath(peer.url, peer.token, peer.node_id, path)
    return { id: record.id, path: record.path, name: record.name, dir: record.dir, size: record.size, deleted_at: record.deleted_at }
  }

  async call(name: string, args: Record<string, unknown>) {
    const handler = ({
      list_peers: async () => this.data.list(), ask_peer: this.askPeer, get_turn: this.getTurn,
      cancel_turn: this.cancelTurn, send_message: this.sendMessage, send_file: this.sendFile,
      fetch_file: this.fetchFile, run_command: this.runCommand, delete_file: this.deleteFile,
    } as Record<string, (input: Record<string, unknown>) => Promise<unknown>>)[name]
    if (!handler) return { content: [{ type: 'text', text: `未知工具：${name}` }], isError: true }
    try { return { content: [{ type: 'text', text: JSON.stringify(await handler(args), null, 2) }] } }
    catch (error) { return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } }
  }

  async handle(message: Record<string, unknown>) {
    const method = message.method
    const params = record(message.params)
    if (!('id' in message)) return undefined
    if (method === 'initialize') {
      return { jsonrpc: '2.0', id: message.id, result: { protocolVersion: params.protocolVersion || DEFAULT_PROTOCOL,
        capabilities: { tools: {} }, serverInfo: SERVER_INFO } }
    }
    if (method === 'tools/list') return { jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } }
    if (method === 'tools/call') {
      return { jsonrpc: '2.0', id: message.id, result: await this.call(String(params.name ?? ''), record(params.arguments)) }
    }
    if (method === 'ping') return { jsonrpc: '2.0', id: message.id, result: {} }
    return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `未知方法：${String(method)}` } }
  }
}

async function main() {
  const index = process.argv.indexOf('--workspace')
  const workspace = index > 0 ? process.argv[index + 1] : process.env.LINGNET_DATA_DIR
  if (!workspace) throw new Error('灵网工具需要 --workspace 或 LINGNET_DATA_DIR')
  const data = new Store(resolve(workspace), process.env)
  const server = new Server(data)
  let buffer = ''
  const decoder = new TextDecoder()
  try {
    for await (const chunk of process.stdin) {
      buffer += decoder.decode(chunk, { stream: true })
      for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (!line.trim()) continue
        let response
        try { response = await server.handle(JSON.parse(line)) }
        catch { response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } } }
        if (response) process.stdout.write(JSON.stringify(response) + '\n')
      }
    }
  } finally { data.close() }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void main().catch(error => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exit(1)
  })
}
