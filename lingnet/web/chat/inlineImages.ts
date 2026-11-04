import { reactive } from 'vue'

/** 会话记录里内嵌的大图，消息列表接口只给占位（公网带宽窄，不随整页下发）；显示时才单独取原图字节。
 *  占位串放在条目的 src / images 里照常流转，渲染前用 inlineSrc 换成真实地址，取回后自动刷新。 */
const PREFIX = 'lingnet-inline:'
const urls = reactive(new Map<string, string>())
const loaders = new Map<string, () => Promise<Blob>>()
const started = new Set<string>()

export function inlinePlaceholder(key: string, load: () => Promise<Blob>) {
  const src = PREFIX + key
  loaders.set(src, load)
  return src
}

/** 普通地址原样返回；占位串返回已取回的地址，没取回就开始取、先返回空串。 */
export function inlineSrc(src: string) {
  if (!src.startsWith(PREFIX)) return src
  const url = urls.get(src)
  if (url) return url
  const load = loaders.get(src)
  if (load && !started.has(src)) {
    started.add(src)
    load().then(blob => { urls.set(src, URL.createObjectURL(blob)) })
      .catch(error => { started.delete(src); console.warn('取回图片失败', error) })
  }
  return ''
}
