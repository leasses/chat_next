/**
 * 体验模式测试（D 系列）：
 *   - 打开网站直接进体验模式（不是登录页），无加密、零密码
 *   - 本地聊天可用、数据落 IndexedDB、横幅常驻可点登录
 *   - 登录后对账：云端 0 会话 → 体验模式数据原样保留；
 *     云端有同 cid → 本地清空、懒加载拉云端版本
 *   - 退出登录回体验模式（本地已清）
 */
import { chromium } from 'playwright'
import {
  PB_URL, registerUser, newContext, login, report, section, ensureOut, results,
  adminToken, db, sendChat, openSessionByTitle, HAS_MSG_SCRIPT,
  configureMockProvider,
} from './lib.mjs'

const browser = await chromium.launch()
const stamp = Date.now().toString(36)
const email = `e2e-demo-${stamp}@e2e.test`
const password = 'Password123456'

section('准备')
const ctx = await newContext(browser)
const page = await ctx.newPage()
await registerUser(email, password)

try {
  // ---------- D1：打开网站直接体验模式 ----------
  section('D1 打开网站直接进体验模式（无登录页）')
  {
    await page.goto(`${PB_URL}/`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('text=开启新对话', { timeout: 20000 }).catch(() => {})
    const banner = await page.locator('text=当前未登录，无法同步会话').isVisible().catch(() => false)
    const onChatInput = await page.locator('textarea').isVisible().catch(() => false)
    report('D1 打开即体验模式（无登录页、横幅常驻）', banner && onChatInput ? 'PASS' : 'FAIL', `banner=${banner} input=${onChatInput}`)
    // 体验模式下配置 mock 通道（本地保存设置，不上云）
    await configureMockProvider(page)
    await sendChat(page, '体验模式本地消息')
    await page.waitForTimeout(1200)
    const hasLocal = await page.evaluate(() => window.__ds_debug.get().sessions.length >= 1).catch(() => false)
    report('D1 体验模式本地发消息成功', hasLocal ? 'PASS' : 'FAIL', '')
    // 可在体验模式下继续聊天（消息落本地）
    await sendChat(page, '体验模式第二条')
    await page.waitForTimeout(800)
    const two = await page.evaluate(() => window.__ds_debug.get().sessions.length)
    report('D1 体验模式第二条消息（本地持久）', two >= 1 ? 'PASS' : 'FAIL', `sessions=${two}`)
  }

  // ---------- D2：刷新后仍在体验模式、本地数据还在（无密码） ----------
  section('D2 刷新免密码回到体验模式')
  {
    await page.evaluate(() => location.reload())
    await page.waitForSelector('text=开启新对话', { timeout: 20000 }).catch(() => {})
    // API Key 只在内存：重载后需重新配置通道（真实产品行为）
    await configureMockProvider(page)
    const banner = await page.locator('text=当前未登录，无法同步会话').isVisible().catch(() => false)
    const hasSession = await page.evaluate(() => window.__ds_debug.get().sessions.length >= 1).catch(() => false)
    report('D2 刷新后仍体验模式（未要求密码）', banner ? 'PASS' : 'FAIL', '')
    report('D2 本地数据保留', hasSession ? 'PASS' : 'FAIL', '')
  }

  // ---------- D3：云端 0 会话时登录 → 体验模式数据保留 ----------
  section('D3 云空登录：体验数据原样保留')
  {
    await page.locator('text=点击前往登录').first().click()
    await page.waitForSelector('input[type="email"]', { timeout: 10000 })
    // banner 点击后已在登录表单：不要 goto（会重置回 demo），直接填
    await page.getByLabel('邮箱', { exact: true }).fill(email)
    await page.getByLabel('密码', { exact: true }).fill(password)
    await page.getByRole('button', { name: '登录' }).click()
    await page.waitForSelector('text=开启新对话', { timeout: 20000 })
    const bannerGone = await page.locator('text=当前未登录，无法同步会话').isVisible().catch(() => false)
    // 云端 0 会话 → 体验模式的本地数据原样保留（不误清）
    await page.waitForTimeout(2000)
    const sessions = await page.evaluate(() => window.__ds_debug.get().sessions.length)
    report('D3 登录后横幅消失', !bannerGone ? 'PASS' : 'FAIL', '')
    report('D3 云端 0 会话：体验数据原样保留', sessions >= 1 ? 'PASS' : 'FAIL', `sessions=${sessions}`)
    const seesLocal = await page.evaluate(async () => {
      const st = window.__ds_debug.get()
      const first = st.sessions[0]
      if (!first) return false
      window.__ds_debug.select(first.id)
      await new Promise((r) => setTimeout(r, 1500))
      const st2 = window.__ds_debug.get()
      const c = st2.sessionCache[first.id]
      return c ? c.messages.some((m) => typeof m.content === 'string' && m.content.includes('体验模式本地消息')) : false
    }).catch(() => false)
    report('D3 体验模式消息仍可读（未清空未加密重写）', seesLocal ? 'PASS' : 'FAIL', '')
    // 新建会话发送消息并上云（确定性：独立 cid 的新记录）
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '开启新对话')
      btn?.click()
    })
    await page.waitForTimeout(500)
    await sendChat(page, '登录后同步消息')
    await page.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    const userRec = (await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0]
    const convs = await fetch(
      `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRec.id}"`)}&_limit=200`,
      { headers: { Authorization: `Bearer ${await adminToken()}` } }
    ).then((r) => r.json())
    report('D3 登录后消息上云', convs.items.length >= 1 ? 'PASS' : 'FAIL', `server=${convs.items.length}`)
  }

  // ---------- D4：云端有同 cid → 本地清空、懒加载云端版本 ----------
  section('D4 云端同 cid：本地作废、拉云端版本')
  {
    // D3 已把体验模式会话（cid X）同步上云。现在锁定 → 解锁 → 重新登录链路：
    // enterReady 的对账检测到云端有同 cid → 删除本地同 cid → 懒加载自动拉云端版本
    const localCid = await page.evaluate(() => window.__ds_debug.get().sessions[0].id)
    // 锁定（保留本地数据与 token，清 sessionStorage 密钥）
    await page.evaluate(() => sessionStorage.removeItem('chat-demo:master-key'))
    await page.evaluate(() => location.reload())
    await page.waitForSelector('text=解锁', { timeout: 15000 }).catch(() => {})
    // 用密码解锁（对账在 enterReady 内执行）
    await page.getByLabel('密码', { exact: true }).fill(password)
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '解锁')
      btn?.click()
    })
    await page.waitForSelector('text=开启新对话', { timeout: 20000 }).catch(() => {})
    await page.waitForTimeout(2500)
    // 打开原 cid（本地已删 → 懒加载拉云端版本）
    await page.evaluate((id) => window.__ds_debug.select(id), localCid)
    await page.waitForTimeout(2500)
    // 正文验证（直接读 IndexedDB，避免会话缓存被 trim 影响判定）
    const d4Text = await page.evaluate(async (cid) => {
      const req = indexedDB.open('chat-demo', 12)
      const dbi = await new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error) })
      const rec = await new Promise((res) => {
        const tx = dbi.transaction('sessions', 'readonly')
        const r = tx.objectStore('sessions').get(cid)
        r.onsuccess = () => res(r.result)
        r.onerror = () => res(null)
      })
      if (!rec) return ''
      return (rec.messages ?? [])
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .join('\n')
    }, localCid).catch(() => '')
    const seesCloud = d4Text.includes('登录后同步消息')
    report('D4 云端同 cid：本地清空后懒加载到云端版本', seesCloud ? 'PASS' : 'FAIL', '')
    // 服务端确认：该 cid 只有一条记录（本地副本未重复推送）
    const userRec = (await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0]
    const convs = await fetch(
      `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRec.id}"`)}&_limit=200`,
      { headers: { Authorization: `Bearer ${await adminToken()}` } }
    ).then((r) => r.json())
    const recs = convs.items.filter((r) => r.cid === localCid)
    report('D4 服务端同 cid 记录唯一', recs.length === 1 ? 'PASS' : 'FAIL', `records=${recs.length}`)
  }

  // ---------- D5：退出登录回体验模式、本地已清 ----------
  section('D5 退出登录回体验模式')
  {
    // 打开设置 → 数据管理分组 → 退出登录
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '设置')
      btn?.click()
    })
    await page.waitForTimeout(600)
    await page.evaluate(() => {
      const tab = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '数据管理')
      tab?.click()
    })
    await page.waitForTimeout(600)
    await page.evaluate(async () => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '退出登录')
      if (btn) {
        btn.click()
        await new Promise((r) => setTimeout(r, 2500))
      }
    }).catch(() => {})
    await page.waitForTimeout(2500)
    const bannerBack = await page.locator('text=当前未登录，无法同步会话').isVisible({ timeout: 10000 }).catch(() => false)
    report('D5 退出后回体验模式（横幅回来）', bannerBack ? 'PASS' : 'FAIL', '')
    const localCount = await page.evaluate(async () => {
      const req = indexedDB.open('chat-demo', 12)
      const dbi = await new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error) })
      return await new Promise((res) => {
        const tx = dbi.transaction('sessions', 'readonly')
        const r = tx.objectStore('sessions').count()
        r.onsuccess = () => res(r.result)
        r.onerror = () => res(-1)
      })
    }).catch(() => -1)
    report('D5 退出后本地聊天数据已清', localCount === 0 ? 'PASS' : 'FAIL', `sessions=${localCount}`)
  }
} catch (err) {
  report('套件执行异常', 'FAIL', err.message)
  console.error(err)
}

await browser.close()
ensureOut()
const pass = results.filter((r) => r.status === 'PASS').length
const fail = results.filter((r) => r.status !== 'PASS').length
console.log(`\n体验模式套件：${pass} 通过，${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)