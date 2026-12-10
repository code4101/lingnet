import { lstat, mkdir, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { hostCommand } from './host-command.ts'
import { publishReceipt, receiptFilename, removeReceiptStage, stageReceipt } from './peer-inbox-files.ts'
import { ServiceError } from './service-error.ts'

export function desktopReveal(command: string | undefined) {
  const launch = hostCommand(command, '桌面文件管理命令')
  if (!launch) return undefined
  return async (path: string) => {
    const code = await launch(path)
    if (code === 0) return { ok: true as const }
    if (code === 2) throw new ServiceError(409, '本机桌面正在使用，请稍后重试')
    if (code === 4) throw new ServiceError(404, '文件或目录已移动或不可访问')
    throw new ServiceError(503, '本机文件管理器暂不可用')
  }
}

async function canonicalPath(path: string) {
  const info = await lstat(path).catch(() => undefined)
  const actual = await realpath(path).catch(() => undefined)
  const key = (value: string) => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value)
  if ((!info?.isFile() && !info?.isDirectory()) || !actual || key(path) !== key(actual)) {
    throw new ServiceError(404, '文件或目录已移动或不可访问')
  }
  return actual
}

export async function revealTransferPath(root: string, id: string, file: {
  location?: string; name: string; size: number; chunks: Iterable<Uint8Array>
}) {
  if (file.location) return canonicalPath(file.location)
  // Files without an original on disk come from the transfer's immutable download bytes.
  const directory = join(root, 'peer-revealed', id)
  const name = receiptFilename(file.name, 0)
  await mkdir(directory, { recursive: true })
  await canonicalPath(directory)
  const target = join(directory, name)
  const current = await lstat(target).catch(() => undefined)
  if (current) {
    if (!current.isFile() || current.size !== file.size) throw new ServiceError(409, '文件管理器中的原副本已变化')
    return canonicalPath(target)
  }
  const slot = 'revealed'
  await stageReceipt(directory, slot, file.size, file.chunks)
  if (!publishReceipt(directory, slot, name)) throw new ServiceError(409, '文件管理器中的原副本已变化')
  removeReceiptStage(directory, slot)
  return canonicalPath(target)
}
