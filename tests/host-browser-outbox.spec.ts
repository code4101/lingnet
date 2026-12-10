import { expect, test } from '@playwright/test'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { createServer as createVite } from 'vite'

const source = resolve('../codeyun/frontend')
const legacy = resolve('../lingnet/lingnet/web')
const modulePath = '/src/plugins/modules/lingnet/legacyBrowserOutbox.ts'
const storage = 'lingnet:local-outbox'

test('CodeYun resumes the legacy browser queue across a lost acknowledgement and a reload', async ({ page }) => {
  const { createServer } = await import(pathToFileURL(join(source, 'node_modules/vite/dist/node/index.js')).href) as
    { createServer: typeof createVite }
  const server = await createServer({ configFile: false, root: source, logLevel: 'silent',
    resolve: { alias: { '@lingnet': legacy } },
    server: { middlewareMode: true, hmr: false, fs: { allow: [source, legacy] } } })
  const listener = createHttpServer((request, response) => {
    if (request.url !== '/outbox-fixture') return server.middlewares(request, response)
    response.setHeader('Content-Type', 'text/html')
    response.end('<title>Outbox</title>')
  })
  try {
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('fixture server has no loopback port')
    const url = `http://127.0.0.1:${address.port}`
    const received = new Map<string, string>()
    let attempts = 0
    await page.route('**/api/**', async route => {
      const request = route.request()
      expect(request.headers().authorization).toBe('Bearer isolated-account')
      const path = new URL(request.url()).pathname
      if (path.endsWith('/legacy-browser-submission/already')) {
        return route.fulfill({ json: { accepted: true, archived: false } })
      }
      if (path.endsWith('/legacy-browser-submission/pending')) {
        return route.fulfill({ json: { accepted: received.has('pending'), archived: !received.has('pending') } })
      }
      if (path === '/api/lingnet/admin/chat/uploads/file') {
        return route.fulfill({ body: 'uploaded bytes', contentType: 'text/plain' })
      }
      expect(path).toBe('/lingnet/api/submissions')
      const form = await new Response(new Uint8Array(request.postDataBuffer()!),
        { headers: { 'Content-Type': request.headers()['content-type']! } }).formData()
      const payload = JSON.parse(String(form.get('payload')))
      expect(payload).toEqual({ id: 'pending', owner: '17', text: '继续原会话',
        target: { session: { ai: 'codex', id: 'archive' } }, reopenArchived: true })
      const files = await Promise.all(form.getAll('files').map(async file => [((file as File).name), await (file as File).text()]))
      expect(files).toEqual([['uploaded.txt', 'uploaded bytes'], ['offline.txt', 'offline bytes']])
      const fingerprint = JSON.stringify({ payload, files })
      if (received.has(payload.id)) expect(received.get(payload.id)).toBe(fingerprint)
      else received.set(payload.id, fingerprint)
      if (++attempts === 1) return route.abort('connectionreset')
      return route.fulfill({ json: { queued: true, session: { ai: 'codex', id: 'archive' } } })
    })
    await page.goto(url + '/outbox-fixture')
    await page.evaluate(async ({ storage, helper }) => {
      const { postpone, readLocalOutbox } = await import(helper)
      localStorage.setItem(storage, JSON.stringify([{ id: 'held', phase: 'submitting', attempts: 5 }]))
      for (let i = 0; i < 8; i++) postpone('held', '灵网工作区正在交接，请稍后重试', true)
      const pending = readLocalOutbox()[0]
      if (pending.phase !== 'queued' || pending.error || pending.attempts !== 5 || pending.retry_at <= Date.now()) {
        throw new Error('交接停写耗尽了普通重试次数')
      }
    }, { storage, helper: '/@fs/' + legacy.replaceAll('\\', '/') + '/chat/localOutbox.ts' })
    await page.evaluate(async ({ storage }) => {
      const first = { ai: 'codex', owner: '17', text: '继续原会话', attachments: [], steer: false, options: {}, created_at: 1 }
      const cached = { key: 'file-a', name: 'offline.txt', media_type: 'text/plain', kind: 'file' }
      localStorage.setItem(storage, JSON.stringify([
        { ...first, id: 'already', session_id: 'active', attachments: [{ path: 'unavailable-original' }] },
        { ...first, id: 'pending', session_id: 'archive', attachments: [{ path: 'original', name: 'uploaded.txt',
          size: 14, media_type: 'text/plain', kind: 'file' }], cached_attachments: [cached],
          attempts: 5, retryable: false, error: '连续发送失败，已暂停自动重试：灵网工作区正在交接，请稍后重试' },
        { ...first, id: 'other', owner: '23', session_id: 'active' },
        { ...first, id: 'unassigned', owner: undefined, session_id: 'active' },
      ]))
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('lingnet-local-attachments', 1)
        request.onupgradeneeded = () => { request.result.createObjectStore('batches', { keyPath: 'id' }) }
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const transaction = request.result.transaction('batches', 'readwrite')
          transaction.objectStore('batches').put({ id: 'pending', files: [{ ...cached,
            file: new File(['offline bytes'], cached.name, { type: cached.media_type }) }] })
          transaction.onabort = () => reject(transaction.error)
          transaction.oncomplete = () => { request.result.close(); resolve() }
        }
      })
    }, { storage })
    const transfer = () => page.evaluate(async (file: string) => {
      const { handoffLegacyBrowserOutbox } = await import(file)
      return handoffLegacyBrowserOutbox('17', 'isolated-account', new AbortController().signal)
    }, modulePath)
    const contents = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)!).map((row: { id: string }) => row.id), storage)
    expect(await transfer()).toEqual({ waiting: 1, blocked: 0, review: [], unowned: 1 })
    expect(await contents()).toEqual(['pending', 'other', 'unassigned'])
    await page.reload()
    expect(await transfer()).toEqual({ waiting: 0, blocked: 0, review: [], unowned: 1 })
    expect(await contents()).toEqual(['other', 'unassigned'])
    expect(attempts).toBe(1)
    expect(received.size).toBe(1)

    await page.unroute('**/api/**')
    const created = { ai: 'codex', id: 'legacy-draft-first' }
    const existing = { ai: 'codex', id: 'existing-native-id' }
    const sent: string[] = []
    await page.route('**/api/**', async route => {
      const request = route.request()
      expect(request.headers().authorization).toBe('Bearer isolated-account')
      const path = new URL(request.url()).pathname
      if (path.endsWith('/legacy-browser-drafts/codex/legacy-draft-old/old-request')) {
        return route.fulfill({ json: { session: existing } })
      }
      if (path.endsWith('/legacy-browser-drafts/codex/legacy-draft-first/first')) {
        return route.fulfill({ json: { session: sent.includes('first') ? created : null } })
      }
      if (path.endsWith('/sessions/codex/legacy-draft-first/legacy-browser-submission/following')) {
        return route.fulfill({ json: { accepted: false, archived: false } })
      }
      expect(path).toBe('/lingnet/api/submissions')
      const form = await new Response(new Uint8Array(request.postDataBuffer()!),
        { headers: { 'Content-Type': request.headers()['content-type']! } }).formData()
      const payload = JSON.parse(String(form.get('payload')))
      sent.push(payload.id)
      if (payload.id === 'first') {
        expect(payload).toEqual({ id: 'first', owner: '17', text: '分支第一条',
          target: { draft: { ...created, folder: 'work', parent: { ai: 'codex', id: 'parent' } } },
          draftTitle: { name: '一代自定义分支名', revision: 1 },
          legacyDraft: { resource: 'account:codex', permission: 'read-only' },
          cwd: 'D:/project', model: 'fixture-model', effort: 'high', draftEffort: 'high' })
        return route.abort('connectionreset')
      }
      expect(payload).toEqual({ id: 'following', owner: '17', text: '分支第二条', target: { session: created } })
      return route.fulfill({ json: { queued: true, session: created } })
    })
    await page.evaluate(key => {
      const common = { ai: 'codex', owner: '17', session_id: null, attachments: [], steer: false, created_at: 1, options: {} }
      localStorage.setItem('lingnet:session-drafts:/api', JSON.stringify([
        { ai: 'claude-code', id: 'draft-first', folder: 'work', name: '其他助手的草稿' },
        { ai: 'codex', id: 'draft-first', folder: 'other', name: '其他分组的草稿' },
        { ai: 'codex', id: 'draft-first', folder: 'work', name: ' 一代自定义分支名 ', title: '第一条正文预览' },
        { ai: 'codex', id: 'draft-old', folder: 'work', name: '已有回执无需重新发送首条' },
      ]))
      localStorage.setItem(key, JSON.stringify([
        { ...common, id: 'old', draft_id: 'draft-old', request_id: 'old-request', run_id: 'old-run', text: '之前已接收' },
        { ...common, id: 'first', draft_id: 'draft-first', thread_id: 'first', draft_folder: 'work',
          child: { folder: 'work', parent: { ai: 'codex', id: 'parent' } }, text: '分支第一条',
          options: { cwd: 'D:/project', model: 'fixture-model', effort: 'high', resource: 'account:codex', permission_mode: 'read-only' } },
        { ...common, id: 'following', draft_id: 'draft-first', thread_id: 'first', text: '分支第二条' },
      ]))
    }, storage)
    expect(await transfer()).toEqual({ waiting: 2, blocked: 0, review: [], unowned: 0 })
    expect(await contents()).toEqual(['first', 'following'])
    await page.reload()
    expect(await transfer()).toEqual({ waiting: 0, blocked: 0, review: [], unowned: 0 })
    expect(await contents()).toEqual([])
    expect(sent).toEqual(['first', 'following'])
    const draftAliases = () => page.evaluate(async (file: string) => {
      const { transferredDraft } = await import(file)
      return [transferredDraft('17', 'codex', 'draft-old'), transferredDraft('17', 'codex', 'draft-first'),
        transferredDraft('23', 'codex', 'draft-first')]
    }, modulePath)
    expect(await draftAliases()).toEqual([existing.id, created.id, undefined])

    await page.unroute('**/api/**')
    const guideAttempts: string[] = []
    await page.route('**/api/**', async route => {
      const request = route.request()
      expect(request.headers().authorization).toBe('Bearer isolated-account')
      const path = new URL(request.url()).pathname
      if (path.endsWith('/legacy-browser-submission/guide-old')) return route.fulfill({ json: { accepted: true, archived: false } })
      if (/\/legacy-browser-submission\/guide-(fresh|following)$/.test(path)) {
        return route.fulfill({ json: { accepted: false, archived: false } })
      }
      expect(path).toBe('/lingnet/api/submissions')
      const form = await new Response(new Uint8Array(request.postDataBuffer()!),
        { headers: { 'Content-Type': request.headers()['content-type']! } }).formData()
      const payload = JSON.parse(String(form.get('payload')))
      expect(payload).toEqual({
        id: expect.stringMatching(/^guide-(fresh|following)$/), owner: '17', target: { session: existing },
        text: '旧版引导', legacyBrowserGuide: true,
      })
      guideAttempts.push(payload.id)
      if (guideAttempts.length === 1) return route.fulfill({ status: 429, json: { detail: '请稍后重试' } })
      return route.fulfill({ json: { queued: true, session: existing } })
    })
    await page.evaluate(key => {
      const original = { ai: 'codex', owner: '17', session_id: 'existing-native-id', attachments: [],
        steer: true, created_at: 1, options: {}, text: '旧版引导' }
      localStorage.setItem(key, JSON.stringify([
        { ...original, id: 'guide-old' }, { ...original, id: 'guide-fresh', request_id: 'browser-retry-request' },
        { ...original, id: 'guide-following', created_at: 2 },
      ]))
    }, storage)
    expect(await transfer()).toEqual({ waiting: 2, blocked: 0, review: [], unowned: 0 })
    expect(await contents()).toEqual(['guide-fresh', 'guide-following'])
    expect(guideAttempts).toEqual(['guide-fresh'])
    expect(await transfer()).toEqual({ waiting: 0, blocked: 0, review: [], unowned: 0 })
    expect(await contents()).toEqual([])
    expect(guideAttempts).toEqual(['guide-fresh', 'guide-fresh', 'guide-following'])

    await page.unroute('**/api/**')
    const terminalAttempts: string[] = []
    const uploaded = { path: 'uploads/image.gif', name: 'image.gif', size: 42, media_type: 'image/gif', tag: '[Image #3]' }
    await page.route('**/api/**', async route => {
      const request = route.request()
      expect(request.headers().authorization).toBe('Bearer isolated-account')
      expect(request.headers()['content-type']).toBe('application/json')
      expect(request.method()).toBe('POST')
      const path = new URL(request.url()).pathname
      expect(path).toMatch(/^\/api\/lingnet\/api\/legacy-browser-terminals\/original-native\/(terminal-retired|terminal-fresh|terminal-held)$/)
      const id = path.split('/').at(-1)!
      expect(request.postDataJSON()).toEqual({ owner: '17', text: '继续看 [Image #3]',
        steer: id === 'terminal-retired', replay: id !== 'terminal-retired', attachments: [uploaded] })
      terminalAttempts.push(id)
      if (id === 'terminal-retired') return route.fulfill({ json: { state: 'retired' } })
      if (id === 'terminal-held') return route.fulfill({ status: 409, json: { detail: '一代仍有待发消息' } })
      if (terminalAttempts.filter(attempt => attempt === id).length === 1) return route.abort('connectionreset')
      return route.fulfill({ json: { state: 'queued' } })
    })
    await page.evaluate(({ key, uploaded }) => {
      const original = { ai: 'claude-code', channel: 'terminal', owner: '17', session_id: 'original-native',
        attachments: [uploaded], steer: false, options: {}, text: '继续看 [Image #3]' }
      localStorage.setItem(key, JSON.stringify([
        { ...original, id: 'terminal-retired', created_at: 1, steer: true, uncertain: true },
        { ...original, id: 'terminal-fresh', created_at: 2, attempts: 5, retryable: false,
          error: '连续发送失败，已暂停自动重试：灵网工作区正在交接，请稍后重试' },
        { ...original, id: 'terminal-held', created_at: 3 },
        { ...original, id: 'terminal-following', created_at: 4 },
        { ...original, id: 'terminal-other', created_at: 5, owner: '23' },
        { ...original, id: 'terminal-unassigned', created_at: 6, owner: undefined },
      ]))
    }, { key: storage, uploaded })
    expect(await transfer()).toEqual({ waiting: 3, blocked: 0, review: [], unowned: 1 })
    expect(await contents()).toEqual(['terminal-fresh', 'terminal-held', 'terminal-following', 'terminal-other', 'terminal-unassigned'])
    await page.reload()
    expect(await transfer()).toEqual({
      waiting: 0, blocked: 1, unowned: 1,
      review: [{ id: 'terminal-held', text: '继续看 [Image #3]', files: ['image.gif'],
        session: 'claude-code/original-native', reason: 'delivery' }],
    })
    expect(await contents()).toEqual(['terminal-held', 'terminal-following', 'terminal-other', 'terminal-unassigned'])
    expect(terminalAttempts).toEqual(['terminal-retired', 'terminal-fresh', 'terminal-fresh', 'terminal-held'])
  } finally {
    if (listener.listening) await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
    await server.close()
  }
})
