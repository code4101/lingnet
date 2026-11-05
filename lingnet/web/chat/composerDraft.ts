interface Storage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** 草稿按 AI / 会话落到本机；异步发送只能确认自己提交的那一版。 */
export class ComposerDraft {
  private key = ''
  private generation = 0
  private revision = 0
  text = ''

  private storage: Storage
  constructor(storage: Storage) { this.storage = storage }

  activate(ai: string, session: string | null) {
    this.key = `lingnet:chat:${ai}:draft:${session || 'new'}`
    this.generation++
    this.revision++
    try { this.text = this.storage.getItem(this.key) || '' } catch { this.text = '' }
    return this.text
  }

  update(text: string) {
    if (text === this.text) return
    this.text = text
    this.revision++
    this.persist()
  }

  /** 新会话分配 ID 时保留正在写的下一条草稿。 */
  move(ai: string, session: string) {
    try { this.storage.removeItem(this.key) } catch { /* 隐私模式 */ }
    this.key = `lingnet:chat:${ai}:draft:${session}`
    this.persist()
  }

  /**
   * 会话被接替（续流、换新）后：新会话自己还没写草稿，就把它接替的前几个会话里最近的那份草稿搬过来（旧的删掉）。
   * 返回搬过来的那个旧会话 id，没有为空。
   */
  inherit(ai: string, predecessors: string[]) {
    if (this.text) return ''
    for (const id of predecessors) {
      const key = `lingnet:chat:${ai}:draft:${id}`
      let text = ''
      try { text = this.storage.getItem(key) || '' } catch { /* 隐私模式 */ }
      if (!text) continue
      try { this.storage.removeItem(key) } catch { /* 隐私模式 */ }
      this.text = text
      this.revision++
      this.persist()
      return id
    }
    return ''
  }

  snapshot() { return { generation: this.generation, revision: this.revision } }
  isCurrent(snapshot: ReturnType<ComposerDraft['snapshot']>) { return snapshot.generation === this.generation }

  acknowledge(snapshot: ReturnType<ComposerDraft['snapshot']>) {
    if (!this.isCurrent(snapshot) || snapshot.revision !== this.revision) return false
    this.update('')
    return true
  }

  private persist() {
    try {
      if (this.text) this.storage.setItem(this.key, this.text)
      else this.storage.removeItem(this.key)
    } catch { /* 禁用存储时仍能正常发送 */ }
  }
}
