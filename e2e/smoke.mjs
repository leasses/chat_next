import { chromium } from 'playwright'
import crypto from 'node:crypto'

// 冒烟测试：新同步引擎（file cipher + diff 拼接）
const PB = process.env.PB_URL || 'http://127.0.0.1:8090'
const email = 'smoke' + Date.now() + '@test.local'
const password = 'smoke-pass-123456'
let failed = 0
const check = (ok, m) => {
  console.log((ok ? '  PASS ' : '  FAIL ') + m)
  if (!ok) failed++
}

// 直接建号的验证码记录需要超管
const admin = await (
  await fetch(PB + '/api/admins/auth-with-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identity: 'admin@example.com', password: process.env.PB_ADMIN_PASSWORD || 'admin123456' }),
  })
).json()
const AH = { Authorization: admin.token, 'Content-Type': 'application/json' }

// 预置注册验证码（与 incremental.mjs 同法），供 UI 注册时校验
const settings = await (await fetch(PB + '/api/settings', { headers: AH })).json()
const code = '556677'
const codeHash = crypto.createHash('sha256').update(email + ':' + code + ':' + settings.meta.appName).digest('hex')
await fetch(PB + '/api/collections/verifications/records', {
  method: 'POST',
  headers: AH,
  body: JSON.stringify({
    email,
    code_hash: codeHash,
    expires: new Date(Date.now() + 600000).toISOString(),
    used: false,
  }),
})

const browser = await chromium.launch()
const SSE = [
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"mocked reply"}}',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","title":"Smoke Chat"}}',
  'data: {"type":"message_stop"}',
  '',
  '',
].join('\n')
const mkPage = async () => {
  const ctx = await browser.newContext()
  await ctx.route('https://api.deepseek.com/**', (route) => {
    const u = route.request().url()
    if (u.includes('/models'))
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"data":[{"id":"deepseek-flash"}]}' })
    return route.fulfill({ status: 200, contentType: 'text/event-stream', body: SSE })
  })
  return ctx.newPage()
}
const login = async (p, reg) => {
  await p.goto(PB)
  if (reg) await p.getByRole('tab', { name: '注册' }).click()
  await p.fill('#auth-email', email)
  await p.fill('#auth-password', password)
  if (reg) {
    await p.fill('#auth-confirm', password)
    await p.fill('#auth-code', code)
  }
  await p.getByRole('button', { name: reg ? '注册并进入' : '登录', exact: true }).click()
  // 登录后应自动进入主界面（新流程：login 直接派发密钥并 enterReady）
  await p.waitForSelector('textarea', { timeout: 25000 })
}

const A = await mkPage()
await login(A, true)
check(true, 'A 注册并自动进入主界面（免二次解锁）')
// 用管理员查该 email 的用户 id
const users = await (await fetch(PB + '/api/collections/users/records?filter=' + encodeURIComponent(`email='${email}'`), { headers: AH })).json()
const userId = users.items?.[0]?.id
check(!!userId, '获取测试用户 id')

// 先通过设置弹窗写入 API Key（sendMessage 需要 apiKey，否则 ensureApiKey 拦截）
await A.getByRole('button', { name: '设置' }).first().click()
await A.waitForTimeout(700)
await A.getByRole('tab', { name: '数据管理' }).click()
await A.waitForTimeout(400)
const keyInput = A.getByPlaceholder('请输入 API Key')
await keyInput.fill('sk-smoke-fake-key')
await keyInput.press('Enter')
await A.waitForTimeout(1200)
await A.keyboard.press('Escape')
await A.waitForTimeout(600)

// 发送一条消息
await A.locator('textarea').first().fill('hello from smoke A')
await A.waitForTimeout(200)
await A.locator('textarea').first().press('Control+Enter')
await A.waitForTimeout(9000)
check(await A.evaluate(() => document.body.innerText.includes('hello from smoke A')), 'A 端消息可见')

// 校验服务端：conversations 有记录、cipher 为文件、无明文
const conv = await (await fetch(PB + '/api/collections/conversations/records?filter=' + encodeURIComponent(`user='${userId}'`), { headers: AH })).json()
check((conv.totalItems ?? 0) >= 1, '会话记录已上传 (n=' + (conv.totalItems ?? 0) + ')')
const rec = conv.items?.[0]
check(!!rec && typeof rec.cipher === 'string' && rec.cipher.length > 0, 'cipher 是文件字段: ' + JSON.stringify(rec?.cipher))
check(!!rec && rec.size > 0 && typeof rec.crc === 'number', `size=${rec?.size} crc=${rec?.crc}`)

// 下载文件，校验是密文（非明文）
if (rec?.cipher) {
  const buf = Buffer.from(
    await (await fetch(`${PB}/api/files/conversations/${rec.id}/${rec.cipher}`, { headers: AH })).arrayBuffer()
  )
  check(buf.length === rec.size, `文件大小与 size 一致 (${buf.length})`)
  check(!buf.includes(Buffer.from('hello from smoke A')), '服务端密文不含聊天明文')
}

// 第二条消息：应走 update diff 拼接（size 变大，title 可能更新）
const sizeBefore = rec?.size ?? 0
await A.locator('textarea').first().fill('second message')
await A.waitForTimeout(200)
await A.locator('textarea').first().press('Control+Enter')
await A.waitForTimeout(9000)
check(await A.evaluate(() => document.body.innerText.includes('second message')), 'A 端第二条消息可见')
const conv2 = await (await fetch(PB + '/api/collections/conversations/records?filter=' + encodeURIComponent(`user='${userId}'`), { headers: AH })).json()
const rec2 = conv2.items?.[0]
check((rec2?.size ?? 0) > sizeBefore, `增量拼接生效：size ${sizeBefore} → ${rec2?.size}`)
check(rec2?.id === rec?.id, '同一记录被 PATCH（未新建）')

await browser.close()
console.log(failed === 0 ? '\nSMOKE PASSED' : '\nSMOKE FAILED: ' + failed)
process.exit(failed ? 1 : 0)
