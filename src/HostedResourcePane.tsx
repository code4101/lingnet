import { lazy, Suspense, useCallback, useLayoutEffect, useState } from 'react'
import loadDockResource, { type DockedResourceProps } from 'virtual:codeyun-lingnet-dock-resource'
import { moveDockContent } from './SessionWorkbench.tsx'
import { ToolPanel } from './tool-panel.tsx'
import { hostedResource, hostedResourceToolIds, sessionTools, type HostedResourceTool } from './session-tools.ts'

const Resource = loadDockResource && lazy(loadDockResource)
export const canDockHostedResources = !!Resource
/** 资源绑定来自工具目录；资源面板只消费，不再重复声明身份。 */
export const resourceTools = hostedResourceToolIds
export type ResourceTool = HostedResourceTool
export const resourceTitle = (tool: ResourceTool) => sessionTools[tool].title

export function HostedResourcePane({ tool, session, compact, visible, active, detailTarget, outlineTarget, register, focus, close }: {
  tool: ResourceTool; session: DockedResourceProps['session']; compact: boolean; visible: boolean; active: boolean
  detailTarget: HTMLElement | null; outlineTarget: HTMLElement | null
  register(tool: ResourceTool, handler?: () => boolean): void; focus(): void; close(): void
}) {
  const resource = hostedResource(tool)
  const title = sessionTools[tool].title
  const [mobileDetail, setMobileDetail] = useState<HTMLDivElement | null>(null)
  const [mobileOutline, setMobileOutline] = useState<HTMLDivElement | null>(null)
  const [file] = useState(() => Object.assign(document.createElement('div'), { className: 'dock-resource-file' }))
  const destination = compact ? mobileDetail : detailTarget
  useLayoutEffect(() => () => { file.remove() }, [file])
  useLayoutEffect(() => { if (destination) moveDockContent(file, destination) }, [destination, file])
  useLayoutEffect(() => { file.hidden = !active }, [active, file])
  const registerLeave = useCallback((handler?: () => boolean) => register(tool, handler), [register, tool])
  return <ToolPanel title={title} className="tools dock-resource" close={close}
    onFocusCapture={focus} onPointerDownCapture={focus}>
    <div className="dock-resource-body" data-compact={compact}>
      <div className="dock-resource-catalog">
        {Resource && <Suspense fallback={<p role="status">正在加载文档工具…</p>}>
          <Resource session={session} resource={resource} visible={visible} active={active}
            detailTarget={file} outlineTarget={compact ? mobileOutline : outlineTarget}
            registerLeave={registerLeave} />
        </Suspense>}
      </div>
      <div className="dock-resource-mobile" hidden={!compact}>
        <details><summary>文档目录</summary><div ref={setMobileOutline} /></details>
        <div className="dock-resource-target" ref={setMobileDetail} />
      </div>
    </div>
  </ToolPanel>
}
