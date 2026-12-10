export type TerminalState = 'idle' | 'running' | 'waiting' | 'shell'
export interface TerminalChoice {
  question: string
  options: { key: string; label: string; selected: boolean }[]
}
export interface TerminalScreenView {
  text: string
  state?: TerminalState
  choice?: TerminalChoice & { token: string }
}

/** Read the last numbered menu from the visible footer of a waiting terminal. */
export function parseTerminalChoice(screen: string): TerminalChoice | undefined {
  const lines = screen.split('\n').slice(-40).map(line => line.replace(/^[\s│┃|]+|[\s│┃|]+$/g, ''))
  const item = /^(❯\s*)?([1-9])\.\s+(\S.*)$/
  const first = lines.findLastIndex(line => item.exec(line)?.[2] === '1')
  if (first < 0) return

  const options: TerminalChoice['options'] = []
  for (const line of lines.slice(first)) {
    if (!line) continue
    const match = item.exec(line)
    if (!match || Number(match[2]) !== options.length + 1) break
    options.push({ key: match[2]!, label: match[3]!.trim(), selected: !!match[1] })
  }
  if (options.length < 2 && !options[0]?.selected) return

  const question: string[] = []
  for (let i = first - 1; i >= 0 && question.length < 4; i--) {
    const line = lines[i]!
    if (/^[─━═╌┄╭╮╰╯\-—]+$/.test(line)) break
    if (line) question.unshift(line)
  }
  return { question: question.join('\n'), options }
}
