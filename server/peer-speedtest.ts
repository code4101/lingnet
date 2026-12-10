import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ServiceError } from './service-error.ts'

const maxBytes = 16 * 1024 * 1024
let sample: Buffer | undefined

export async function servePeerSpeedTest(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (req.method === 'GET') {
    const requested = url.searchParams.get('bytes') ?? '0'
    if (!/^\d+$/.test(requested)) throw new ServiceError(422, '测速字节数无效')
    const size = Math.min(Number(requested), maxBytes)
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size,
      'Cache-Control': 'no-store', 'Content-Encoding': 'identity' })
    res.end(size ? (sample ??= randomBytes(maxBytes)).subarray(0, size) : undefined)
    return
  }
  if (req.method !== 'POST') throw new ServiceError(405, '测速接口仅允许 GET 和 POST')
  let bytes = 0
  for await (const chunk of req) bytes += Buffer.byteLength(chunk)
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify({ bytes }))
}
