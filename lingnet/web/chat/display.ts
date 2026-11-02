/** 页面上的消息条目。ts：发送或完成时间（毫秒），悬停时显示。 */
export type DisplayItem =
  // mid：消息 id（来自会话记录），有它才能标注反馈；images：随这条消息发的图片，按文中 [Image #n] 的出现顺序对应。
  | { key: string; kind: 'user'; text: string; ts?: number; mid?: string; images?: string[] }
  | { key: string; kind: 'error'; text: string }
  // live：正在逐字输出，结束时就地替换为完整内容（不删除重建，避免插件改动 DOM 后内容丢失）；usage：本轮轮数与费用。
  | { key: string; kind: 'text'; text: string; live?: boolean; ts?: number; usage?: string; mid?: string }
  // startedAt：开始等待思考的时间，思考中计时；base：接续上一段思考时之前几段的文字。
  | { key: string; kind: 'thinking'; text: string; live?: boolean; startedAt?: number; base?: string }
  | { key: string; kind: 'tool'; id: string; name: string; input: Record<string, unknown>; result?: { content: string; is_error: boolean } }
  | { key: string; kind: 'result'; text: string; error: boolean }
  // 找不到所属提问的图片（只发了图）单独成条。
  | { key: string; kind: 'image'; src: string }
