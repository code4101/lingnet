/** 中文加粗兼容：CommonMark 规定结尾的 ** 前是标点、后面紧跟文字时不算结束（开头的 ** 前是文字、后是标点同理），
 *  于是 `**本次实测：**本机` 会原样露出星号。渲染前把贴着星号的中文标点挪到加粗外面：
 *  `**本次实测：**本机` → `**本次实测**：本机`，`本机**「测试」**结果` → `本机「**测试**」结果`。
 *  代码块、行内代码里不动；显示上只差标点不加粗。 */
const CLOSERS = '：，。！？；、）」』】》”’)'
const OPENERS = '（「『【《“‘('
const TAIL = new RegExp(`\\*\\*([^*\\n]*?[^*\\s${CLOSERS}])([${CLOSERS}]+)\\*\\*(?=[^\\s*${CLOSERS}${OPENERS}])`, 'g')
const HEAD = new RegExp(`(?<=[^\\s*${CLOSERS}${OPENERS}])\\*\\*([${OPENERS}]+)([^*\\s${OPENERS}][^*\\n]*?)\\*\\*`, 'g')
const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/

export function fixCjkEmphasis(text: string): string {
  if (!text.includes('**')) return text
  return text.split(CODE).map((part, i) => i % 2 ? part : part.replace(TAIL, '**$1**$2').replace(HEAD, '$1**$2**')).join('')
}
