import type { SessionComment, TerminalUnattachedComment } from './domain.ts'

export function TerminalUnattachedComments({ items }: { items?: TerminalUnattachedComment[] }) {
  if (!items?.length) return null
  return <details>
    <summary>待关联批注（{items.reduce((count, item) => count + item.comments.length, 0)}）</summary>
    {items.map(item => <div key={item.id}>
      {item.text && <p>{item.text}</p>}
      <TerminalComments comments={item.comments} label="待关联批注" />
    </div>)}
  </details>
}

export function TerminalComments({ comments, label, edit, remove }: {
  comments?: SessionComment[]; label: string; edit?(comment: SessionComment): void; remove?(id: string): void
}) {
  if (!comments?.length) return null
  return <ul className="terminal-comments" aria-label={label}>
    {comments.map(comment => <li key={comment.id}>
      {comment.author && <small>{comment.author} </small>}{comment.remark}{comment.tag && <small> · {comment.tag}</small>}
      {edit && <button type="button" onClick={() => edit(comment)}>编辑批注</button>}
      {remove && <button type="button" onClick={() => remove(comment.id)}>删除批注</button>}
    </li>)}
  </ul>
}
