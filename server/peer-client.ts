import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { link, lstat, open, realpath, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { PeerSpeedTest } from '../src/peer-messages.ts'
import { peerUploadChunkBytes } from '../src/peer-messages.ts'
import { peerEndpoint, type PeerStatus } from '../src/peer-directory.ts'
import type { PeerArchive } from './peer-archive.ts'
import { peerNodeId } from './peer-identity.ts'
import { peerFile, peerFileName, transferId } from './peer-file.ts'
import { peerText } from './peer-text.ts'

const maxBody = 128 * 1024

export { peerEndpoint }

export function peerConfiguredRuntime(value: unknown) {
  return typeof value === 'string' && /^[\w.-]{1,80}$/.test(value) ? value : ''
}

async function responseBytes(response: Response, mime: string, limit: number) {
  if (!response.body || response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== mime) {
    await response.body?.cancel().catch(() => {})
    throw new Error('对端节点响应格式不符')
  }
  const reader = response.body.getReader()
  const parts: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > limit) throw new Error('对端节点响应超出容量上限')
      parts.push(value)
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  return Buffer.concat(parts, bytes)
}

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
}

type PeerRequest = { payload?: object; chunk?: Buffer; upload?: Buffer; accept?: string; timeoutMs?: number; signal?: AbortSignal }

export class PeerTransportError extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

async function peerResponse(endpoint: URL, token: string, {
  payload, chunk, upload, accept = 'application/json', timeoutMs = 10_000, signal,
}: PeerRequest) {
  if (!/^[\x21-\x7e]{1,512}$/.test(token)) throw new Error('请通过 LINGNET_PEER_TOKEN 提供对端令牌')
  const bytes = chunk ?? upload
  const timeout = AbortSignal.timeout(timeoutMs)
  const response = await fetch(endpoint, {
    method: chunk ? 'PUT' : payload || upload ? 'POST' : 'GET',
    body: bytes ? new Uint8Array(bytes) : payload ? JSON.stringify(payload) : undefined,
    headers: { Authorization: 'Bearer ' + token, 'X-Device-Token': token, Accept: accept,
      ...(bytes ? { 'Content-Type': 'application/octet-stream' } : payload ? { 'Content-Type': 'application/json' } : {}) },
    redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch(() => { throw new PeerTransportError('无法连接对端节点') })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (response.status >= 300 && response.status < 400) throw new Error('节点地址发生跳转，已停止发送凭据')
    throw new PeerTransportError(`对端节点请求失败（HTTP ${response.status}）`, response.status)
  }
  return response
}

export async function callPeer(endpoint: URL, token: string, payload?: object, chunk?: Buffer, timeoutMs?: number, limit = maxBody, signal?: AbortSignal) {
  const response = await peerResponse(endpoint, token, { payload, chunk, timeoutMs, signal })
  const body = await responseBytes(response, 'application/json', limit).catch(error => {
    if (error instanceof TypeError || error?.name === 'AbortError') throw new PeerTransportError('读取对端节点响应时连接中断')
    throw error
  })
  try { return asRecord(JSON.parse(body.toString('utf8'))) }
  catch { throw new Error('对端节点 JSON 无效') }
}

export async function inspectPeer(address: string, token: string, expectedId?: string) {
  if (expectedId !== undefined && !peerNodeId.test(expectedId)) throw new Error('预期节点 ID 无效')
  const data = await callPeer(peerEndpoint(address), token)
  const id = data.device_id
  const detailId = asRecord(data.lingnet).node_id
  if (typeof id !== 'string' || !peerNodeId.test(id) || (detailId !== undefined && detailId !== id)) throw new Error('对端节点身份无效')
  if (expectedId && id !== expectedId) throw new Error('对端节点身份与预期不符')
  const name = typeof data.display_name === 'string' ? data.display_name : id
  const fallbackStatus = data.enabled === false ? 'disabled' : 'available'
  const reported = data.status == null || data.status === '' ? fallbackStatus : data.status
  const status: PeerStatus = reported === 'available' || reported === 'degraded' || reported === 'disabled'
    ? reported : 'unknown'
  const configuredRuntime = peerConfiguredRuntime(data.configured_provider)
  const capabilities = Array.isArray(data.capabilities)
    ? [...new Set(data.capabilities.filter((value): value is string => typeof value === 'string' && /^[\w.-]{1,80}$/.test(value)))].slice(0, 100)
    : []
  if (asRecord(data.agent).implementation === 'lingnet' && capabilities.includes('files') && !capabilities.includes('file_trash')) {
    capabilities.push('file_trash')
  }
  return { id, name: name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120) || id, status, configuredRuntime, capabilities }
}

const speedTestDownloadBytes = 2 * 1024 * 1024
const speedTestUploadBytes = 960 * 1024
const speedTestStreams = { download: 4, upload: 8 }

async function measurePeerRate(transfer: () => Promise<number>, streams: number, calls: number) {
  const started = performance.now()
  let remaining = calls
  const moved = await Promise.all(Array.from({ length: streams }, async () => {
    let bytes = 0
    while (remaining-- > 0) bytes += await transfer()
    return bytes
  }))
  const bits = moved.reduce((sum, bytes) => sum + bytes, 0) * 8
  return Math.round(bits / Math.max(0.001, performance.now() - started) / 100) / 10
}

export async function testPeerSpeed(address: string, token: string, nodeId: string, disconnected: AbortSignal): Promise<PeerSpeedTest> {
  disconnected.throwIfAborted()
  const peer = await inspectPeer(address, token, nodeId)
  if (!peer.capabilities.includes('speedtest')) throw new Error('对端未开放测速')
  const stop = new AbortController()
  const signal = AbortSignal.any([disconnected, stop.signal, AbortSignal.timeout(105_000)])
  const route = new URL('speedtest', peerEndpoint(address))
  const download = async (size: number) => {
    const url = new URL(route)
    url.searchParams.set('bytes', String(size))
    const received = await responseBytes(await peerResponse(url, token, { accept: 'application/octet-stream', signal,
      timeoutMs: 30_000 }), 'application/octet-stream', size)
    if (received.length !== size) throw new Error('对端测速下载字节数不符')
    return received.length
  }
  try {
    const rtts: number[] = []
    for (let i = 0; i < 5; i++) {
      const start = performance.now()
      await download(0)
      rtts.push(performance.now() - start)
    }
    const payload = randomBytes(speedTestUploadBytes)
    const upload = async () => {
      const response = await peerResponse(route, token, { upload: payload, signal, timeoutMs: 30_000 })
      const receipt: unknown = JSON.parse((await responseBytes(response, 'application/json', 4096)).toString('utf8'))
      if (asRecord(receipt).bytes !== payload.length) throw new Error('对端测速上传字节数不符')
      return payload.length
    }
    const down = () => download(speedTestDownloadBytes)
    const uploads = Math.floor(speedTestDownloadBytes / speedTestUploadBytes)
    return {
      rtt_ms: { min: Math.round(Math.min(...rtts)), avg: Math.round(rtts.reduce((a, b) => a + b) / rtts.length) },
      streams: speedTestStreams,
      download_mbps: { single: await measurePeerRate(down, 1, 1),
        parallel: await measurePeerRate(down, speedTestStreams.download, speedTestStreams.download) },
      upload_mbps: { single: await measurePeerRate(upload, 1, uploads),
        parallel: await measurePeerRate(upload, speedTestStreams.upload, uploads * speedTestStreams.download) },
    }
  } finally { stop.abort() }
}

function trashRecord(input: unknown) {
  const record = asRecord(input)
  const { id, path, stored, name, dir, size, deleted_at, restored_at } = record
  if (typeof id !== 'string' || !peerNodeId.test(id) || typeof path !== 'string' || typeof name !== 'string' ||
    typeof stored !== 'string' || typeof dir !== 'boolean' || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 ||
    typeof deleted_at !== 'number' || !Number.isFinite(deleted_at) ||
    (restored_at !== undefined && (typeof restored_at !== 'number' || !Number.isFinite(restored_at)))) {
    throw new Error('对端回收站记录格式无效')
  }
  return { id, path, stored, name, dir, size, deleted_at, ...(restored_at === undefined ? {} : { restored_at }) }
}

export async function trashPeerPath(address: string, token: string, nodeId: string, path: string) {
  if (!path.trim() || path.includes('\0')) throw new Error('请填写对端文件路径')
  await inspectPeer(address, token, nodeId)
  return trashRecord(await callPeer(new URL('files/delete', peerEndpoint(address)), token, { path }, undefined, 600_000))
}

export async function listPeerTrash(address: string, token: string, nodeId: string) {
  await inspectPeer(address, token, nodeId)
  const { items } = await callPeer(new URL('trash', peerEndpoint(address)), token)
  if (!Array.isArray(items)) throw new Error('对端回收站列表格式无效')
  return items.map(trashRecord)
}

export async function restorePeerPath(address: string, token: string, nodeId: string, id: string) {
  if (!peerNodeId.test(id)) throw new Error('删除记录无效')
  await inspectPeer(address, token, nodeId)
  const record = trashRecord(await callPeer(new URL('trash/' + encodeURIComponent(id) + '/restore', peerEndpoint(address)), token, {}))
  if (record.id !== id || record.restored_at === undefined) throw new Error('对端尚未确认恢复')
  return record
}

export async function sendPeerText(address: string, token: string, destination: string,
  messageId: string, senderId: string, senderName: string, text: string) {
  if (!peerNodeId.test(messageId)) throw new Error('发送文本时需要固定的消息 ID')
  const message = peerText({ id: messageId, sender: { id: senderId, display_name: senderName }, text }, destination)
  const peer = await inspectPeer(address, token, destination)
  if (!peer.capabilities.includes('messages')) throw new Error('对端未声明节点文本收件能力')
  const receipt = await callPeer(new URL('messages', peerEndpoint(address)), token, message)
  if (receipt.id !== message.id || receipt.kind !== 'text' || receipt.status !== 'received' || receipt.text !== message.text) {
    throw new Error('对端尚未确认收件；核对接收方后可用原消息 ID 重试')
  }
  return { id: receipt.id, destination: peer.id, status: 'received' }
}

export async function sendPeerFileContents(address: string, token: string, destination: string,
  source: { id: string; sender: { id: string; display_name: string }; name: string; size: number; sha256: string; text?: string },
  chunks: () => AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
  const file = peerFile(source, destination)
  const peer = await inspectPeer(address, token, destination)
  if (!peer.capabilities.includes('files')) throw new Error('对端未声明节点文件收件能力')
  const { id, size } = file
  const endpoint = peerEndpoint(address)
  const verified = (row: Record<string, unknown>) =>
    row.id === id && row.kind === 'file' && row.file_name === file.name && row.file_size === size && row.sha256 === file.sha256
  const offered = await callPeer(new URL('transfers', endpoint), token, file)
  if (!verified(offered) || (offered.status !== 'receiving' && offered.status !== 'received')) {
    throw new Error('对端未确认文件传输元数据')
  }
  if (offered.status === 'receiving') {
    let offset = 0
    for await (const data of chunks()) {
      if (data.length > size - offset) throw new Error('本机文件在发送时发生变化')
      const chunk = await callPeer(new URL(`transfers/${id}/chunks/${offset}`, endpoint), token, undefined, Buffer.from(data))
      if (chunk.ok !== true) throw new Error('对端未确认文件块')
      offset += data.length
    }
    if (offset !== size) throw new Error('本机文件在发送时发生变化')
    const receipt = await callPeer(new URL(`transfers/${id}/complete`, endpoint), token, {}, undefined, 120_000)
    if (!verified(receipt) || receipt.status !== 'received') throw new Error('对端尚未确认收件')
  }
  return { id, destination: peer.id, status: 'received', name: file.name, size, sha256: file.sha256 }
}

export async function sendPeerFile(address: string, token: string, destination: string,
  id: string, senderId: string, senderName: string, path: string, text = '') {
  if (!transferId.test(id)) throw new Error('发送文件时需要固定的 8–64 位字母或数字传输 ID')
  const local = await stat(path)
  if (!local.isFile() && !local.isDirectory()) throw new Error('需要可读取的本机文件或目录')
  let archive: PeerArchive | undefined
  if (local.isDirectory()) {
    const { PeerFileShare } = await import('./peer-file-share.ts')
    const directory = resolve(path)
    archive = await new PeerFileShare([directory]).buildArchive(directory)
  }
  const handle = archive?.handle ?? await open(path, 'r')
  try {
    let { size, sha256 } = archive ?? { size: 0, sha256: '' }
    if (!archive) {
      const info = await handle.stat()
      if (!info.isFile() || !Number.isSafeInteger(info.size)) throw new Error('需要可读取的本机文件')
      const hash = createHash('sha256')
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        hash.update(chunk)
        size += chunk.length
      }
      if (size !== info.size) throw new Error('本机文件在计算校验值时发生变化')
      sha256 = hash.digest('hex')
    }
    const name = archive ? archive.name + '.zip' : path
    return await sendPeerFileContents(address, token, destination,
      { id, sender: { id: senderId, display_name: senderName }, name, size, sha256, text },
      () => handle.createReadStream({ start: 0, autoClose: false, highWaterMark: peerUploadChunkBytes }))
  } finally { await handle.close() }
}

export async function peerFileContents(address: string, token: string, expectedId: string, remote: string, signal?: AbortSignal) {
  if (!remote.trim() || remote.includes('\0')) throw new Error('请填写对端文件路径')
  const peer = await inspectPeer(address, token, expectedId)
  if (!peer.capabilities.includes('files')) throw new Error('对端未声明节点文件能力')
  const endpoint = peerEndpoint(address)
  const info = new URL('files/stat', endpoint)
  info.search = new URLSearchParams({ path: remote, hash: '1' }).toString()
  let metadata = await callPeer(info, token, undefined, undefined, 120_000, maxBody, signal)
  const directory = metadata.is_dir
  if (typeof directory !== 'boolean') throw new Error('对端节点文件类型无效')
  if (directory) metadata = await callPeer(new URL('files/pack', endpoint), token, { path: remote },
    undefined, 1_800_000, maxBody, signal)
  const { path, name, size, sha256 } = metadata
  if (metadata.is_dir !== directory || typeof path !== 'string' || !path || path.includes('\0') ||
    typeof name !== 'string' || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 ||
    typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) throw new Error('对端节点文件校验信息无效')

  const file = { path, size }
  const digest = sha256.toLowerCase()
  async function* chunks() {
    const hash = createHash('sha256')
    const octets = 'application/octet-stream'
    const read = new URL('files/read', endpoint)
    for (let offset = 0; offset < file.size;) {
      const length = Math.min(4 * 1024 * 1024, file.size - offset)
      read.search = new URLSearchParams({ path: file.path, offset: String(offset), length: String(length) }).toString()
      const data = await responseBytes(await peerResponse(read, token, { accept: octets, timeoutMs: 120_000, signal }), octets, length)
      if (data.length !== length) throw new Error('对端节点返回的文件块长度不符')
      hash.update(data)
      yield data
      offset += length
    }
    if (hash.digest('hex') !== digest) throw new Error('校验失败：收到的内容与对端不一致')
  }
  return { proof: { source: peer.id, status: 'received', name: peerFileName(name) + (directory ? '.zip' : ''), size, sha256: digest }, chunks }
}

export async function fetchPeerFile(address: string, token: string, expectedId: string, remote: string, destination: string) {
  const source = await peerFileContents(address, token, expectedId, remote)
  const output = resolve(destination)
  const parent = await realpath(dirname(output))
  const target = join(parent, basename(output))
  if (await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error })) throw new Error('目标文件已存在')
  const temporary = join(parent, '.' + randomUUID() + '.part')
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try {
      for await (const data of source.chunks()) await handle.writeFile(data)
      await handle.sync()
    } finally { await handle.close() }
    // Commit the verified file without replacing an existing destination.
    await link(temporary, target)
  } finally { await unlink(temporary) }
  return source.proof
}
