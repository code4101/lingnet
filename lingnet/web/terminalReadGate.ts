/** 同一会话只允许一个增量读取在途；切换会话后，旧响应不能追加到新列表。
 * 用请求身份区分 A→B→A，不能仅比较会话 ID，也不能按消息文字去重。
 */
export class TerminalReadGate {
  private target = ''
  private active: { target: string } | null = null
  private revision = 0

  get generation() { return this.revision }

  begin(target: string) {
    if (this.target !== target) {
      this.reset()
      this.target = target
    }
    if (this.active) return null
    return this.active = { target }
  }

  isCurrent(ticket: { target: string }, selected: string) {
    return this.active === ticket && this.target === selected && ticket.target === selected
  }

  finish(ticket: { target: string }) {
    if (this.active !== ticket) return false
    this.active = null
    return true
  }

  reset() {
    this.target = ''
    this.active = null
    this.revision++
  }
}
