import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, readdir, unlink, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ZipFile } from 'yazl'
import { peerFileName } from './peer-file.ts'

export type PeerArchive = { handle: FileHandle; name: string; size: number; sha256: string; mtime: number }

export async function buildPeerArchive(root: string, openEntry: (path: string) => Promise<FileHandle>,
  listDirectory = (path: string) => readdir(path, { withFileTypes: true })): Promise<PeerArchive> {
  const path = join(tmpdir(), 'lingnet-peer-archive-' + randomUUID())
  const handle = await open(path, 'wx+', 0o600)
  let unnamed = false
  try {
    // Keep the spool accessible through its handle only, including on Windows.
    await unlink(path)
    unnamed = true
    const zip = new ZipFile()
    const output = zip.outputStream as Readable
    let active: Readable | undefined
    zip.on('error', error => output.destroy(error))
    const written = pipeline(output, new Writable({
      write(chunk: Buffer, _encoding, done) { void handle.writeFile(chunk).then(() => done(), done) },
    }))
    const name = peerFileName(basename(root))

    async function addDirectory(directory: string, prefix: string) {
      const info = await lstat(directory)
      if (!info.isDirectory()) throw new Error('目录在打包时发生变化')
      zip.addEmptyDirectory(prefix, { mtime: info.mtime })
      const children = (await listDirectory(directory)).sort((a, b) => a.name.localeCompare(b.name))
      for (const child of children) {
        if (output.destroyed) return
        const entry = join(directory, child.name)
        const metadata = prefix + '/' + child.name
        if (child.isDirectory()) await addDirectory(entry, metadata)
        if (!child.isFile()) continue
        const info = await lstat(entry)
        if (!info.isFile()) throw new Error('文件在打包时发生变化')
        zip.addReadStreamLazy(metadata, { compressionLevel: 1, mtime: info.mtime, size: info.size }, done => {
          const stream = Readable.from((async function* () {
            const file = await openEntry(entry)
            try { yield* file.createReadStream({ autoClose: false }) }
            finally { await file.close() }
          })())
          active = stream
          stream.once('error', error => output.destroy(error))
          done(null, stream)
        })
      }
    }

    try {
      const added = addDirectory(root, name).then(() => { if (!output.destroyed) zip.end() })
      await Promise.all([written, added])
    } catch (error) {
      active?.destroy()
      output.destroy()
      await written.catch(() => {})
      throw error
    }

    const info = await handle.stat()
    if (!Number.isSafeInteger(info.size)) throw new Error('目录压缩包大小超出范围')
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) hash.update(chunk)
    return { handle, name, size: info.size, sha256: hash.digest('hex'), mtime: info.mtimeMs / 1000 }
  } catch (error) {
    await handle.close()
    if (!unnamed) await unlink(path)
    throw error
  }
}
