import type { IncomingHttpHeaders } from 'node:http'
import type { Harness } from '../src/domain.ts'
import type { RuntimePreferences } from '../src/runtime-preferences.ts'
import { validEffort, validModelId } from './runtime-model.ts'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function legacyRuntimePreferences(value: unknown, supplierFor: (resource: string) => string | null | undefined): RuntimePreferences | undefined {
  if (!record(value) || !record(value.resources) || (value.resource !== null && typeof value.resource !== 'string')) return
  const suppliers = new Map<string, RuntimePreferences['suppliers'][string]>()
  for (const [resource, choice] of Object.entries(value.resources)) {
    if (!record(choice) || !(choice.model === '' || validModelId(choice.model)) || !record(choice.efforts)) continue
    const supplier = supplierFor(resource)
    if (supplier === undefined) continue
    const efforts = Object.fromEntries(Object.entries(choice.efforts).filter(([model, effort]) =>
      (model === '' || validModelId(model)) && (effort === '' || validEffort(effort)))) as Record<string, string>
    suppliers.set(supplier ?? '', { model: choice.model, efforts })
  }
  const last = value.resource === null ? undefined : supplierFor(value.resource)
  const supplier = last !== undefined && suppliers.has(last ?? '') ? last ?? '' : null
  return { supplier, suppliers: Object.fromEntries(suppliers) }
}

export async function readLegacyRuntimePreferences(host: string, ai: Harness, credentials: IncomingHttpHeaders,
  supplierFor: (resource: string) => string | null | undefined): Promise<RuntimePreferences | undefined> {
  const url = new URL(`/api/lingnet/admin/chat/${ai}/model-preferences`, host)
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) return
  const headers = new Headers()
  if (credentials.authorization) headers.set('authorization', credentials.authorization)
  if (credentials.cookie) headers.set('cookie', credentials.cookie)
  try {
    const response = await fetch(url, { headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(1500) })
    if (response.ok) return legacyRuntimePreferences(await response.json(), supplierFor)
    await response.body?.cancel()
  } catch { /* Native choices remain usable if the previous service is unavailable. */ }
}

export function mergeRuntimePreferences(current: RuntimePreferences, legacy: RuntimePreferences): RuntimePreferences {
  return { supplier: current.supplier ?? legacy.supplier,
    suppliers: Object.fromEntries([...new Set([...Object.keys(legacy.suppliers), ...Object.keys(current.suppliers)])].map(supplier => {
      const old = Object.hasOwn(legacy.suppliers, supplier) ? legacy.suppliers[supplier] : undefined
      const fresh = Object.hasOwn(current.suppliers, supplier) ? current.suppliers[supplier] : undefined
      return [supplier, { model: fresh?.model ?? old?.model ?? '', efforts: { ...old?.efforts, ...fresh?.efforts } }]
    })) }
}
