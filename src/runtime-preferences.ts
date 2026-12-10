import type { RuntimeModels } from './domain.ts'
import { effortLevels } from './runtime-efforts.ts'
import { canonicalModel } from './model-identity.ts'

export interface RuntimeChoice {
  supplier: string | null
  model: string | null
  effort: string | null
}

export interface RuntimePreferences {
  supplier: string | null
  suppliers: Record<string, { model: string; efforts: Record<string, string> }>
}

export function preferredRuntimeChoice(preferences: RuntimePreferences | undefined, supplier: string | null,
  catalog: RuntimeModels | undefined, model: string | null, restoreModel = false): RuntimeChoice {
  const choice = preferences && Object.hasOwn(preferences.suppliers, supplier ?? '')
    ? preferences.suppliers[supplier ?? ''] : undefined
  if (restoreModel && choice) model = choice.model ? offeredModel(catalog, choice.model) ?? model : null
  const efforts = choice?.efforts
  const key = model ?? ''
  const savedKey = efforts && (Object.hasOwn(efforts, key) ? key : model
    ? Object.keys(efforts).find(id => id && canonicalModel(id) === canonicalModel(model)) : undefined)
  const effort = savedKey === undefined ? undefined : efforts?.[savedKey]
  return { supplier, model, effort: effort && effortLevels(catalog, model).includes(effort) ? effort : null }
}

export function offeredModel(catalog: RuntimeModels | undefined, model: string) {
  if (catalog?.models.includes(model)) return model
  const identity = canonicalModel(model)
  return catalog?.models.find(option => canonicalModel(option) === identity)
}

export const emptyRuntimePreferences: RuntimePreferences = { supplier: null, suppliers: {} }
