import aliases from './modelAliases.json' with { type: 'json' }
import rules from './modelIdentityRules.json' with { type: 'json' }
const aliasesByModel: Record<string, string> = aliases

const aliasFor = (model: string) => Object.hasOwn(aliasesByModel, model) ? aliasesByModel[model]! : model
const prefix = new RegExp(rules.prefix, 'i')
/** 与后端使用同一份规则：模型行不区分供应前缀，调用时仍由后端恢复原始 ID。 */
export function canonicalModel(model: string): string {
  let name = model.trim()
  if (name.startsWith('@')) return name
  const parts = name.split('/')
  if (parts.length >= 2 && prefix.test(parts[parts.length - 1]!)) {
    name = parts[parts.length - 1]!
    if (parts[parts.length - 2]!.toLowerCase() === rules.native_free_namespace && name.toLowerCase().endsWith('-free')) name = name.slice(0, -5)
  }
  if (name.includes('/') || !prefix.test(name)) return aliasFor(name)
  name = name.toLowerCase()
  const suffix = rules.routing_suffixes.find(value => name.endsWith(value))
  if (suffix) name = name.slice(0, -suffix.length)
  name = name.replace(/^(claude-(?:opus|sonnet|haiku|fable)-\d+)\.(\d+)/, '$1-$2')
  return aliasFor(name)
}
