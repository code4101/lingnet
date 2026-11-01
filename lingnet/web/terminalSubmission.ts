/** 一次草稿提交的身份：在途时拒绝重复；失败后重试沿用 ID，成功后才允许新提交。
 * 不按文字全局去重：用户成功发送后再次输入相同内容，是另一次明确的提交。
 */
export class TerminalSubmission {
  private pending: { fingerprint: string; requestId: string } | null = null
  private active: { requestId: string } | null = null

  begin(target: string, parts: unknown) {
    if (this.active) return null
    const fingerprint = JSON.stringify([target, parts])
    if (this.pending?.fingerprint !== fingerprint) {
      this.pending = { fingerprint, requestId: crypto.randomUUID() }
    }
    this.active = this.pending
    return this.active
  }

  /** 用户看过终端、确认上次没发出去后选择重发：换一个新的提交编号。 */
  renew() {
    if (this.active) return
    this.pending = null
  }

  finish(attempt: { requestId: string }, success: boolean) {
    if (this.active !== attempt) return
    this.active = null
    if (success) this.pending = null
  }
}
