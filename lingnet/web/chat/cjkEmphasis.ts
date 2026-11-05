/** 中文加粗兼容：CommonMark 规定结尾的 ** 前是标点、后面紧跟文字时不算结束（开头的 ** 前是文字、后是标点同理），
 *  于是 `**本次实测：**本机` 会原样露出星号。渲染前把贴着星号的中文标点挪到加粗外面：
 *  `**本次实测：**本机` → `**本次实测**：本机`，`本机**「测试」**结果` → `本机「**测试**」结果`。
 *  代码块、行内代码里不动；显示上只差标点不加粗。 */
const CLOSERS = '：，。！？；、）」』】》”’)'
const OPENERS = '（「『【《“‘('
const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/
const isCloser = (c = '') => CLOSERS.includes(c)
const isOpener = (c = '') => OPENERS.includes(c)
/** 外侧紧挨的是文字（不是空白、星号、标点、行首行尾）时才需要挪 */
const isText = (c = '') => !!c && !/[\s*]/.test(c) && !isCloser(c) && !isOpener(c)

/** 一行里的 ** 按出现顺序两两配对（第 1、2 个一对，3、4 个一对……），只挪成对加粗内侧贴边的标点。
 *  不能用一个正则从任意 ** 起匹配：那样会把上一段加粗的结尾当成开头，挪错标点。 */
function fixLine(line: string): string {
  const marks = [...line.matchAll(/\*\*/g)].map(m => m.index!)
  if (marks.length < 2) return line
  let out = '', pos = 0
  for (let k = 0; k + 1 < marks.length; k += 2) {
    const open = marks[k]!, close = marks[k + 1]!
    let inner = line.slice(open + 2, close), before = '', after = ''
    if (isText(line[close + 2])) {
      let n = inner.length
      while (n > 0 && isCloser(inner[n - 1])) n--
      if (n > 0 && n < inner.length) { after = inner.slice(n); inner = inner.slice(0, n) }
    }
    if (isText(line[open - 1])) {
      let n = 0
      while (n < inner.length && isOpener(inner[n])) n++
      if (n > 0 && n < inner.length) { before = inner.slice(0, n); inner = inner.slice(n) }
    }
    out += `${line.slice(pos, open)}${before}**${inner}**${after}`
    pos = close + 2
  }
  return out + line.slice(pos)
}

export function fixCjkEmphasis(text: string): string {
  if (!text.includes('**')) return text
  return text.split(CODE).map((part, i) => i % 2 ? part : part.split('\n').map(fixLine).join('\n')).join('')
}
