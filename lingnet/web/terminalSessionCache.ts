/** 页面内有界 LRU：切换会话立即恢复，后续从保存的字节游标增量读取。
 * 不写浏览器持久存储，登出/离开页面不留下对话副本；缓存淘汰不删除会话。
 */
export class TerminalSessionCache<T> {
  private entries = new Map<string, { value: T; weight: number }>()
  private weight = 0
  private maxEntries: number
  private maxWeight: number

  constructor(maxEntries = 8, maxWeight = 8_000_000) {
    this.maxEntries = maxEntries
    this.maxWeight = maxWeight
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: T, weight = 1) {
    this.delete(key)
    if (weight > this.maxWeight) return
    this.entries.set(key, { value, weight })
    this.weight += weight
    while (this.entries.size > this.maxEntries || this.weight > this.maxWeight) {
      this.delete(this.entries.keys().next().value!)
    }
  }

  delete(key: string) {
    const entry = this.entries.get(key)
    if (entry) this.weight -= entry.weight
    this.entries.delete(key)
  }
}
