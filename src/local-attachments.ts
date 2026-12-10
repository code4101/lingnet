import type { Attachment } from './domain.ts'

/**
 * 本浏览器刚发出去的附件。排队行显示的是服务器附件记录，同一份内容其实还在本页内存里，
 * 预览直接用它，不必为了自己发的图再回源下载；换设备或刷新后缓存为空，才走服务器地址。
 */
const cache = new Map<string, File>()
const maxEntries = 24
const maxBytes = 64 * 1024 * 1024
let bytes = 0

const signature = (file: Pick<Attachment, 'name' | 'type' | 'size'>) => `${file.name}\u0000${file.type}\u0000${file.size}`

export function rememberLocalAttachments(files: Iterable<File>) {
  for (const file of files) {
    const key = signature(file)
    const previous = cache.get(key)
    if (previous) {
      cache.delete(key)
      bytes -= previous.size
    }
    cache.set(key, file)
    bytes += file.size
    while (cache.size > maxEntries || bytes > maxBytes) {
      const oldest = cache.keys().next()
      if (oldest.done) break
      bytes -= cache.get(oldest.value)!.size
      cache.delete(oldest.value)
    }
  }
}

export function localAttachment(file: Attachment) {
  return cache.get(signature(file))
}
