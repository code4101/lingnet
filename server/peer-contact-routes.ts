import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PeerDirectory } from './peer-directory.ts'
import type { PeerMessages } from './peer-messages.ts'
import type { RouteModule } from './plugin.ts'

/** 节点联系动作；通讯录授权门已由内核判断，设备与配对配置不在此模块。 */
export interface PeerContactRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  directory: PeerDirectory
  nodeName: string
  messages: PeerMessages
  jsonBody(req: IncomingMessage): Promise<any>
  send(res: ServerResponse, status: number, data: unknown): void
}

export const peerContactRoutes: RouteModule<PeerContactRouteContext> = {
  id: 'peer-contacts',
  async handle({ req, res, method, names, directory, nodeName, messages, jsonBody, send }) {
    const id = names[2]
    const action = names[3]
    if (!id || names.length !== 4 || method !== 'POST') return false
    if (action === 'check') {
      send(res, 200, await directory.check(id))
      return true
    }
    if (action === 'messages') {
      send(res, 200, await directory.sendText(id, await jsonBody(req), nodeName, messages))
      return true
    }
    if (action === 'speedtest') {
      const stop = new AbortController()
      res.once('close', () => stop.abort())
      send(res, 200, await directory.speedTest(id, stop.signal))
      return true
    }
    return false
  },
}
