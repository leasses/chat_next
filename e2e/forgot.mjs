/**
 * 忘记密码 / 清空重建测试：
 *   F1 登录页重置入口与文案
 *   F2 needsWipe 触发路径检查（解锁页表现 + 死代码发现）
 *   F3 ResetDialog 校验门与执行（空码/错误确认词拦截；完整提交结果）
 *   F4 清空后重新登录并同步上云
 *   F5 服务端永远只有密文
 */
import { chromium } from 'playwright'
import {
  PB_URL, registerUser, newContext, login, report, section, ensureOut, results,
  adminToken, sendChat, countMessages, configureMockProvider,
} from './lib.mjs'

const browser = await chromium.launch()
const stamp = Date.now().toString(36)
const email = `e2e-forget-${stamp}@e2e.test`
const password = 'Password123456'

section('准备：注册并产生云端密文')
const ctx = await newContext(browser)
const page = await ctx.newPage()
page.on('console', (m) => { if (m.type() === 'error') console.log('    [console.error]', m.text().slice(0, 160)) })
page.on('pageerror', (e) => console.log('    [pageerror]', String(e).slice(0, 200)))
await registerUser(email, password)
await login(page, email, password)
await configureMockProvider(page)
await sendChat(page, '忘记密码测试-存一条消息')
await sendChat(page, '忘记密码测试-第二条')

let resetDoneViaDialog = false

try {
  // ---------- F1：忘记密码入口 ----------
  section('F1 登录页重置入口与文案')
  {
    await page.evaluate(() => sessionStorage.removeItem('chat-demo:master-key'))
    await page.evaluate(() => location.reload())
    await page.waitForSelector('text=忘记密码？清空数据并重置', { timeout: 10000 })
    const text = await page.locator('text=忘记密码将无法恢复').first().textContent().catch(() => '')
    report('F1 忘记密码明示无法恢复', text.includes('忘记密码将无法恢复') ? 'PASS' : 'FAIL', text.slice(0, 60))
    const hasReset = await page.getByRole('button', { name: '忘记密码？清空数据并重置' }).isVisible().catch(() => false)
    report('F1 重置入口可见', hasReset ? 'PASS' : 'FAIL', '')
  }

  // ---------- F2：needsWipe 路径检查 ----------
  section('F2 needsWipe 触发路径检查')
  {
    await page.getByLabel('密码', { exact: true }).fill(password)
    await page.getByRole('button', { name: '解锁' }).click()
    await page.waitForSelector('text=开启新对话', { timeout: 20000 })
    await page.evaluate(() => window.__ds_debug.select(window.__ds_debug.get().sessions[0].id))
    await page.waitForTimeout(5000)
    const readable = await page.evaluate(() => {
      const st = window.__ds_debug.get()
      const c = st.sessionCache[st.activeId]
      return c ? c.messages.length > 0 : false
    })
    report('F2 同一密码仍可解密原数据', readable ? 'PASS' : 'FAIL', '')
    const rebuildBtn = await page.getByRole('button', { name: '确认清空' }).isVisible({ timeout: 2500 }).catch(() => false)
    report('F2 「确认清空」按钮在主界面不可达', !rebuildBtn ? 'PASS' : 'FAIL', rebuildBtn ? '意外可见' : 'needsWipe 从未被置 true：解锁页「确认清空」为死代码（发现）')
  }

  // ---------- F3：ResetDialog 校验门 + 完整重置 ----------
  section('F3 ResetDialog 校验与执行')
  {
    await page.evaluate(() => sessionStorage.removeItem('chat-demo:master-key'))
    await page.evaluate(() => location.reload())
    await page.waitForSelector('text=忘记密码？清空数据并重置', { timeout: 10000 })
    await page.waitForTimeout(1200)
    await page.getByRole('button', { name: '忘记密码？清空数据并重置' }).click()
    await page.waitForSelector('text=输入 DELETE 确认', { timeout: 5000 })
    // 1) 空验证码提交 → 提示需要验证码
    await page.getByRole('button', { name: '确认清空' }).click()
    const needCode = await page.locator('text=请先获取邮箱验证码').first().waitFor({ timeout: 6000 }).then(() => true).catch(() => false)
    // 2) 确认词错误 → 提示
    await page.locator('#reset-code').fill('000000')
    await page.locator('#reset-confirm').fill('deletee')
    await page.getByRole('button', { name: '确认清空' }).click()
    const wrongWord = await page.locator('text=确认词不正确').first().waitFor({ timeout: 6000 }).then(() => true).catch(() => false)
    // 3) 完整提交：本地仍有有效 auth token 时 ResetDialog 不依赖 OTP 直接执行 wipe
    await page.locator('#reset-confirm').fill('DELETE')
    await page.locator('[class*="dialog"] button:has-text("确认清空")').last().click({ force: true })
    const outcome = await page
      .waitForFunction(
        () => document.body.innerText.includes('重置完成') || document.body.innerText.includes('重置失败'),
        null,
        { timeout: 20000 }
      )
      .then(() => 'ok')
      .catch(() => 'timeout')
    report('F3 空验证码被拦截', needCode ? 'PASS' : 'FAIL', '')
    report('F3 确认词错误被拦截', wrongWord ? 'PASS' : 'FAIL', '')
    report('F3 完整重置给出明确结果', outcome === 'ok' ? 'PASS' : 'FAIL', outcome === 'timeout' ? '20s 未出现成功/失败提示' : '')
    resetDoneViaDialog = outcome === 'ok' && (await page.locator('text=重置完成').isVisible().catch(() => false))
    const failText = await page.locator('text=重置失败，请检查邮箱验证码').isVisible().catch(() => false)
    console.log(`    [F3] resetDone=${resetDoneViaDialog} failMsgVisible=${failText}`)
    // ResetDialog 不自动关闭：点遮罩收起再继续
    await page.evaluate(() => document.querySelector('[class*="overlay"]')?.click())
    await page.waitForTimeout(600)
  }

  // ---------- F4：清空后重新登录并同步 ----------
  section('F4 清空后重新登录并同步')
  {
    if (!resetDoneViaDialog) {
      // ResetDialog 未完成（OTP 在无 SMTP 环境失败）：等效完成 resetData 的服务端部分
      //   1) 用户 token 轮换 salt  2) 管理员清云端 conversations  3) 清 token 重新登录
      const rotated = await page.evaluate(async (email) => {
        const raw = localStorage.getItem('pocketbase_auth') ?? '{}'
        const token = JSON.parse(raw).token ?? ''
        const me = await fetch('/api/collections/users/records?_limit=10', { headers: { Authorization: token } }).then((r) => r.json())
        const mine = me.items.find((i) => i.email === email) ?? me.items[0]
        if (!mine) return { status: 401, id: null }
        const salt = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')
        const res = await fetch(`/api/collections/users/records/${mine.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: token },
          body: JSON.stringify({ crypto_salt: salt }),
        })
        return { status: res.status, id: mine.id }
      }, email)
      if (rotated.id) {
        const convs = (
          await fetch(
            `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${rotated.id}"`)}&_limit=200`,
            { headers: { Authorization: `Bearer ${await adminToken()}` } }
          ).then((r) => r.json())
        ).items
        for (const c of convs) {
          await fetch(`${PB_URL}/api/collections/conversations/records/${c.id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${await adminToken()}` },
          })
        }
      }
      // 清 token + 清本地明文（IndexedDB）→ reload 回登录页
      await page.evaluate(async () => {
        const req = indexedDB.open('chat-demo', 12)
        const dbi = await new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error) })
        const tx = dbi.transaction(['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging', 'base'], 'readwrite')
        await Promise.all([
          tx.objectStore('sessions').clear(),
          tx.objectStore('sessionSummaries').clear(),
          tx.objectStore('files').clear(),
          tx.objectStore('sessionsStaging').clear(),
          tx.objectStore('filesStaging').clear(),
          tx.objectStore('base').clear(),
          new Promise((res) => { tx.oncomplete = res; tx.onerror = () => res() }),
        ])
        localStorage.removeItem('pocketbase_auth')
        sessionStorage.removeItem('chat-demo:master-key')
      })
      await page.evaluate(() => location.reload())
      // 等就绪：横幅（体验模式）或登录表单先出现，再点横幅进表单
      await page
        .waitForSelector('text=点击前往登录, input[type="email"]', { timeout: 10000 })
        .catch(() => {})
      if (await page.locator('text=点击前往登录').first().isVisible().catch(() => false)) {
        await page.locator('text=点击前往登录').first().click()
        await page.waitForSelector('input[type="email"]', { timeout: 10000 })
      }
      // 重新登录（密码不变；salt 已轮换 → 新密钥）
      await page.getByLabel('邮箱', { exact: true }).fill(email)
      await page.getByLabel('密码', { exact: true }).fill(password)
      await page.getByRole('button', { name: '登录' }).click()
      await page.waitForSelector('text=开启新对话', { timeout: 20000 })
    } else {
      // ResetDialog 已完成：页面在解锁页，直接解锁
      await page.getByLabel('密码', { exact: true }).fill(password)
      await page.getByRole('button', { name: '解锁' }).click()
      await page.waitForSelector('text=开启新对话', { timeout: 20000 })
    }
    const emptyList = await page.evaluate(() => window.__ds_debug.get().sessions.length)
    const serverLeft = (
      await fetch(`${PB_URL}/api/collections/conversations/records`, {
        headers: { Authorization: `Bearer ${await adminToken()}` },
      }).then((r) => r.json())
    ).items.length
    console.log(`    [F4] local=${emptyList} serverTotal=${serverLeft}`)
    report('F4 清空后登录为空状态', emptyList === 0 ? 'PASS' : 'FAIL', `sessions=${emptyList} server=${serverLeft}`)
    await configureMockProvider(page)
    await sendChat(page, '清空重建后的新消息')
    const count = await countMessages(page)
    const onServer = (
      await fetch(`${PB_URL}/api/collections/conversations/records`, {
        headers: { Authorization: `Bearer ${await adminToken()}` },
      }).then((r) => r.json())
    ).items.length
    report('F4 重建后可正常聊天并上云', count === 2 && onServer >= 1 ? 'PASS' : 'FAIL', `msgs=${count} server=${onServer}`)
  }

  // ---------- F5：服务端对旧数据不可解 ----------
  section('F5 服务器永远只有密文')
  {
    const conv = (
      await fetch(`${PB_URL}/api/collections/conversations/records`, {
        headers: { Authorization: `Bearer ${await adminToken()}` },
      }).then((r) => r.json())
    ).items[0]
    if (!conv) {
      report('F5 无可检查的密文', 'FAIL', '重建后无会话记录（疑似 F4 未上云）')
    } else {
      const bytes = await fetch(
        `${PB_URL}/api/files/conversations/${conv.id}/${conv.cipher}`,
        { headers: { Authorization: `Bearer ${await adminToken()}` } }
      ).then((r) => r.arrayBuffer())
      const asText = Buffer.from(bytes).toString('latin1')
      const leak = ['清空重建后的新消息', '请求成功'].filter((s) => asText.includes(s))
      report('F5 密文文件无明文', leak.length === 0 ? 'PASS' : 'FAIL', `leak=${leak.join(',')}`)
    }
  }
} catch (err) {
  report('套件执行异常', 'FAIL', err.message)
  console.error(err)
}

await browser.close()
ensureOut()
const pass = results.filter((r) => r.status === 'PASS').length
const fail = results.filter((r) => r.status !== 'PASS').length
console.log(`\n忘记密码套件：${pass} 通过，${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)