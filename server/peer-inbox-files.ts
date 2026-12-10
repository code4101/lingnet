import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, resolve } from 'node:path'
import { ServiceError } from './service-error.ts'

function code(error: unknown) { return (error as NodeJS.ErrnoException)?.code }

export function receiveDirectoryPath(value: string) {
  const path = value === '~' ? homedir() : /^~[\\/]/.test(value) ? join(homedir(), value.slice(2)) : value
  if (!isAbsolute(path) || (process.platform === 'win32' && (/^\\\\[?.]\\/.test(path) || parse(path).root === '\\'))) {
    throw new ServiceError(422, '请填写本机绝对收件目录')
  }
  return resolve(path)
}

export function receiveDirectory(value: string, requireCanonical = false) {
  const path = receiveDirectoryPath(value)
  try {
    mkdirSync(path, { recursive: true })
    const actual = realpathSync.native(path)
    if (requireCanonical && !samePath(path, actual)) throw new Error('收件目录已改变')
    return actual
  } catch { throw new ServiceError(422, '本机收件目录不可用') }
}

function samePath(left: string, right: string) {
  const key = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
  return key(left) === key(right)
}

function unchanged(path: string) {
  if (!samePath(realpathSync.native(path), path) || !lstatSync(path).isDirectory()) throw new Error('收件目录已改变')
}

function stagePath(directory: string, slot: string) {
  unchanged(directory)
  const staging = join(directory, '.lingnet-incoming')
  mkdirSync(staging, { recursive: true, mode: 0o700 })
  unchanged(staging)
  return join(staging, slot)
}

export async function stageReceipt(directory: string, slot: string, size: number, chunks: Iterable<Uint8Array>) {
  const path = stagePath(directory, slot)
  const staged = lstatSync(path, { throwIfNoEntry: false })
  if (staged) {
    if (!staged.isFile() || staged.size !== size) throw new Error('收件暂存项已改变')
    return
  }
  const scratch = path + '-' + randomUUID()
  try {
    const file = await open(scratch, 'wx', 0o600)
    try {
      for (const chunk of chunks) await file.writeFile(chunk)
      await file.sync()
    } finally { await file.close() }
    try { linkSync(scratch, stagePath(directory, slot)) }
    catch (error) { if (code(error) !== 'EEXIST') throw error }
  } finally { remove(scratch) }
}

function remove(path: string) {
  try { unlinkSync(path) } catch (error) { if (code(error) !== 'ENOENT') throw error }
}

export function removeReceiptStage(directory: string, slot: string) {
  if (!directory || !slot) return
  try { remove(stagePath(directory, slot)) } catch { /* A staged copy may remain if the directory was disconnected. */ }
}

export function publishReceipt(directory: string, slot: string, name: string) {
  const source = stagePath(directory, slot)
  const original = lstatSync(source, { bigint: true })
  if (!original.isFile()) throw new Error('收件暂存项已改变')
  const target = join(directory, name)
  try { linkSync(source, target) }
  catch (error) {
    if (code(error) !== 'EEXIST') throw error
    const existing = lstatSync(target, { bigint: true, throwIfNoEntry: false })
    return !!existing?.isFile() && original.dev === existing.dev && original.ino === existing.ino
  }
  return true
}

function fit(name: string, bytes: number) {
  let result = ''
  for (const character of name) {
    bytes -= Buffer.byteLength(character)
    if (bytes < 0) break
    result += character
  }
  return result
}

export function receiptFilename(filename: string, attempt: number) {
  const { name, ext } = parse(filename)
  const safe = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(filename) ? '_' + name : name
  const suffix = attempt ? ` (${attempt})` : ''
  const extension = fit(ext, 40)
  return fit(safe, 240 - Buffer.byteLength(extension + suffix)) + suffix + extension
}
