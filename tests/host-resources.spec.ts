import { expect, test } from '@playwright/test'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const plateBundle = new URL('../../codeyun/frontend/dist/plugins/project-graph/', import.meta.url)

test('hosted resources use verified scope and keep drafts across tools', async ({ page, baseURL, isMobile }) => {
  const token = 'hosted-resources-test'
  const cwd = 'C:/alpha/src'
  const scopes: string[] = []
  const editorBuilt = existsSync(new URL('plate.html', plateBundle))
  let checks = 0
  let resourceFile = { name: 'SKILL.md', text: '# 当前工程技能正文\n\n现有技能内容', mtime: 1, editable: true }
  if (!isMobile) await page.setViewportSize({ width: 1120, height: 760 })
  await page.addInitScript(value => localStorage.setItem('token', value), token)
  await page.addInitScript(() => {
    localStorage.setItem('lingnet:session-tools:v2', JSON.stringify({ version: 2,
      regions: { left: { tools: ['web'], active: ['web'] }, right: { tools: ['session-context'], active: [] } } }))
    localStorage.setItem('lingnet:session-tools:v2', JSON.stringify({ version: 2,
      regions: { bottom: { tools: ['project-skills'], active: [] } } }))
  })
  await page.route('**/resource-parent-fixture', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body:
    '<meta name="viewport" content="width=device-width,initial-scale=1"><iframe title="灵网" style="width:100%;height:87vh" src="/lingnet/#sessions/codex/workbench"></iframe>',
  }))
  if (editorBuilt) await page.route('**/plugins/project-graph/**', route => {
    const path = new URL(route.request().url()).pathname.split('/plugins/project-graph/')[1] ?? ''
    return /^(?:plate\.html|assets\/[\w.-]+)$/.test(path)
      ? route.fulfill({ path: fileURLToPath(new URL(path, plateBundle)) }) : route.fallback()
  })
  await page.route('**/lingnet/', async route => {
    const response = await route.fetch({ url: baseURL + '/' })
    await route.fulfill({ response, body: (await response.text()).replace('<head>', '<head><base href="/">') })
  })
  await page.route('**/api/overview', async route => {
    const response = await route.fetch()
    const view = await response.json()
    const workbench = view.sessions.find((row: { id: string }) => row.id === 'workbench')
    await route.fulfill({ response, json: { ...view, hostedSessionResources: true,
      sessions: [...view.sessions, { ...workbench, id: 'leave-resource-fixture', name: '目标会话' }],
      viewer: { id: '718', name: '验收账号', superuser: true } } })
  })
  await page.route('**/api/sessions/codex/workbench', async route => {
    const response = await route.fetch({ url: baseURL + '/api/sessions/codex/workbench' })
    const view = await response.json()
    if (route.request().headers().authorization === 'Bearer ' + token) checks++
    await route.fulfill({ response, json: { ...view, session: { ...view.session, cwd } } })
  })
  await page.route('**/api/auth/me', route => route.fulfill({ json: { id: 718, is_superuser: true } }))
  const skill = (id: string, name: string, owner: string, agent = 'codex') => ({ id, name, owner, agent,
    source: 'project', source_label: '项目', path: owner + '/skills/' + id, description: '', link: '', enabled: true, editable: true, override: '' })
  const item = (id: string, name: string) => ({ id, name, path: 'C:/alpha/' + id + '.md', description: '', type: '',
    enabled: true, toggle: false, editable: false })
  await page.route('**/api/lingnet/admin/**', async route => {
    const request = route.request()
    expect(request.headers().authorization).toBe('Bearer ' + token)
    const url = new URL(request.url())
    const path = url.pathname.split('/api/lingnet/admin/')[1]
    if (path === 'skills' || path === 'memories') {
      expect(url.searchParams.get('cwd')).toBe(cwd)
      scopes.push(path)
    }
    if (path === 'skills') return route.fulfill({ json: [skill('alpha-skill', '当前工程技能', 'C:/alpha'),
      skill('beta-skill', '其他工程技能', 'C:/beta'), skill('claude-skill', '其他运行器技能', 'C:/alpha', 'claude')] })
    if (path === 'skills/alpha-skill/files') return route.fulfill({ json: ['SKILL.md'] })
    if (path === 'skills/alpha-skill/file') {
      if (request.method() === 'PUT') {
        const edited = request.postDataJSON()
        expect(edited.name).toBe(resourceFile.name)
        expect(edited.mtime).toBe(resourceFile.mtime)
        expect(edited.text).toContain('保留未保存编辑')
        resourceFile = { ...resourceFile, text: edited.text, mtime: 2 }
      }
      return route.fulfill({ json: resourceFile })
    }
    if (path === 'memories') return route.fulfill({ json: { agents: [{ key: 'codex', label: 'Codex', switches: [], groups: [
      { key: 'codex/instructions', label: '指令组', items: [item('rules', '当前工程指令')] },
      { key: 'codex/memory', label: '记忆组', items: [item('recall', '当前工程记忆')] },
    ] }], types: {} } })
    if (path === 'memories/rules/file' || path === 'memories/recall/file') return route.fulfill({ json: {
      text: path.includes('rules') ? '# 当前工程指令正文' : '# 当前工程记忆正文', mtime: 1, editable: false,
    } })
    return route.fulfill({ status: 404 })
  })

  await page.goto('/resource-parent-fixture')
  const frame = page.getByTitle('灵网').contentFrame()
  const draft = frame.getByRole('textbox', { name: '消息', exact: true })
  await draft.fill('保留会话草稿')
  const tool = (name: string) => frame.getByRole('button', { name, exact: true }).and(frame.locator('[data-dock-button]'))
  const panel = (name: string) => frame.getByRole('complementary', { name, exact: true })
  const close = (name: string) => panel(name).getByRole('button', { name: '关闭面板' }).click()
  if (!isMobile) await expect(frame.getByRole('region', { name: '底部工具区' }).getByRole('button', { name: '工程技能' })).toBeVisible()
  await tool('工程技能').click()
  await expect(frame.getByRole('heading', { name: '当前工程技能正文', exact: true })).toBeVisible()
  await expect(panel('工程技能').getByRole('button', { name: '其他工程技能', exact: true })).toHaveCount(0)
  await expect(panel('工程技能').getByRole('button', { name: '其他运行器技能', exact: true })).toHaveCount(0)
  if (isMobile) await panel('工程技能').locator('summary').filter({ hasText: '文档目录' }).click()
  await expect(frame.getByRole('navigation', { name: 'Markdown 标题目录' })).toBeVisible()
  const editor = frame.frameLocator('iframe[title="Plate 正文编辑器"]').locator('[data-slate-editor][contenteditable="true"]')
  if (editorBuilt) {
    await frame.getByRole('button', { name: '编辑', exact: true }).click()
    await expect(frame.getByRole('button', { name: '保存', exact: true })).toBeEnabled()
    await editor.getByText('现有技能内容', { exact: true }).click()
    await editor.press('End')
    await page.keyboard.insertText('保留未保存编辑')
    await expect(editor).toContainText('保留未保存编辑')
    await expect.poll(() => editor.evaluate(() => {
      const session = new URL(location.href).searchParams.get('session')
      const plate = window as Window & { codeyunPlateSnapshot?: (session: string) => { markdown?: string } | null }
      return session ? plate.codeyunPlateSnapshot?.(session)?.markdown : undefined
    })).toContain('保留未保存编辑')
  }
  await close('工程技能')
  await expect(draft).toHaveValue('保留会话草稿')
  await tool('指令').click()
  await expect(frame.getByRole('heading', { name: '当前工程指令正文', exact: true })).toBeVisible()
  await close('指令')
  await tool('记忆').click()
  await expect(frame.getByRole('heading', { name: '当前工程记忆正文', exact: true })).toBeVisible()
  await close('记忆')
  await tool('工程技能').click()
  if (editorBuilt) {
    await expect(editor).toContainText('保留未保存编辑')
    await close('工程技能')
    if (!await frame.getByRole('complementary', { name: '会话列表', exact: true }).isVisible()) await tool('会话列表').click()
    page.once('dialog', async dialog => {
      expect(dialog.message()).toContain('没保存')
      await dialog.dismiss()
    })
    await frame.getByRole('link', { name: '目标会话', exact: false }).click()
    await expect.poll(() => frame.locator('body').evaluate(() => location.hash)).toBe('#sessions/codex/workbench')
    await tool('工程技能').click()
    await expect(editor).toContainText('保留未保存编辑')
    await frame.getByRole('button', { name: '保存', exact: true }).click()
    await expect(frame.getByText('现有技能内容保留未保存编辑', { exact: true })).toBeVisible()
    expect(resourceFile.mtime).toBe(2)
  }
  expect(checks).toBe(3)
  await expect.poll(() => scopes.slice()).toEqual(editorBuilt ? ['skills', 'memories', 'memories', 'skills'] : ['skills', 'memories', 'memories'])
})
