const maximumRecordBytes = 32 * 1024 * 1024

/** Decode complete UTF-8 NDJSON records across arbitrary network chunk boundaries. */
export async function* taskExportRows(stream: ReadableStream<Uint8Array>, label = '旧版节点任务快照',
  recordByteLimit = maximumRecordBytes) {
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  const parts: Uint8Array[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      let start = 0
      while (start < value.byteLength) {
        const newline = value.indexOf(10, start)
        const end = newline < 0 ? value.byteLength : newline
        const part = value.subarray(start, end)
        if (part.byteLength) parts.push(part)
        bytes += part.byteLength
        if (bytes > recordByteLimit) throw new Error(label + '单条记录过大')
        if (newline < 0) break
        let row: unknown
        try { row = JSON.parse(decoder.decode(Buffer.concat(parts, bytes))) }
        catch { throw new Error(label + '包含无效的 JSON 行') }
        yield row
        parts.length = 0
        bytes = 0
        start = end + 1
      }
    }
    if (bytes) throw new Error(label + '末行未完整读取')
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
