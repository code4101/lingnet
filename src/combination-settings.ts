import type { RuntimeSupplier } from './domain.ts'

export interface CombinationPolicy {
  model: string
  routes: Record<string, string[]>
}

export interface CombinationSettings {
  revision: string
  policy: CombinationPolicy
  suppliers: RuntimeSupplier[]
}
