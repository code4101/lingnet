import { commentTextLimit, type FeedbackDetails } from '../src/domain.ts'

const words = (value: unknown, max: number, length: number): value is string[] =>
  Array.isArray(value) && value.length <= max && value.every(word =>
    typeof word === 'string' && word.trim().length > 0 && word.length <= length)

export function feedbackDetails(value: unknown): FeedbackDetails | undefined {
  if (!value || typeof value !== 'object') return
  const row = value as Partial<FeedbackDetails>
  if (typeof row.rating !== 'string' || !['', 'up', 'down'].includes(row.rating) ||
    typeof row.kind !== 'string' || !['', 'dislike', 'issue'].includes(row.kind) ||
    typeof row.scope !== 'string' || !['', 'general', 'personal'].includes(row.scope) ||
    !words(row.categories, 20, 120) || !words(row.derived, 100, 2048) ||
    typeof row.comment !== 'string' || [...row.comment].length > commentTextLimit ||
    typeof row.expected !== 'string' || [...row.expected].length > commentTextLimit) return
  return {
    rating: row.kind === 'dislike' ? 'down' : row.kind === 'issue' ? '' : row.rating,
    kind: row.kind, scope: row.scope || (row.kind ? 'general' : ''),
    categories: [...new Set(row.categories.map(key => key.trim()))], comment: row.comment.trim(),
    expected: row.expected.trim(), derived: [...new Set(row.derived.map(ref => ref.trim()))],
  }
}

export function readFeedback(value: unknown): FeedbackDetails | undefined {
  return typeof value === 'string' ? JSON.parse(value) as FeedbackDetails : undefined
}

export function defaultFeedbackTag(remark: string, details?: FeedbackDetails) {
  if (details?.kind === 'dislike') return '回复不满意'
  if (details?.kind === 'issue') return '问题线索'
  return remark ? '评论' : ''
}

export const splitFeedbackTags = (tag: string) => [...new Set(tag.split(/[,，、]/).map(token => token.trim()).filter(Boolean))]
export const feedbackTagText = (tags: Iterable<string>) => [...[...new Set(tags)].join(',')].slice(0, 40).join('')
