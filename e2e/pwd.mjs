import { chromium } from 'playwright'
import crypto from 'node:crypto'

// 改密码：服务端清空该用户全部 conversations；客户端 base 清空、sessions 明文保留；旧 token 失效
const PB = process.env.PB_URL || 'http://127.0.0.1:8090'
const email = 'pwd' + Date.now() + '@test.local'
const password = 'pwd-pass-123456'
const newPassword = 'pwd-pass-654321'
let failed = 0
const check = (ok, m) => {
  console.log((ok ? '  PASS ' : '  FAIL ') + m)
  if (!ok) failed++
}

const admin = await (
  await fetch(PB + '/api/admins/auth-with-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identity: 'admin@example.com', password: process.env.PB_ADMIN_PASSWORD || 'admin123456' }),
  })
).json()
const AH = { Authorization: admin.token, 'Content-Type': 'application/json' }
const settings = await (await fetch(PB + '/api/settings', { headers: AH })).json()
const code = '556677'
const codeHash = crypto.createHash('sha256').update(email + ':' + code + ':' + settings.meta.appName).digest('hex')
await fetch(PB + '/api/collections/verifications/records', {
  method: 'POST', headers: AH,
  body: JSON.stringify({ email, code_hash: codeHash, expires: new Date(Date.now() + 600000).toISOString(), used: false }),
})

const browser = await chromium.launch()
const ctx = await browser.newContext()
const SSE = [
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"pwd reply"}}',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","title":"Pwd Chat"}}',
  'data: {"type":"message_stop"}', '', '',
].join('\n')
await ctx.route('https://api.deepseek.com/**', (r) =>
  r.request().url().includes('/models')
    ? r.fulfill({ status: 200, contentType: 'application/json', body: '{"data":[{"id":"deepseek-flash"}]}' })
    : r.fulfill({ status: 200, contentType: 'text/event-stream', body: SSE })
)
const p = await ctx.newPage()
p.on('pageerror', (e) => console.log('[pageerror]', e.message))

await p.goto(PB)
await p.getByRole('tab', { name: '注册' }).click()
await p.fill('#auth-email', email)
await p.fill('#auth-password', password)
await p.fill('#auth-confirm', password)
await p.fill('#auth-code', code)
await p.getByRole('button', { name: '注册并进入' }).click()
await p.waitForSelector('textarea', { timeout: 25000 })

// set key + send
await p.getByRole('button', { name: '设置' }).first().click()
await p.waitForTimeout(600)
await p.getByRole('tab', { name: '数据管理' }).click()
await p.waitForTimeout(300)
const ki = p.getByPlaceholder('请输入 API Key')
await ki.fill('sk-pwd-fake')
await ki.press('Enter')
await p.waitForTimeout(1000)
await p.keyboard.press('Escape')
await p.waitForTimeout(400)
await p.locator('textarea').first().fill('pwd hello')
await p.locator('textarea').first().press('Control+Enter')
await p.waitForTimeout(9000)

const users = await (await fetch(PB + '/api/collections/users/records?filter=' + encodeURIComponent(`email='${email}'`), { headers: AH })).json()
const uid = users.items?.[0]?.id
const convBefore = await (await fetch(PB + '/api/collections/conversations/records?filter=' + encodeURIComponent(`user='${uid}'`), { headers: AH })).json()
check((convBefore.totalItems ?? 0) >= 1, '改密前服务端有会话 (n=' + (convBefore.totalItems ?? 0) + ')')
const tokenBefore = await p.evaluate(() => localStorage.getItem('pocketbase_auth') ? JSON.parse(localStorage.getItem('pocketbase_auth')).token : null)

// 打开设置 → 账号与同步 → 修改密码
await p.getByRole('button', { name: '设置' }).first().click()
await p.waitForTimeout(600)
await p.getByRole('tab', { name: '数据管理' }).click()
await p.waitForTimeout(400)
await p.getByRole('button', { name: '修改密码' }).click()
await p.waitForTimeout(500)
const pwdInputs = p.locator('input[type="password"]')
const cnt = await pwdInputs.count()
await pwdInputs.nth(cnt - 3).fill(password)
await pwdInputs.nth(cnt - 2).fill(newPassword)
await pwdInputs.nth(cnt - 1).fill(newPassword)
await p.getByRole('button', { name: '确定' }).click()
await p.waitForTimeout(6000)

// 服务端应清空
const convAfter = await (await fetch(PB + '/api/collections/conversations/records?filter=' + encodeURIComponent(`user='${uid}'`), { headers: AH })).json()
check((convAfter.totalItems ?? 0) === 0, '改密后服务端会话已清空 (n=' + (convAfter.totalItems ?? 0) + ')')

// 旧 token 应失效（auth-refresh 401）
if (tokenBefore) {
  const r = await fetch(PB + '/api/collections/users/auth-refresh', { method: 'POST', headers: { Authorization: tokenBefore } })
  check(r.status === 401, '旧 token 已失效 (auth-refresh ' + r.status + ')')
} else {
  check(false, '未能读取旧 token')
}

// 本机仍在主界面（sessions 明文保留），base 应清空
const state = await p.evaluate(() => ({
  hasTextarea: !!document.querySelector('textarea'),
  sessions: window.__ds_debug ? window.__ds_debug.get().sessions.length : -1,
}))
check(state.hasTextarea && state.sessions >= 1, '本机明文保留 (sessions=' + state.sessions + ')')

await browser.close()
console.log(failed === 0 ? '\nPWD PASSED' : '\nPWD FAILED: ' + failed)
process.exit(failed ? 1 : 0)
