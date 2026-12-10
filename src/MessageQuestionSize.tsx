import { useLayoutEffect, useRef, useState } from 'react'
import { formatChineseCompactNumber as number, questionSize, type ImageSize } from 'virtual:lingnet-question-size'
import { isInlineImageType } from './attachments.ts'
import type { ChatMessage } from './domain.ts'
import { MessageMetricDisclosure } from './MessageMetricDisclosure.tsx'

type ImageReading = { size?: ImageSize; failed: boolean }

function messageImages(disclosure: HTMLDetailsElement | null) {
  return disclosure?.closest('article')?.querySelectorAll<HTMLImageElement>('a[data-message-image] > img')
}

export function MessageQuestionSize({ message }: { message: ChatMessage }) {
  const disclosure = useRef<HTMLDetailsElement>(null)
  const inline = message.attachments?.filter(file => isInlineImageType(file.type)) ?? []
  const imageCount = (message.images?.length ?? 0) + inline.length
  const files = (message.attachments?.length ?? 0) - inline.length + (message.legacyFiles?.length ?? 0)
  const imageKey = JSON.stringify([message.images, inline.map(file => file.id)])
  const [reading, setReading] = useState<{ key: string; images: ImageReading[] }>()

  useLayoutEffect(() => {
    if (!questionSize || !imageCount) return
    const article = disclosure.current?.closest('article')
    if (!article) return
    const update = () => {
      const images = Array.from(messageImages(disclosure.current) ?? [], image => ({
        size: image.naturalWidth && image.naturalHeight ? { width: image.naturalWidth, height: image.naturalHeight } : undefined,
        failed: !image.naturalWidth && image.complete,
      }))
      setReading({ key: imageKey, images })
    }
    update()
    article.addEventListener('load', update, true)
    article.addEventListener('error', update, true)
    return () => {
      article.removeEventListener('load', update, true)
      article.removeEventListener('error', update, true)
    }
  }, [imageCount, imageKey])

  if (!questionSize) return null
  const images = Array.from({ length: imageCount }, (_, index) => reading?.key === imageKey ? reading.images[index] : undefined)
  const estimate = questionSize(message.text, images.map(image => image?.size))
  // 图片尺寸还没读出来时先显示文字部分；不在元信息里加“文字”前缀，明细留给悬停表格。
  const label = `${number(estimate.total ?? estimate.textTokens)} tokens`
  if (!imageCount && !files) return <span className="question-size">{label}</span>
  return <MessageMetricDisclosure label={label} name="查看本条提问的 token 估算" disclosureRef={disclosure} onReveal={() => {
    // Ask the already rendered thumbnail to load, so permissions and caching stay on its normal path.
    for (const image of messageImages(disclosure.current) ?? []) if (!image.complete) image.loading = 'eager'
  }}>
    {() => <table aria-label="本条提问的 token 估算"><tbody>
      <tr><th scope="row">文字</th><td>{number(estimate.textTokens)}</td><td /></tr>
      {estimate.imageTokens.map((tokens, index) => {
        const image = images[index]
        return <tr key={index}><th scope="row">图片 {index + 1}</th>
          <td>{tokens === undefined ? image?.failed ? '尺寸不可读' : image?.size ? '暂无法估算' : '尺寸待加载' : number(tokens)}</td>
          <td className="question-size-dimensions">{image?.size && `${image.size.width} × ${image.size.height} px`}</td>
        </tr>
      })}
    </tbody></table>}
  </MessageMetricDisclosure>
}
