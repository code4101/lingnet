/** 与后端 keywire.py 对应：Key 在页面与后端之间加密传输。
 *  下行：页面的一次性 RSA-OAEP 公钥给后端，后端加密 Key，只有本页能解。
 *  上行：后端用同一公钥发来会话密钥，页面用 HMAC-SHA256 计数器流加密新 Key 并附校验码。 */
import type { KeyBox } from './api'

let pair: Promise<CryptoKeyPair> | undefined
function keyPair() {
  if (!globalThis.crypto?.subtle) throw new Error('当前地址不是安全连接（https 或 localhost），无法加密传输 Key')
  pair ??= crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    false, ['encrypt', 'decrypt'])
  return pair
}
export async function publicKey(): Promise<JsonWebKey> {
  const jwk = await crypto.subtle.exportKey('jwk', (await keyPair()).publicKey)
  return { kty: 'RSA', n: jwk.n, e: jwk.e }
}
const fromB64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0))
const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
async function rsaDecrypt(part: string) {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, (await keyPair()).privateKey, fromB64(part)))
}

/** 解开后端按本页公钥加密的 Key（可能分段）。 */
export async function openKey(parts: string[]) {
  const chunks = await Promise.all(parts.map(rsaDecrypt))
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let at = 0
  for (const c of chunks) { all.set(c, at); at += c.length }
  return new TextDecoder().decode(all)
}

async function hmac(key: CryptoKey, ...parts: Uint8Array[]) {
  const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { data.set(p, at); at += p.length }
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data))
}

/** session = 后端 openKeywire 的返回；得到可放进请求的加密 Key。 */
export async function sealKey(session: { sid: string; key: string }, plaintext: string): Promise<KeyBox> {
  const raw = await rsaDecrypt(session.key)
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const nonce = crypto.getRandomValues(new Uint8Array(16))
  const text = new TextEncoder().encode(plaintext)
  const data = new Uint8Array(text.length)
  for (let block = 0; block * 32 < text.length; block++) {
    const counter = new Uint8Array([block >>> 24, block >>> 16 & 255, block >>> 8 & 255, block & 255])
    const stream = await hmac(key, nonce, counter)
    for (let i = 0; i < 32 && block * 32 + i < text.length; i++) data[block * 32 + i] = text[block * 32 + i]! ^ stream[i]!
  }
  const tag = await hmac(key, new TextEncoder().encode('tag'), nonce, data)
  return { sid: session.sid, nonce: toB64(nonce), data: toB64(data), tag: toB64(tag) }
}
