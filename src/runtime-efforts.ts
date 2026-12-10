import type { RuntimeModels } from './domain.ts'

export function modelEfforts(catalog: RuntimeModels | undefined, model?: string | null) {
  const selected = model ?? catalog?.defaultModel
  return selected && catalog?.modelEfforts && Object.hasOwn(catalog.modelEfforts, selected)
    ? catalog.modelEfforts[selected] : undefined
}

export function effortLevels(catalog: RuntimeModels | undefined, model?: string | null): readonly string[] {
  return modelEfforts(catalog, model)?.efforts ?? catalog?.efforts ?? []
}

export function allEffortLevels(catalog?: RuntimeModels): readonly string[] {
  return [...new Set([...(catalog?.efforts ?? []), ...Object.values(catalog?.modelEfforts ?? {}).flatMap(value => value.efforts)])]
}
