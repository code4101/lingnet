import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { FeedbackCategory } from '../src/domain.ts'
import { FeedbackCatalog } from './feedback-catalog.ts'

type CategoryValue = Omit<FeedbackCategory, 'key'>
type CategoryChange = { key: string; expected: CategoryValue | null; current: CategoryValue }

export function projectLegacyFeedbackCategories(before: DatabaseSync, after: DatabaseSync, baselineCount: number | undefined) {
  const present = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='feedback_categories'").get()
  const hadCatalog = present(before)
  const hasCatalog = present(after)
  if (!hadCatalog && !hasCatalog) return []
  if (!hasCatalog) throw new Error('无法回切已删除的反馈类别目录')
  const original = hadCatalog ? new FeedbackCatalog(before).list() : []
  const previous = new Map(original.map(({ key, ...value }) => [key, value]))
  const changes: CategoryChange[] = []
  for (const { key, ...current } of new FeedbackCatalog(after).list()) {
    const expected = previous.get(key) ?? null
    previous.delete(key)
    if (isDeepStrictEqual(expected, current)) continue
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(key) || (expected &&
      (expected.rank !== current.rank || expected.createdAt !== current.createdAt))) {
      throw new Error('反馈类别编号或创建信息无效 ' + key)
    }
    for (const value of expected ? [expected, current] : [current]) {
      if (!value.label.trim() || [...value.label].length > 40 || typeof value.description !== 'string' ||
        (value.label + value.description).includes('\0') || !Number.isSafeInteger(value.rank) ||
        ![value.createdAt, value.updatedAt].every(at => Number.isSafeInteger(at) && at >= 0 && at <= 8.64e15)) {
        throw new Error('反馈类别字段无效 ' + key)
      }
    }
    changes.push({ key, expected, current })
  }
  if (previous.size) throw new Error('反馈类别须通过停用回切，目录含已删除类别')
  if (changes.length && (!hadCatalog || baselineCount !== original.length || changes.length > 8192)) {
    throw new Error('缺少有效的反馈类别封存目录或类别变更超限')
  }
  return changes
}
