import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, Eraser, PenLine, Square, Undo2 } from 'lucide-react'

type Tool = 'rect' | 'arrow' | 'pen'
type Point = { x: number; y: number }
type Shape =
  | { tool: 'rect' | 'arrow'; color: string; from: Point; to: Point }
  | { tool: 'pen'; color: string; points: Point[] }

const colors = [
  { value: '#ff3b30', label: '红色' },
  { value: '#ffd60a', label: '黄色' },
  { value: '#0a84ff', label: '蓝色' },
]

function lineWidthFor(width: number, height: number) {
  return Math.max(3, Math.round(Math.max(width, height) / 320))
}

function arrowHead(from: Point, to: Point, size: number) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x)
  const spread = 0.5
  return [
    { x: to.x - size * Math.cos(angle - spread), y: to.y - size * Math.sin(angle - spread) },
    { x: to.x - size * Math.cos(angle + spread), y: to.y - size * Math.sin(angle + spread) },
  ]
}

function paintShape(context: CanvasRenderingContext2D, shape: Shape, lineWidth: number) {
  context.save()
  context.strokeStyle = shape.color
  context.fillStyle = shape.color
  context.lineWidth = lineWidth
  context.lineCap = 'round'
  context.lineJoin = 'round'
  if (shape.tool === 'pen') {
    if (shape.points.length === 1) {
      const point = shape.points[0]!
      context.beginPath()
      context.arc(point.x, point.y, lineWidth / 2, 0, Math.PI * 2)
      context.fill()
    } else {
      context.beginPath()
      shape.points.forEach((point, index) => index ? context.lineTo(point.x, point.y) : context.moveTo(point.x, point.y))
      context.stroke()
    }
  } else if (shape.tool === 'rect') {
    context.strokeRect(Math.min(shape.from.x, shape.to.x), Math.min(shape.from.y, shape.to.y),
      Math.abs(shape.to.x - shape.from.x), Math.abs(shape.to.y - shape.from.y))
  } else {
    context.beginPath()
    context.moveTo(shape.from.x, shape.from.y)
    context.lineTo(shape.to.x, shape.to.y)
    context.stroke()
    const head = Math.max(lineWidth * 4, 10)
    const [left, right] = arrowHead(shape.from, shape.to, head)
    context.beginPath()
    context.moveTo(shape.to.x, shape.to.y)
    context.lineTo(left!.x, left!.y)
    context.moveTo(shape.to.x, shape.to.y)
    context.lineTo(right!.x, right!.y)
    context.stroke()
  }
  context.restore()
}

/** 提问图片的轻量标注：方框、箭头、画笔，保存成新的 PNG 图片替换草稿里的原图；
 *  没有源图片时从空白画布开始，用于绘制草图并加入草稿。 */
export function ImageAnnotator({ file, close, save }: { file?: File; close(): void; save(file: File): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  /** pointerup 会连带触发 lostpointercapture，用 ref 保证一次拖拽只提交一个形状。 */
  const active = useRef(false)
  const [image, setImage] = useState<HTMLImageElement>()
  const [tool, setTool] = useState<Tool>('rect')
  const [color, setColor] = useState(colors[0]!.value)
  const [shapes, setShapes] = useState<Shape[]>([])
  const [drawing, setDrawing] = useState<Shape>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!file) {
      // 空白草图：与常见画板一致的白底，保存后作为新图片加入草稿。
      const board = document.createElement('canvas')
      board.width = 1200
      board.height = 800
      const context = board.getContext('2d')
      if (!context) { setError('无法创建画布'); return }
      context.fillStyle = '#fff'
      context.fillRect(0, 0, board.width, board.height)
      const loaded = new Image()
      loaded.onload = () => setImage(loaded)
      loaded.src = board.toDataURL('image/png')
      return
    }
    const url = URL.createObjectURL(file)
    const loaded = new Image()
    loaded.onload = () => setImage(loaded)
    loaded.onerror = () => setError('图片无法读取，请换一张再试。')
    loaded.src = url
    return () => URL.revokeObjectURL(url)
  }, [file])

  useLayoutEffect(() => {
    const dialogElement = dialog.current
    if (!dialogElement) return
    dialogElement.showModal()
    dialogElement.focus({ preventScroll: true })
  }, [])

  useLayoutEffect(() => {
    const element = canvas.current
    const context = element?.getContext('2d')
    if (!element || !context || !image) return
    element.width = image.naturalWidth
    element.height = image.naturalHeight
    const lineWidth = lineWidthFor(element.width, element.height)
    context.clearRect(0, 0, element.width, element.height)
    context.drawImage(image, 0, 0)
    shapes.forEach(shape => paintShape(context, shape, lineWidth))
    if (drawing) paintShape(context, drawing, lineWidth)
  }, [image, shapes, drawing])

  function position(event: React.PointerEvent<HTMLCanvasElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect()
    const scaleX = event.currentTarget.width / rect.width
    const scaleY = event.currentTarget.height / rect.height
    return { x: (event.clientX - rect.left) * scaleX, y: (event.clientY - rect.top) * scaleY }
  }

  function down(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!image || saving || (event.pointerType === 'mouse' && event.button !== 0)) return
    const point = position(event)
    active.current = true
    event.currentTarget.setPointerCapture(event.pointerId)
    setDrawing(tool === 'pen'
      ? { tool, color, points: [point] }
      : { tool, color, from: point, to: point })
  }

  function move(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!active.current || !drawing) return
    const point = position(event)
    setDrawing(current => {
      if (!current) return current
      return current.tool === 'pen' ? { ...current, points: [...current.points, point] } : { ...current, to: point }
    })
  }

  function release(event: React.PointerEvent<HTMLCanvasElement>) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  function up(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!active.current) { release(event); return }
    active.current = false
    release(event)
    if (!drawing) return
    const current = drawing
    setDrawing(undefined)
    if (current.tool === 'pen') {
      if (current.points.length > 1) setShapes(list => [...list, current])
      return
    }
    const distance = Math.hypot(current.to.x - current.from.x, current.to.y - current.from.y)
    if (distance > 6) setShapes(list => [...list, current])
  }

  function cancel(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!active.current) return
    active.current = false
    release(event)
    setDrawing(undefined)
  }

  async function finish() {
    if (!image || saving) return
    setSaving(true)
    setError('')
    try {
      const output = document.createElement('canvas')
      output.width = image.naturalWidth
      output.height = image.naturalHeight
      const context = output.getContext('2d')
      if (!context) throw new Error('无法生成图片')
      context.drawImage(image, 0, 0)
      const lineWidth = lineWidthFor(output.width, output.height)
      shapes.forEach(shape => paintShape(context, shape, lineWidth))
      const blob = await new Promise<Blob>((resolve, reject) => output.toBlob(
        result => result ? resolve(result) : reject(new Error('无法生成图片')), 'image/png'))
      const base = file ? file.name.replace(/\.[^.]+$/, '') || '图片' : '草图'
      save(new File([blob], file ? `${base}-标注.png` : `${base}.png`, { type: 'image/png' }))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  return <dialog ref={dialog} className="annotator-dialog" aria-label={file ? '标注图片' : '绘制草图'}
    onCancel={event => { event.preventDefault(); close() }}>
    <header className="annotator-head">
      <strong>{file ? '标注图片' : '绘制草图'}</strong>
      <div className="annotator-tools" role="toolbar" aria-label="标注工具">
        <button type="button" aria-pressed={tool === 'rect'} onClick={() => setTool('rect')}><Square size={15} />方框</button>
        <button type="button" aria-pressed={tool === 'arrow'} onClick={() => setTool('arrow')}><ArrowUpRight size={15} />箭头</button>
        <button type="button" aria-pressed={tool === 'pen'} onClick={() => setTool('pen')}><PenLine size={15} />画笔</button>
        <span className="annotator-colors" role="group" aria-label="颜色">
          {colors.map(option => <button type="button" key={option.value} aria-label={option.label} title={option.label}
            aria-pressed={color === option.value} style={{ background: option.value }} onClick={() => setColor(option.value)} />)}
        </span>
      </div>
      <div className="annotator-actions">
        <span>
          <button type="button" className="annotator-icon" aria-label="撤销" title="撤销" disabled={!shapes.length}
            onClick={() => setShapes(list => list.slice(0, -1))}><Undo2 size={16} /></button>
          <button type="button" className="annotator-icon" aria-label="清空标注" title="清空标注" disabled={!shapes.length}
            onClick={() => setShapes([])}><Eraser size={16} /></button>
        </span>
        <span>
          <button type="button" className="plain" onClick={close}>取消</button>
          <button type="button" className="primary" disabled={!image || saving} onClick={() => void finish()}>
            <Check size={16} />保存为图片</button>
        </span>
      </div>
    </header>
    <div className="annotator-stage">
      {/* 画布按原图分辨率保存；显示时按可用空间缩放，坐标在两套尺寸间换算。 */}
      {image ? <canvas ref={canvas} className="annotator-canvas" aria-label="标注画布" onPointerDown={down}
        onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} onLostPointerCapture={cancel} /> : <p className="annotator-empty">{error || (file ? '正在读取图片…' : '正在准备画布…')}</p>}
    </div>
    {error && image && <p className="annotator-error" role="alert">{error}</p>}
  </dialog>
}
