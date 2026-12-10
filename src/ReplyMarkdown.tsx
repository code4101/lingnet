import { useMemo, useState } from 'react'
import { Download } from 'lucide-react'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api } from './client.ts'
import type { SessionRef } from './domain.ts'
import { linkReplyCode, replyFilePath } from './reply-files.ts'
import { remapReplyWeb, type ReplyWebRoute } from './reply-web.ts'
import { useSharedMarkdown } from './SharedMarkdown.ts'
import type { MarkdownResourcePolicy } from 'virtual:codeyun-lingnet-markdown'

function ReplyImage({ src, alt, title, insideLink }: { src: string; alt?: string; title?: string; insideLink?: boolean }) {
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  if (failed) return <button type="button" className="plain reply-image-retry" onClick={event => {
    event.preventDefault()
    setFailed(false); setAttempt(count => count + 1)
  }}>{alt ? `${alt}：` : ''}图片暂时无法加载，点击重试</button>
  const url = new URL(src, location.href)
  const path = url.searchParams.get('path') ?? undefined
  url.searchParams.set('view', 'download')
  const image = <img src={attempt ? `${src}&retry=${attempt}` : src} alt={alt ?? ''} data-image-path={path}
    data-image-download={url.href} loading="lazy" onError={() => setFailed(true)} />
  return insideLink ? image : <a className="attachment-image reply-image" href={src} target="_blank" rel="noreferrer"
    data-message-image title={title}>{image}</a>
}

function pdfDownload(href: string) {
  const url = new URL(href, location.href)
  const path = url.searchParams.get('path')
  if (!path || !/\.pdf$/i.test(path) || url.searchParams.get('view') !== 'preview') return null
  url.searchParams.set('view', 'download')
  const name = path.split(/[\\/]/).at(-1)
  return <a href={url.pathname + url.search} className="reply-pdf-download" title="下载 PDF" aria-label={`下载 ${name}`} download>
    <Download size={14} aria-hidden="true" />
  </a>
}

export function ReplyMarkdown({ text, target, message, roots, webRoutes, live }: {
  text: string; target: SessionRef; message?: string; roots?: readonly string[]; webRoutes?: readonly ReplyWebRoute[]; live?: boolean
}) {
  const endpoint = api.replyFileUrl(target)
  const localHref = (value?: string) => value?.startsWith(endpoint + '?')
  const policy = useMemo<MarkdownResourcePolicy>(() => ({
    prepareMarkdown: roots?.length ? tree => linkReplyCode(tree, roots) : undefined,
    resolve(value, kind) {
      if (webRoutes) {
        const mapped = remapReplyWeb(value, webRoutes, kind === 'image')
        if (mapped !== null) return { url: mapped, external: kind === 'link', widget: kind === 'image' && !mapped }
      }
      const path = roots?.length ? replyFilePath(value, roots) : undefined
      if (!path) return undefined
      if (!message) return { widget: kind === 'image' }
      const url = endpoint + '?' + new URLSearchParams({ message, path, view: kind === 'image' ? 'image' : 'preview' })
      const pdf = kind === 'link' && /\.pdf$/i.test(path)
      return { url: pdf ? url + '#view=Fit&navpanes=0' : url, external: kind === 'link', widget: kind === 'image' || pdf }
    },
    render(resource, insideLink) {
      if (resource.kind === 'link') return resource.url && pdfDownload(resource.url)
      const { url, alt, title } = resource
      return url ? <ReplyImage key={url} src={url} alt={alt} title={title} insideLink={insideLink} /> : <span>{alt}</span>
    },
  }), [endpoint, message, roots, webRoutes])
  const Shared = useSharedMarkdown()
  if (Shared) return <Shared text={text} live={live} resourcePolicy={policy} />

  const mappedAnchors = new Set<string>()
  return <div aria-busy={Shared === undefined} className="reply-markdown-fallback"><Markdown
    remarkPlugins={roots?.length ? [remarkGfm, () => tree => linkReplyCode(tree, roots)] : [remarkGfm]}
    urlTransform={(url, key) => {
      const mapped = policy.resolve(url, key === 'src' ? 'image' : 'link')
      if (!mapped) return defaultUrlTransform(url)
      if (mapped.url && mapped.external) mappedAnchors.add(mapped.url)
      return mapped.url
    }}
    components={{
      a: ({ node, href, ...props }) => {
        if (!href) return <span>{props.children}</span>
        if (localHref(href)) return <><a href={href} {...props} target="_blank" rel="noreferrer" />{pdfDownload(href)}</>
        return <a href={href} {...props} {...(mappedAnchors.has(href) ? { target: '_blank', rel: 'noreferrer' } : {})} />
      },
      img: ({ node, src, alt, title, ...props }) => !src || Shared === undefined ? <span>{alt}</span>
        : typeof src === 'string' && localHref(src) ? <ReplyImage key={src} src={src} alt={alt} title={title} />
          : <img src={src} alt={alt} title={title} {...props} />,
    }}>{text}</Markdown></div>
}
