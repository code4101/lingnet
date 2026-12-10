/** 两条正交偏好：自主决定方案的范围、规划工作的深度。五档各有完整行为指令；默认不附加。 */
export type TurnStyle = { autonomy: number; planning: number; mode?: 'default' | 'discuss' }
export const defaultTurnStyle = (): TurnStyle => ({ autonomy: .5, planning: .5, mode: 'default' })
export const turnModes = [
  { value: 'default', label: '默认', description: '按提问执行，遵守所选自主程度与规划深度。' },
  { value: 'discuss', label: '分析探讨', description: '先厘清目标与方案，暂不实施；仍可自主分析和规划。' },
] as const
export function styleBand(value: number): number {
  return Math.round((Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : .5) * 4)
}
/** 旧只读偏好迁移为探讨模式，不能因升级变成可执行；旧表达偏好不混入任务自主性。 */
export function normalizeTurnStyle(value: unknown): TurnStyle {
  const s = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const number = (key: string) => typeof s[key] === 'number' && Number.isFinite(s[key]) ? s[key] as number : .5
  const legacy = typeof s.autonomy !== 'number'
  const autonomy = legacy ? (number('latitude') !== .5 ? number('latitude') : number('action')) : number('autonomy')
  return { autonomy: styleBand(autonomy) / 4, planning: styleBand(number('planning')) / 4,
    mode: s.mode === 'discuss' || (legacy && number('action') < .5) ? 'discuss' : 'default' }
}
export const styleAxes = [
  { key: 'autonomy', label: '自主程度', low: '严格执行', high: '目标驱动', help: '决定多大范围内自主理解意图、选择或改进方案；是否实际实施由提问和模式决定。所有档位都遵守明确约束和权限。',
    levels: [
      { label: '严格执行', prompt: '按用户明确给出的目标、方案和范围执行，只做完成要求所必需的修改与验证；不自行替换方案或增加需求。遇到无法按要求完成的矛盾或缺失信息，指出具体阻碍再询问。', discuss: '围绕用户明确提出的问题和方案分析；不自行替换目标或增加需求，发现矛盾时指出具体问题。' },
      { label: '贴合原案', prompt: '沿用用户给出的方向，自行补齐必要的实现细节并完成验证。可处理直接相关的小问题；较大的替代方案先说明收益，待用户选择后再实施。', discuss: '沿用用户方向，自行补齐理解所需的背景和细节；较大的替代方案作为备选交由用户选择。' },
      { label: '默认', prompt: '', discuss: '' },
      { label: '主动改进', prompt: '先结合上下文确认要达成的结果，区分真实目标与用户暂定的实现办法。在明确约束内自主选择更合适的方案，处理直接相关的原因，实际实施并验证结果；只对影响结果且无法合理推断的关键问题询问，不为常规实现细节反复停下。', discuss: '主动辨别实际目标与暂定方案，补充相关背景，比较有实际收益的替代方案并给出推荐；关键意图不明时提出少量有针对性的问题，暂不实施。' },
      { label: '目标驱动', prompt: '以用户希望达成的结果组织工作。先检查字面方案是否真正解决问题，结合已有证据推断需求，明确关键假设；必要时探索更有创造性或整体更优的办法，比较收益、成本与风险后选择。对已授权且可逆的工作自主推进到实施、验证和交付，不停留在建议。新目标、明显扩大范围或不可逆操作仍需用户明确授权，不把推断当作用户已确认的事实。', discuss: '围绕期望结果梳理真实需求和关键假设，审视字面方案，探索并比较更有创造性或整体更优的办法；区分证据、推断与待确认事项，给出推荐和下一步决策，暂不实施。' },
    ] },
  { key: 'planning', label: '规划深度', low: '直接处理', high: '深度规划', help: '决定需求拆解、依赖检查、方案比较和验收设计的深度，独立于自主程度；不要求输出内部推理，也不改变模型思考参数。',
    levels: [
      { label: '直接处理', prompt: '直接处理当前清楚的局部问题，不另写规划；只检查必要前提并做与改动相称的验证。发现关键依赖或阻碍时再补充说明。' },
      { label: '简要梳理', prompt: '先快速检查目标、相关入口和主要依赖，必要时用一两句话说明做法，再处理问题；只展开会影响当前结果的分支。' },
      { label: '默认', prompt: '' },
      { label: '分步规划', prompt: '先明确目标、约束和验收标准，梳理主要依赖，将工作拆成可独立核验的步骤；按依赖安排顺序，在关键节点检查结果并据此调整后续安排。向用户只展示简要计划与关键取舍。' },
      { label: '深度规划', prompt: '先核对需求边界、现状证据、未知条件和验收标准，辨别症状与根因；对影响结果的关键决策比较可行方案，检查跨模块依赖、失败路径与风险，形成分阶段安排和对应验证办法。新证据出现时更新计划，简单任务仍按实际复杂度控制规模；仅说明必要的结论、依据和取舍，不要求展示内部逐步推理。' },
    ] },
] as const
export function turnStylePrompt(input: TurnStyle): string {
  const style = normalizeTurnStyle(input)
  const lines: string[] = styleAxes.flatMap(axis => {
    const level = axis.levels[styleBand(style[axis.key])]
    const prompt = style.mode === 'discuss' && 'discuss' in level ? level.discuss : level.prompt
    return prompt ? [`${axis.label}（${level.label}）：${prompt}`] : []
  })
  if (style.mode === 'discuss') lines.push('模式：分析探讨。先用简短的话复述你理解的目标，区分已知事实、假设和待决问题；针对影响方向的关键不确定点，每次只问 1–3 个问题，避免一次罗列所有疑问。问题可给 2–3 个清晰选项并说明取舍，每题必须允许“自定义回答”，允许混合选择或修正问题前提；不要把建议选项当成用户的答案。已有足够信息时直接给分析，不为提问而提问。优先使用当前 harness 可用的交互提问工具；工具不可用时在正文列出问题与选项，让用户自由回复。给出阶段性结论与下一步待决定事项后等待用户回应。本条仅作探讨，可做必要只读调查；即使其他强度提示包含执行措辞，也只用于讨论，不修改文件、不启动实施、不部署。')
  return lines.length ? `【本条偏好】\n${lines.join('；')}` : ''
}
export function styleQuestion(text: string, style: TurnStyle): string {
  const prompt = turnStylePrompt(style)
  return prompt ? `${text}${text ? '\n\n' : ''}${prompt}` : text
}
