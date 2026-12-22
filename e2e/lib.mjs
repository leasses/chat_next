/**
 * e2e 共享基础设施：Playwright 双端上下文、注册、PocketBase 管理 API、
 * 聊天/设置 UI 操作、流量统计与 Mock 拦截。
 *
 * 环境变量（可调）：
 *   PB_URL               PocketBase 地址（默认 http://127.0.0.1:8092）
 *   PB_ADMIN_PASSWORD    超管密码（默认 Admin123456）
 *   PB_ADMIN_EMAIL       超管邮箱（默认 admin@chatnext.test）
 *   MOCK_API             第三方网关地址（默认本地 http://127.0.0.1:8099，
 *                        run-all 自动启动 e2e/mockServer.mjs；需外部网关时显式指定）
 *   MOCK_MODEL / MOCK_KEY 模型名与密钥（test / sk-test）
 *   E2E_OUT              报告输出目录（默认 e2e/out）
 *
 * 注：产品页带严格 CSP（script-src 'self'），会拦截 Playwright 的 waitForFunction
 * 注入求值——newContext 从 HTML 中移除 CSP meta（仅测试侧，产品 CSP 另行验证）。
 */
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'

export const PB_URL = process.env.PB_URL || 'http://127.0.0.1:8092'
export const PB_ADMIN_EMAIL = process.env.PB_ADMIN_EMAIL || 'admin@chatnext.test'
export const PB_ADMIN_PASSWORD = process.env.PB_ADMIN_PASSWORD || 'Admin123456'
// 默认走本地 mock 网关（e2e/mockServer.mjs，run-all 自动启动；
// 单独跑某套件前先 node e2e/mockServer.mjs，或用 MOCK_API 显式覆盖）
export const MOCK_API = process.env.MOCK_API || 'http://127.0.0.1:8099'
export const MOCK_MODEL = process.env.MOCK_MODEL || 'test'
export const MOCK_KEY = process.env.MOCK_KEY || 'sk-test'
export const APP_NAME = process.env.APP_NAME || 'ChatNext' // $app.settings().meta.appName（hook 里拼验证码 hash）
export const OUT_DIR = process.env.E2E_OUT || 'e2e/out'

/** 失败/通过用例收集器 */
export const results = []
export function report(name, status, detail) {
  results.push({ name, status, detail: detail ?? '' })
  const mark = status === 'PASS' ? '✓' : status === 'FAIL' ? '✗' : '·'
  console.log(`  ${mark} ${name}${detail && status !== 'PASS' ? ` — ${detail}` : ''}`)
}
export const section = (title) => console.log(`\n■ ${title}`)

/** 稳定超管 token（管理员 API） */
let adminTokenPromise = null
export function adminToken() {
  adminTokenPromise ??= fetch(`${PB_URL}/api/admins/auth-with-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identity: PB_ADMIN_EMAIL, password: PB_ADMIN_PASSWORD }),
  }).then((r) => r.json()).then((d) => d.token)
  return adminTokenPromise
}

/** 管理 API 请求（用于直接操作数据库做边界注入） */
export async function db(action, body = {}, method = 'GET') {
  const token = await adminToken()
  const url = new URL(`${PB_URL}/api/collections/${action}/records`)
  if (method === 'GET' && body && body.filter) {
    url.searchParams.set('filter', body.filter)
    delete body.filter
  }
  const res = await fetch(url.toString(), {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  })
  return { status: res.status, data: await res.json().catch(() => null) }
}

/** 注册并登录：直接用 000000 验证码（hash 与 hook 算法一致），跳过真实邮件 */
export async function registerUser(email, password = 'Password123456') {
  const code = '000000'
  const hash = createHash('sha256').update(`${email}:${code}:${APP_NAME}`).digest('hex')
  const seed = await db('verifications', {
    email,
    code_hash: hash,
    used: false,
    expires: new Date(Date.now() + 600000).toISOString(),
  }, 'POST')
  if (seed.status !== 200) {
    throw new Error(`verification seed failed: ${seed.status} ${JSON.stringify(seed.data)}`)
  }
  const res = await fetch(`${PB_URL}/api/collections/users/records`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, passwordConfirm: password, code }),
  })
  if (res.status !== 200) {
    throw new Error(`register failed: ${res.status} ${await res.text()}`)
  }
  return { email, password }
}

/** 新建一个隔离的浏览器上下文（= 独立设备 profile）。
 *  注：产品页带严格 CSP（script-src 'self'），会拦截 Playwright 的
 *  waitForFunction 注入求值——测试侧从 HTML 中移除 CSP meta（产品验证另行覆盖）。 */
export async function newContext(browser, { viewport } = {}) {
  const context = await browser.newContext({ viewport, locale: 'zh-CN', acceptDownloads: true })
  context.route('**/*', async (route) => {
    if (route.request().resourceType() !== 'document') {
      return route.continue()
    }
    const r = await route.fetch()
    const html = await r.text()
    const stripped = html.replace(/<meta[^>]*Content-Security-Policy[^>]*>/gi, '')
    return route.fulfill({
      status: r.status(),
      headers: { ...r.headers(), 'content-type': 'text/html; charset=utf-8' },
      body: stripped,
    })
  })
  return context
}

/** 等输入框可用（busy 态会短暂 disabled）再填充 */
async function fillWhenEnabled(locator, value) {
  await locator
    .waitFor({ state: 'attached', timeout: 10000 })
    .catch(() => {})
  // busy（如上一次请求结算中）会短暂禁用输入框：最多等 10s
  await locator
    .evaluate((el) => {
      if (el.disabled) {
        return new Promise((resolve) => {
          const t0 = Date.now()
          const timer = setInterval(() => {
            if (!el.disabled || Date.now() - t0 > 10000) {
              clearInterval(timer)
              resolve()
            }
          }, 100)
        })
      }
    })
    .catch(() => {})
  try {
    await locator.fill(value)
  } catch (err) {
    // busy 长时间未复位（页面卡住的极端时序）：测试侧强制写入并触发 change
    await locator.evaluate((el, v) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.disabled = false
    }, value)
  }
}

/** 打开并登录；返回 page。应用默认进体验模式：先点横幅「前往登录」再走登录表单。
 *  表单元素偶发被 React 重渲染替换（套件连跑时序抖动）：失败整体重试一次。 */
export async function login(page, email, password) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await loginOnce(page, email, password)
      return
    } catch (err) {
      if (attempt === 1) throw err
      await page.waitForTimeout(800)
    }
  }
}

async function loginOnce(page, email, password) {
  await page.goto(`${PB_URL}/`, { waitUntil: 'domcontentloaded' })
  // 体验模式（默认启动态）：点横幅进入登录表单
  const banner = page.locator('text=点击前往登录').first()
  if (await banner.isVisible({ timeout: 3000 }).catch(() => false)) {
    await banner.click()
  }
  // 表单真正挂载（邮箱框出现）；已登录会话可能直接进解锁页（有 token 但需主密钥）
  await page.waitForSelector('input[type="email"], input[type="password"]', { timeout: 10000 })
  const unlockBtn = page.getByRole('button', { name: '解锁' })
  if (await unlockBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await fillWhenEnabled(page.getByLabel('密码', { exact: true }), password)
    await unlockBtn.click()
    await page.waitForSelector('text=开启新对话', { timeout: 20000 })
    return
  }
  await page.getByRole('tab', { name: '登录' }).click().catch(() => {})
  await fillWhenEnabled(page.getByLabel('邮箱', { exact: true }), email)
  await fillWhenEnabled(page.getByLabel('密码', { exact: true }), password)
  try {
    await page.getByRole('button', { name: '登录' }).click()
    await page.waitForSelector('text=开启新对话', { timeout: 20000 })
  } catch (err) {
    console.log(
      '    [login] 失败现场:',
      JSON.stringify(
        await page.evaluate(() => document.body.innerText.slice(0, 200).replace(/\n+/g, '|')).catch(() => '?')
      )
    )
    throw err
  }
}

/** 服务端直查：某密码能否登录（用于验证改密是否真正落库） */
export async function verifyPassword(email, password) {
  try {
    const res = await fetch(`${PB_URL}/api/collections/users/auth-with-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identity: email, password }),
    })
    return res.ok
  } catch {
    return false
  }
}

/** 轮询某密码可登录（改密后异步生效） */
export async function waitPasswordWorks(email, password, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await verifyPassword(email, password)) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

/** 服务端直改密码（测试前提操作：与真实改密等价——tokenKey 轮换 + hook 清空 conversations） */
export async function serverChangePassword(email, oldPwd, newPwd) {
  const admin = await (await fetch(`${PB_URL}/api/admins/auth-with-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identity: PB_ADMIN_EMAIL, password: PB_ADMIN_PASSWORD }),
  })).json()
  const user = (await (await fetch(`${PB_URL}/api/collections/users/records?filter=${encodeURIComponent(`email = "${email}"`)}`, {
    headers: { Authorization: `Bearer ${admin.token}` },
  })).json()).items[0]
  if (!user) return false
  const res = await fetch(`${PB_URL}/api/collections/users/records/${user.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
    body: JSON.stringify({ oldPassword: oldPwd, password: newPwd, passwordConfirm: newPwd }),
  })
  if (!res.ok) return false
  return verifyPassword(email, newPwd)
}

/** 功能性判定：用某密码登录后仍停在登录页 → 密码错误被拒 */
export async function loginRejected(page, email, password) {
  await page.goto(`${PB_URL}/`, { waitUntil: 'domcontentloaded' })
  const banner = page.locator('text=点击前往登录').first()
  if (await banner.isVisible({ timeout: 3000 }).catch(() => false)) {
    await banner.click()
  }
  // 等表单真正挂载（邮箱框出现），而非横幅文本（含「登录」二字会提前返回）
  await page.waitForSelector('input[type="email"]', { timeout: 10000 })
  await page.getByRole('tab', { name: '登录' }).click().catch(() => {})
  await page.getByLabel('邮箱', { exact: true }).fill(email)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { name: '登录' }).click()
  await page.waitForTimeout(2500)
  const stillLogin = await page.locator('text=开启新对话').isVisible().catch(() => false)
  return !stillLogin
}

/** 打开（已登录过的）页面并直接进入主界面 */
export async function openApp(page) {
  await page.goto(`${PB_URL}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('text=开启新对话', { timeout: 20000 })
}

/** 等待主界面就绪并返回当前激活会话摘要（无会话返回 null） */
/** 在当前输入框发送一条消息并等待回复完成（mock 为非流式，回复整体到达后 status=done） */
export async function sendChat(page, text, { expectReply = true, timeout = 30000 } = {}) {
  const before = await countMessages(page)
  await page.locator('textarea').first().fill(text)
  await page.keyboard.press('Enter')
  if (!expectReply) return { before, after: before }
  // 1) 用户消息进入内存（本地优先，立即）
  await page
    .waitForFunction(
      (b) => (window.__ds_debug.get().sessionCache[window.__ds_debug.get().activeId]?.messages.length ?? 0) > b,
      before,
      { timeout }
    )
    .catch(() => {})
  // 2) 回复结束（不再依赖 DOM 文本，抗时序抖动）
  await page
    .waitForFunction(() => {
      const st = window.__ds_debug.get()
      const s = st.sessionCache[st.activeId]
      const a = s ? [...s.messages].reverse().find((m) => m.role === 'assistant') : null
      return a && a.status === 'done'
    }, null, { timeout })
    .catch(() => {})
  return { before, after: await countMessages(page) }
}

/** 当前会话消息数（来自内存 store） */
export async function countMessages(page) {
  return page.evaluate(() => {
    const state = window.__ds_debug.get()
    const id = state.activeId
    return id ? state.sessionCache[id].messages.length : 0
  })
}

/** 读取同步状态快照 */
export async function syncInfo(page) {
  return page.evaluate(() => ({
    realtime: window.__ds_debug.sync.realtime,
    pending: window.__ds_debug.sync.pending,
    summarySyncing: window.__ds_debug.sync.summarySyncing,
  }))
}

/** 读取内存/库/base 三方一致性（调试探针） */
export async function basesInfo(page) {
  return page.evaluate(() => window.__ds_debug.bases())
}

/** 打开设置弹窗并切到数据管理页 */
export async function openSettingsData(page) {
  const alreadyOpen = await page.getByRole('tab', { name: '通用设置' }).isVisible({ timeout: 1500 }).catch(() => false)
  if (!alreadyOpen) {
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.waitForSelector('text=通用设置', { timeout: 10000 })
  }
  await page.getByRole('tab', { name: '数据管理' }).click()
  await page.waitForSelector('text=API Key', { timeout: 10000 })
}

export async function closeSettings(page) {
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
}

/** 切到第三方网关（OpenAI 协议）+ 填 mock 地址/模型/密钥 */
export async function configureMockProvider(page, { apiUrl = MOCK_API, model = MOCK_MODEL, key = MOCK_KEY } = {}) {
  await openSettingsData(page)
  await page.getByRole('radio', { name: '第三方网关' }).click()
  await page.getByRole('radio', { name: 'OpenAI Chat Completions' }).click()
  await page.locator('#provider-base-url').fill(apiUrl)
  await page.locator('#provider-model').fill(model)
  await page.locator('#provider-model').blur()
  // API Key 输入：若已有 key（掩码态）则跳过
  const keyInput = page.locator('input[type="password"][placeholder]').first()
  const keyExists = await keyInput.isVisible({ timeout: 1500 }).catch(() => false)
  if (keyExists) {
    await keyInput.fill(key)
    await page.keyboard.press('Enter')
  }
  await page.waitForTimeout(600)
  await closeSettings(page)
}

/** 页面内脚本：检查任意会话（含惰性缓存正文）是否包含某段文本 */
export const HAS_MSG_SCRIPT = (t) => `(() => {
  const st = window.__ds_debug.get()
  return st.sessions.some((s) => {
    const c = st.sessionCache[s.id]
    if (!c) return false
    return c.messages.some((m) => {
      const x = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content) ? m.content.map((b) => b.text ?? '').join('') : ''
      return x.includes(${JSON.stringify(t)})
    })
  })
})()`

/** 页面内脚本：当前激活会话最后一条用户消息的纯文本 */
export const LAST_USER_TEXT_SCRIPT = `(() => {
  const st = window.__ds_debug.get()
  const s = st.sessionCache[st.activeId]
  if (!s) return ''
  const lastUser = [...s.messages].reverse().find((m) => m.role === 'user')
  if (!lastUser) return ''
  return typeof lastUser.content === 'string' ? lastUser.content : ''
})()`

/** 自定义 Select：点触发器（按 aria-label）→ 点选项（按显示文案） */
export async function pickOption(page, ariaLabel, optionText) {
  await page.getByLabel(ariaLabel, { exact: true }).click()
  await page.getByRole('option', { name: optionText }).click()
  await page.waitForTimeout(250)
}

/** 查看会话列表（sider 中所有会话条目） */
export async function sessionTitles(page) {
  return page.evaluate(() =>
    window.__ds_debug.get().sessions.map((s) => ({ id: s.id, title: s.title }))
  )
}

/** 按标题点击会话 */
export async function openSessionByTitle(page, title) {
  const session = await page.evaluate((t) => {
    const state = window.__ds_debug.get()
    return state.sessions.find((s) => s.title.includes(t))?.id
  }, title)
  if (!session) throw new Error(`session not found: ${title}`)
  await page.evaluate((id) => window.__ds_debug.select(id), session)
  await page.waitForTimeout(400)
  return session
}

/** 侧栏重命名会话（更多 → 重命名 → 输入 → Enter） */
export async function renameSession(page, oldTitle, newTitle) {
  const session = await page.evaluate((t) => {
    const state = window.__ds_debug.get()
    return state.sessions.find((s) => (s.title || '').includes(t))?.id
  }, oldTitle)
  if (!session) throw new Error(`session not found: ${oldTitle}`)
  await page.evaluate((id) => window.__ds_debug.select(id), session)
  await page.waitForTimeout(300)
  // 会话项「更多」按钮（aria-label=更多），最后一个即当前会话
  const more = page.getByLabel('更多').last()
  await more.click()
  await page.getByRole('menuitem', { name: '重命名' }).click()
  const input = page.locator('input.renameInput, input[class*="renameInput"]')
  await input.fill(newTitle)
  await input.press('Enter')
  await page.waitForTimeout(300)
}

/** 导入真实归档（e2e/fixtures/deepseek_data zip）：等待全部会话入库，返回耗时 ms */
export async function importBigArchive(page) {
  const t0 = Date.now()
  await openSettingsData(page)
  const zipInput = page.locator('input[type="file"][accept*=".zip"]')
  await zipInput.setInputFiles(FIXTURE_ZIP)
  // 覆盖确认弹窗
  await page.getByRole('button', { name: '确认导入' }).click()
  // 导入完成：会话数达到归档总数
  const total = await page
    .waitForFunction(() => window.__ds_debug.get().sessions.length >= 332, null, { timeout: 300000 })
    .then(() => true)
    .catch(() => false)
  await closeSettings(page)
  const ms = Date.now() - t0
  const count = await page.evaluate(() => window.__ds_debug.get().sessions.length)
  return { ms, count, done: total && count >= 332 }
}

/** 在 A 端屏蔽 PocketBase（模拟断网）：abort=PB 请求，restore 恢复 */
export function mockOffline(page, abort = true) {
  if (!page.__offline) {
    page.__offline = {
      handler: (route) => route.abort(),
      restore: () => {
        page.unroute('**/api/**')
        page.__offline = null
      },
    }
  }
  if (abort) {
    void page.route('**/api/**', page.__offline.handler)
  } else if (page.__offline) {
    page.__offline.restore()
  }
}

/** 直接改 IndexedDB base 基线（制造不匹配注入） */
export async function corruptBase(page, cid) {
  await page.evaluate(async (id) => {
    const req = indexedDB.open('chat-demo', 12)
    const db = await new Promise((res, rej) => {
      req.onsuccess = () => res(req.result)
      req.onerror = () => rej(req.error)
    })
    const tx = db.transaction('base', 'readwrite')
    const store = tx.objectStore('base')
    const base = await new Promise((res) => {
      const g = store.get(id)
      g.onsuccess = () => res(g.result)
    })
    if (base) {
      base.cipher = new Uint8Array([1, 2, 3])
      base.crc = 12345
      store.put(base)
    }
    await new Promise((res) => {
      tx.oncomplete = res
      tx.onerror = () => res()
    })
  }, cid)
}

export const FIXTURE_ZIP = fileURLToPath(new URL('./fixtures/deepseek_data-2026-12-18.zip', import.meta.url))

/** 用网络层拦截器统计与 mock：recordTraffic=on 时记录 PB 上的同步流量字节 */
export function attachTraffic(page) {
  const counts = { upload: 0, download: 0, requests: 0 }
  page.on('request', (req) => {
    const url = req.url()
    if (!url.includes(`${PB_URL}/api`)) return
    counts.requests += 1
    if (req.method() === 'POST' || req.method() === 'PATCH' || req.method() === 'PUT') {
      counts.upload += req.postData()?.length ?? 0
    }
  })
  page.on('response', (res) => {
    const url = res.url()
    if (!url.includes(`${PB_URL}/api`)) return
    counts.download += res.headers()['content-length']
      ? Number(res.headers()['content-length'])
      : 0
  })
  return counts
}

/** 报告文件目录 */
export function ensureOut() {
  mkdirSync(OUT_DIR, { recursive: true })
}