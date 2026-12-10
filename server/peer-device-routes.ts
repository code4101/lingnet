import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PeerDevice } from './peer-device.ts'
import type { RouteModule } from './plugin.ts'

type PeerDeviceConfigure = Parameters<PeerDevice['save']>[1]

/** 本机设备配置、重启与 token 轮换；通讯录授权门已由内核判断。 */
export interface PeerDeviceRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  device?: PeerDevice
  availableDevice(currentWrite?: number): PeerDeviceConfigure
  currentSharedFiles(): void
  managedRestart: boolean
  requestServiceRestart(data: unknown): number
  jsonBody(req: IncomingMessage): Promise<any>
  send(res: ServerResponse, status: number, data: unknown): void
}

export const peerDeviceRoutes: RouteModule<PeerDeviceRouteContext> = {
  id: 'peer-device',
  async handle({ req, res, method, names, device, availableDevice, currentSharedFiles, managedRestart, requestServiceRestart, jsonBody, send }) {
    const id = names[2]
    const action = names[3]
    if (id !== 'device' || !device) return false
    if (names.length === 3 && method === 'PUT') {
      const updated = device.save(await jsonBody(req), availableDevice())
      currentSharedFiles()
      send(res, 200, updated)
      return true
    }
    if (action === 'restart' && names.length === 4 && method === 'POST' && managedRestart) {
      send(res, requestServiceRestart(await jsonBody(req)), device.view(availableDevice(1)))
      return true
    }
    if (action === 'token' && names.length === 4 && method === 'GET') {
      send(res, 200, { token: device.token })
      return true
    }
    if (action === 'token' && names.length === 4 && method === 'POST') {
      send(res, 200, device.rotate(await jsonBody(req), availableDevice()))
      return true
    }
    return false
  },
}
