import { useCallback, useEffect, useState } from 'react'
import { api } from './client.ts'
import { ToolPanel } from './tool-panel.tsx'
import { TerminalInput } from './TerminalInput.tsx'
import type { Session } from './domain.ts'
import type { TerminalScreenView } from './terminal-choice.ts'
import { terminalComposerScope } from './local-drafts.ts'

export function useTerminalScreen(session: Session | undefined, owner: string | undefined, enabled: boolean) {
  const ai = session?.ai, id = session?.id
  const scope = session && terminalComposerScope(session, owner)
  const [snapshot, setSnapshot] = useState<{ scope: string; view?: TerminalScreenView; error?: string }>()
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useEffect(() => {
    if (!enabled || !ai || !id || !scope) return
    const target = { ai, id }
    const key = scope
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function read() {
      try {
        if (document.visibilityState === 'visible') {
          const screen = await api.terminalScreen(target, controller.signal)
          if (!controller.signal.aborted) setSnapshot({ scope: key, view: screen })
        }
      } catch (error) {
        if (!controller.signal.aborted) setSnapshot({ scope: key, error: error instanceof Error ? error.message : '终端屏幕不可读取' })
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void read(), 3000)
      }
    }
    void read()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [ai, id, scope, enabled, revision])
  return { ...(enabled && snapshot?.scope === scope ? snapshot : undefined), refresh }
}

export function TerminalScreen({ session, owner, open, close, display }: {
  session: Session; owner?: string; open: boolean; close: () => void
  display: ReturnType<typeof useTerminalScreen>
}) {
  return <ToolPanel title="终端屏幕" bodyClassName="tools-content" close={close}>
      {display.error ? <p role="alert">{display.error}</p> : !display.view ? <p>正在读取终端屏幕</p>
        : <pre className="terminal-screen">{display.view.text || '终端屏幕为空'}</pre>}
      {session.terminalInput && <TerminalInput session={session} owner={owner} open={open} />}
  </ToolPanel>
}
