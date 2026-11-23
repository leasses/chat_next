import { chromium } from 'playwright'
import crypto from 'node:crypto'

// 多端：A 发消息 → B 登录同一账号 → 拉摘要 + 打开会话看到 A 的消息；标题同步
const PB = process.env.PB_URL || 'http://127.0.0.1:8090'
const email = 'multi' + Date.now() + '@test.local'
const password = 'multi-pass-123456'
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
  method: 'POST',
  headers: AH,
  body: JSON.stringify({ email, code_hash: codeHash, expires: new Date(Date.now() + 600000).toISOString(), used: false }),
})

const browser = await chromium.launch()

const SSE = (text, title) =>
  [
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${text}"}}`,
    `data: {"type":"message_delta","delta":{"stop_reason":"end_turn","title":"${title}"}}`,
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join('\n')

const mkPage = async (replyText) => {
  const ctx = await browser.newContext()
  await ctx.route('https://api.deepseek.com/**', (route) => {
    const u = route.request().url()
    if (u.includes('/models'))
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"data":[{"id":"deepseek-flash"}]}' })
    return route.fulfill({ status: 200, contentType: 'text/event-stream', body: SSE(replyText, 'Synced Title') })
  })
  return ctx.newPage()
}

const register = async (p) => {
  await p.goto(PB)
  await p.getByRole('tab', { name: '注册' }).click()
  await p.fill('#auth-email', email)
  await p.fill('#auth-password', password)
  await p.fill('#auth-confirm', password)
  await p.fill('#auth-code', code)
  await p.getByRole('button', { name: '注册并进入' }).click()
  await p.waitForSelector('textarea', { timeout: 25000 })
}
const loginExisting = async (p) => {
  await p.goto(PB)
  await p.fill('#auth-email', email)
  await p.fill('#auth-password', password)
  await p.getByRole('button', { name: '登录', exact: true }).click()
  await p.waitForSelector('textarea', { timeout: 25000 })
}

const A = await mkPage('reply on A')
await register(A)
// 设置 Key
await A.getByRole('button', { name: '设置' }).first().click()
await A.waitForTimeout(600)
await A.getByRole('tab', { name: '数据管理' }).click()
await A.waitForTimeout(300)
const ki = A.getByPlaceholder('请输入 API Key')
await ki.fill('sk-multi-fake')
await ki.press('Enter')
await A.waitForTimeout(1000)
await A.keyboard.press('Escape')
await A.waitForTimeout(400)
// 发送
await A.locator('textarea').first().fill('multi-device hello')
await A.locator('textarea').first().press('Control+Enter')
await A.waitForTimeout(9000)
check(await A.evaluate(() => document.body.innerText.includes('multi-device hello')), 'A 端发送成功')

// 直接给服务端记录写标题（模拟另一台设备改了标题），验证 B 的摘要合并
const users0 = await (await fetch(PB + '/api/collections/users/records?filter=' + encodeURIComponent(`email='${email}'`), { headers: AH })).json()
const uid0 = users0.items?.[0]?.id
const conv0 = await (await fetch(PB + '/api/collections/conversations/records?filter=' + encodeURIComponent(`user='${uid0}'`), { headers: AH })).json()
const recId = conv0.items?.[0]?.id
await fetch(PB + '/api/collections/conversations/records/' + recId, {
  method: 'PATCH', headers: AH,
  body: JSON.stringify({ title: 'Synced Title', base_crc: conv0.items[0].crc, off: conv0.items[0].size, diff_cipher: '', diff_crc: 0, new_crc: conv0.items[0].crc }),
})
check(!!recId, '服务端记录存在，已写标题')

// B 端
const B = await mkPage('reply on B')
await loginExisting(B)
await B.waitForTimeout(6000)
const bSessions = await B.evaluate(() => window.__ds_debug.get().sessions.map((s) => s.title))
check(bSessions.length >= 1, 'B 端拉到会话列表 ' + JSON.stringify(bSessions))
// 打开会话
const bSessions2 = await B.evaluate(() => window.__ds_debug.get().sessions.map((s) => ({id: s.id, title: s.title})))
await B.evaluate((id) => {
  const idx = window.__ds_debug.get().sessions.findIndex((s) => s.id === id)
  const items = Array.from(document.querySelectorAll('div')).filter((d) => d.className && d.className.includes('item'))
  items[idx]?.click()
}, bSessions2[0]?.id)
check(bSessions2[0]?.title === 'Synced Title', 'B 端看到同步后的标题: ' + JSON.stringify(bSessions2[0]?.title))
await B.waitForTimeout(5000)
check(await B.evaluate(() => document.body.innerText.includes('multi-device hello')), 'B 端打开会话看到 A 的消息')

await browser.close()
console.log(failed === 0 ? '\nMULTI PASSED' : '\nMULTI FAILED: ' + failed)
process.exit(failed ? 1 : 0)
