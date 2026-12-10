import { commentTextLimit, feedbackCategories, type ChatMessage, type FeedbackCategory, type FeedbackDetails } from './domain.ts'

const scopes = { general: '通用问题', personal: '个人偏好未对齐' }
const kinds = { dislike: '回复不满意', issue: '问题线索' }
const ratings = { up: '满意', down: '不满意' }

export const emptyFeedback: FeedbackDetails = { rating: '', kind: '', scope: '', categories: [], comment: '', expected: '', derived: [] }

function categoryLabel(value: FeedbackDetails, category: string, labels: ReadonlyMap<string, string>) {
  if (labels.has(category)) return labels.get(category)
  if (value.categoryLabels && Object.hasOwn(value.categoryLabels, category)) return value.categoryLabels[category]
  return Object.hasOwn(feedbackCategories, category) ? feedbackCategories[category as keyof typeof feedbackCategories] : category
}

export function FeedbackSummary({ value, categories }: { value: FeedbackDetails; categories?: FeedbackCategory[] }) {
  const labels = new Map(categories?.map(row => [row.key, row.label]))
  const titles = [value.kind ? kinds[value.kind] : value.rating && ratings[value.rating], value.scope && scopes[value.scope],
    ...value.categories.map(key => categoryLabel(value, key, labels))].filter(Boolean)
  return <div className="feedback-summary">
    {titles.length > 0 && <p className="comment-meta">{titles.join(' · ')}</p>}
    {value.comment && <p>{value.comment}</p>}
    {value.expected && <p>期望结果　{value.expected}</p>}
    {value.derived.length > 0 && <ul aria-label="派生引用">{value.derived.map(ref => <li key={ref}>{ref}</li>)}</ul>}
  </div>
}

export function FeedbackFields({ value, role, change, disabled, categories }: {
  value: FeedbackDetails; role?: ChatMessage['role']; change(value: FeedbackDetails): void; disabled: boolean; categories?: FeedbackCategory[]
}) {
  const active = categories?.filter(row => !row.archived).map(row => row.key) ?? Object.keys(feedbackCategories)
  const options = [...new Set([...value.categories, ...active])]
  const labels = new Map(categories?.map(row => [row.key, row.label]))
  return <fieldset className="feedback-fields" disabled={disabled}>
    <label>评价<select value={value.rating} disabled={!!value.kind} onChange={event => change({ ...value, rating: event.target.value as FeedbackDetails['rating'] })}>
      <option value="">无</option><option value="up">满意</option><option value="down">不满意</option>
    </select></label>
    {role && <label>问题标记<select value={value.kind} onChange={event => {
      const kind = event.target.value as FeedbackDetails['kind']
      change({ ...value, kind, rating: kind === 'dislike' ? 'down' : '', scope: kind ? value.scope || 'general' : value.scope })
    }}>
      <option value="">无</option><option value={role === 'user' ? 'issue' : 'dislike'}>{role === 'user' ? kinds.issue : kinds.dislike}</option>
    </select></label>}
    <label>问题范围<select value={value.scope} onChange={event => change({ ...value, scope: event.target.value as FeedbackDetails['scope'] })}>
      <option value="">无</option><option value="general">{scopes.general}</option><option value="personal">{scopes.personal}</option>
    </select></label>
    <details><summary>反馈类别{value.categories.length ? `（${value.categories.length}）` : ''}</summary>
      {options.map(key => <label className="feedback-option" key={key}>
        <input type="checkbox" checked={value.categories.includes(key)} onChange={event => change({ ...value,
          categories: event.target.checked ? [...value.categories, key] : value.categories.filter(category => category !== key),
        })} />{categoryLabel(value, key, labels)}
      </label>)}
    </details>
    <label>问题说明<textarea maxLength={commentTextLimit} rows={2} value={value.comment} onChange={event => change({ ...value, comment: event.target.value })} /></label>
    <label>期望结果<textarea maxLength={commentTextLimit} rows={2} value={value.expected} onChange={event => change({ ...value, expected: event.target.value })} /></label>
  </fieldset>
}
