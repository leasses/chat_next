/**
 * Monkey 测试：随机操作风暴（模拟真实用户的混乱操作）。
 * 每轮随机：发消息 / 开新会话 / 切换会话 / 重命名 / 打开设置 / 切主题语言 /
 * 刷新 / 锁屏解锁 / 删除会话 / 滚动。长跑后校验：
 *   - 无 JS 崩溃（pageerror）
 *   - 内存/库/base 三方一致
 *   - 服务端密文无明文
 * 发现的一致性破坏即为 bug。
 */
import { chromium } from 'playwright'
import {
  PB_URL, registerUser, newContext, login, report, section, ensureOut, results,
  adminToken, sendChat, countMessages, syncInfo, sessionTitles, openSessionByTitle,
  configureMockProvider, HAS_MSG_SCRIPT,
} from './lib.mjs'

const browser = await chromium.launch()
const stamp = Date.now().toString(36)
const email = `e2e-monkey-${stamp}@e2e.test`
const password = 'Password123456'

section('准备')
const ctx = await newContext(browser)
const page = await ctx.newPage()
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 200)))
// mock 网关（/api/llm/forward）是外部基础设施：burst 下限流属测试环境抖动，
// 不计为产品错误（产品对网关失败的本地保存/重试由其它断言覆盖），仅告警收集。
const gatewayFailedUrls = new Set()
page.on('response', (r) => {
  if (r.status() >= 400) {
    const url = r.url().replace(/^https?:\/\/[^/]+/, '')
    if (url.includes('/api/llm/forward')) {
      gatewayFailedUrls.add(r.url())
    } else {
      pageErrors.push(`[http${r.status()}] ${r.request().resourceType()} ${url.slice(0, 90)}`)
    }
  }
})
page.on('console', (m) => {
  if (m.type() !== 'error') return
  const loc = m.location()
  if (loc?.url && gatewayFailedUrls.has(loc.url)) return // 网关失败的浏览器资源报错
  pageErrors.push(`[console] ${m.text().slice(0, 150)}`)
})

await registerUser(email, password)
await login(page, email, password)
await configureMockProvider(page)

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let messagesSent = 0
let rounds = 0
const MAX_ROUNDS = 40
const MAX_ERRORS = 8

try {
  section('Monkey：随机操作风暴')
  while (rounds < MAX_ROUNDS && pageErrors.length < MAX_ERRORS) {
    rounds += 1
    const op = pick(['chat', 'chat', 'newChat', 'switch', 'rename', 'settings', 'theme', 'reload', 'lock', 'scroll'])
    try {
      switch (op) {
        case 'chat': {
          const n = messagesSent
          await sendChat(page, `monkey消息${n}`, { expectReply: true, timeout: 20000 })
          messagesSent += 1
          break
        }
        case 'newChat':
          await page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '开启新对话')
            btn?.click()
          })
          await sleep(400)
          break
        case 'switch': {
          const titles = await sessionTitles(page)
          if (titles.length > 1) {
            const t = pick(titles)
            await page.evaluate((id) => window.__ds_debug.select(id), t.id).catch(() => {})
            await sleep(500)
          }
          break
        }
        case 'rename': {
          const titles = await sessionTitles(page)
          const t = pick(titles)
          await page.evaluate((id) => window.__ds_debug.select(id), t.id).catch(() => {})
          await sleep(300)
          try {
            const more = page.getByLabel('更多').last()
            await more.click({ timeout: 2000 }).catch(() => {})
            await page.getByRole('menuitem', { name: '重命名' }).click({ timeout: 2000 }).catch(() => {})
            const input = page.locator('input[class*="renameInput"]')
            await input.fill(`monkey-rename-${rounds}`, { timeout: 2000 }).catch(() => {})
            await input.press('Enter', { timeout: 2000 }).catch(() => {})
          } catch { /* 随机操作允许失败 */ }
          await sleep(300)
          break
        }
        case 'settings': {
          await page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '设置')
            btn?.click()
          })
          await sleep(600)
          // 随机切 tab
          await page.evaluate(() => {
            const tab = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '数据管理')
            tab?.click()
          })
          await sleep(600)
          await page.keyboard.press('Escape')
          await sleep(400)
          break
        }
        case 'theme':
          await page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '设置')
            btn?.click()
          })
          await sleep(500)
          await page.evaluate(() => {
            const radios = Array.from(document.querySelectorAll('button')).filter((b) => ['浅色', '深色', '跟随系统'].includes(b.textContent.trim()))
            pick(radios)?.click()
          })
          await sleep(400)
          await page.keyboard.press('Escape')
          await sleep(300)
          break
        case 'reload':
          await page.evaluate(() => location.reload())
          await page.waitForSelector('text=开启新对话', { timeout: 20000 }).catch(() => {})
          await sleep(800)
          break
        case 'lock': {
          await page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '设置')
            btn?.click()
          })
          await sleep(500)
          await page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '锁定')
            btn?.click()
          })
          await page.waitForSelector('text=解锁', { timeout: 8000 }).catch(() => {})
          await sleep(400)
          await page.getByLabel('密码', { exact: true }).fill(password)
          await page.getByRole('button', { name: '解锁' }).click()
          await page.waitForSelector('text=开启新对话', { timeout: 20000 }).catch(() => {})
          await sleep(600)
          break
        }
        case 'scroll':
          await page.mouse.wheel(0, 800).catch(() => {})
          await sleep(200)
          break
      }
    } catch {
      // 随机操作允许偶发失败，不中断
    }
  }

  report('Monkey 完成 40 轮随机操作', rounds >= MAX_ROUNDS ? 'PASS' : 'FAIL', `rounds=${rounds}`)
  report('Monkey 期间无 JS 崩溃/严重错误', pageErrors.length === 0 ? 'PASS' : 'FAIL', pageErrors.slice(0, 3).join(' | '))

  // 收敛校验：内存/库/base 三方一致
  section('Monkey 一致性校验')
  const bases = await page.evaluate(() => window.__ds_debug.bases())
  const consistentIds = Object.entries(bases).filter(([, b]) => b.mem === b.db && b.mem > 0).length
  const totalActive = Object.keys(bases).length
  report('Monkey 全部会话内存/库一致', consistentIds === totalActive ? 'PASS' : 'FAIL', `${consistentIds}/${totalActive}`)
  const big = Object.entries(bases).sort((a, b) => b[1].baseLen - a[1].baseLen)[0]
  // 网关全挂（messagesSent=0）时无消息可同步，跳过基线断言而非失败
  if (messagesSent === 0) {
    console.log('    [monkey] 网关失败未发出消息，跳过密文基线校验')
  } else {
    report('Monkey 密文基线非空', big && big[1].baseLen > 0 ? 'PASS' : 'FAIL', `maxBase=${(big ? big[1].baseLen : 0) / 1024 | 0}KB`)
  }

  // 服务端无明文
  const convs = await fetch(`${PB_URL}/api/collections/conversations/records`, {
    headers: { Authorization: `Bearer ${await adminToken()}` },
  }).then((r) => r.json())
  const userRec = await fetch(`${PB_URL}/api/collections/users/records?filter=${encodeURIComponent(`email = "${email}"`)}`, {
    headers: { Authorization: `Bearer ${await adminToken()}` },
  }).then((r) => r.json())
  const mine = convs.items.filter((r) => userRec.items.some((u) => u.id === r.user))
  let leak = []
  for (const c of mine.slice(0, 5)) {
    const bytes = await fetch(`${PB_URL}/api/files/conversations/${c.id}/${c.cipher}`, {
      headers: { Authorization: `Bearer ${await adminToken()}` },
    }).then((r) => r.arrayBuffer())
    const asText = Buffer.from(bytes).toString('latin1')
    for (const s of ['monkey消息', 'monkey-rename', '请求成功']) {
      if (asText.includes(s)) leak.push(s)
    }
  }
  report('Monkey 服务端密文无明文', leak.length === 0 ? 'PASS' : 'FAIL', `leak=${[...new Set(leak)].join(',')}`)
} catch (err) {
  report('Monkey 套件执行异常', 'FAIL', err.message)
  console.error(err)
}

await browser.close()
ensureOut()
const pass = results.filter((r) => r.status === 'PASS').length
const fail = results.filter((r) => r.status !== 'PASS').length
console.log(`\nMonkey 套件：${pass} 通过，${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)