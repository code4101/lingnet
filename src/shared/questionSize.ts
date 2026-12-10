/** Local content-size estimates only: never billing or whole-context usage.
 * Image reference: https://developers.openai.com/api/docs/guides/images-vision
 * 32px patches × 1.2, original resolution. Unknown model/detail remains explicitly a reference.
 * Text uses a lightweight language-aware approximation; no provider request or tokenizer download.
 */
export interface ImageSize { width: number; height: number }
export function estimateTextTokens(text: string): number {
  // [Image #n] is a UI attachment marker, not image data or additional prose.
  const content = text.replace(/\[Image #\d+\]/g, '')
  let ascii = 0, other = 0
  for (const char of content) {
    if (char.codePointAt(0)! <= 127) ascii++
    else other += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(char) ? 1 : 2
  }
  return Math.ceil(ascii / 4 + other)
}
export function referenceImageTokens(size?: ImageSize): number | undefined {
  if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) return
  const patches = Math.ceil(size.width / 32) * Math.ceil(size.height / 32)
  // Above the documented original-resolution limit, do not invent a preprocessing policy.
  if (patches > 30000 || Math.max(size.width, size.height) > 65535) return
  return Math.ceil(patches * 1.2)
}
export function questionSize(text: string, images: (ImageSize | undefined)[]) {
  const textTokens = estimateTextTokens(text)
  const imageTokens = images.map(referenceImageTokens)
  const complete = imageTokens.every(value => value !== undefined)
  return {textTokens, imageTokens, complete,
    total: complete ? textTokens + imageTokens.reduce<number>((sum, value) => sum + value!, 0) : undefined}
}
