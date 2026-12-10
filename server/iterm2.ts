import { spawn } from 'node:child_process'

type Run = (executable: string, args: string[], input?: string, timeout?: number) => Promise<string>
export interface TerminalTab { id: string; title: string; position: number }
export interface TerminalDesktop {
  tabs(pids: number[]): Promise<Map<number, TerminalTab>>
  screen(tab: string): Promise<string>
  write(tab: string, pid: number, parts: string[], submit: boolean, current: () => boolean): Promise<boolean>
}

const script = `
on run argv
  set sep to ASCII character 9
  set tabRows to ""
  with timeout of 5 seconds
    tell application "iTerm2"
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            set tabId to unique id of s
            if (count of argv) is 1 then
              if tabId is item 1 of argv then return contents of s
            else
              set tabRows to tabRows & tabId & sep & (name of s) & linefeed
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end timeout
  if (count of argv) is 1 then error "iTerm2 tab missing" number -1728
  return tabRows
end run
`

const writeScript = `
on run argv
  set targetId to item 1 of argv
  with timeout of 16 seconds
    tell application "iTerm2"
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            if unique id of s is targetId then
              repeat with i from 3 to count of argv
                tell s to write text (item i of argv) newline no
                delay 0.4
              end repeat
              if item 2 of argv is "1" then tell s to write text (ASCII character 13) newline no
              return "ok"
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end timeout
  return "missing"
end run
`

function checkedTab(tab: string) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(tab)) throw new Error('iTerm2 标签无效')
  return tab
}

function run(executable: string, args: string[], input?: string, timeout = 8000) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(timeout), windowsHide: true })
    let output = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      if (output.length > 4 * 1024 * 1024) child.kill()
    })
    child.once('error', reject)
    child.once('close', code => {
      // A child may exit between the registry scan and ps, even if other PIDs survive.
      if ((code === 0 || (executable === '/bin/ps' && code === 1)) && output.length <= 4 * 1024 * 1024) resolve(output)
      else reject(new Error('iTerm2 当前不可读取'))
    })
    child.stdin.on('error', () => {}) // Process exit is reported above.
    child.stdin.end(input)
  })
}

function terminalIds(output: string, pids: number[]) {
  const result = new Map<number, string>()
  const allowed = new Set(pids)
  for (const line of output.split('\n')) {
    const pid = Number(line.match(/^\s*(\d+)\s/)?.[1])
    const id = line.match(/\sITERM_SESSION_ID=(?:[\w]+:)?([\da-f-]{36})(?=\s|$)/i)?.[1]
    if (id && allowed.has(pid)) result.set(pid, id.toLowerCase())
  }
  return result
}

export function iterm2(invoke: Run = run): TerminalDesktop {
  return {
    async tabs(pids) {
      const found = new Map<number, TerminalTab>()
      if (!pids.length) return found
      const ids = terminalIds(await invoke('/bin/ps', ['-E', '-o', 'pid=,command=', '-p', pids.join(',')]), pids)
      if (!ids.size) return found
      const output = await invoke('/usr/bin/osascript', ['-'], script)
      const tabs = new Map<string, TerminalTab>()
      for (const [position, line] of output.split('\n').entries()) {
        const split = line.indexOf('\t')
        if (split < 0) continue
        const id = line.slice(0, split).trim().toLowerCase()
        const title = line.slice(split + 1).trim().replace(/\s*\(claude\)\s*$/, '').replace(/^[^\p{L}\p{N}_\s]+\s+/u, '')
        tabs.set(id, { id, title, position })
      }
      for (const [pid, id] of ids) {
        const tab = tabs.get(id)
        if (tab) found.set(pid, tab)
      }
      return found
    },
    async screen(tab) {
      const output = await invoke('/usr/bin/osascript', ['-', checkedTab(tab)], script)
      const lines = output.split(/\r?\n/)
      while (lines.length && !lines.at(-1)?.trim()) lines.pop()
      return lines.slice(-80).join('\n')
    },
    async write(tab, pid, parts, submit, current) {
      const stat = await invoke('/bin/ps', ['-o', 'stat=', '-p', String(pid)]).catch(() => '')
      if (!stat.trim().includes('+') || !current()) return false
      const output = (await invoke('/usr/bin/osascript', ['-', checkedTab(tab), submit ? '1' : '0', ...parts], writeScript, 20_000)).trim()
      if (output === 'ok') return true
      if (output === 'missing') return false
      throw new Error('iTerm2 返回的输入结果未知')
    },
  }
}
