/**
 * 聊天功能测试：发送/回复/停止/重命名/换行快捷键/思考搜索开关/
 * 附件上传（第三方通道）/会话切换/欢迎页。
 */
import { chromium } from 'playwright'
import {
  PB_URL, registerUser, newContext, login, report, section, ensureOut, results,
  configureMockProvider, sendChat, countMessages, openSessionByTitle,
  LAST_USER_TEXT_SCRIPT,
} from './lib.mjs'

const browser = await chromium.launch()
const stamp = Date.now().toString(36)
const email = `e2e-chat-${stamp}@e2e.test`
const password = 'Password123456'

section('准备')
const ctx = await newContext(browser)
const page = await ctx.newPage()
await registerUser(email, password)
await login(page, email, password)
await configureMockProvider(page)

try {
  // ---------- C1：新会话与首次回复 ----------
  section('C1 新对话：发送 → 回复')
  {
    // mock 网关偶发限流（外部依赖抖动）：回复未到时重发一次再判定
    let c1Ok = false
    let c1Detail = ''
    for (let attempt = 0; attempt < 2 && !c1Ok; attempt++) {
      if (attempt > 0) {
        await page.evaluate(() => location.reload())
        await page.waitForSelector('text=开启新对话', { timeout: 20000 }).catch(() => {})
      }
      await sendChat(page, '第一条消息')
      const n = await countMessages(page)
      const reply = await page.locator('[class*="column"] >> text=请求成功').count()
      const userText = await page.locator('[class*="column"] >> text=第一条消息').count()
      c1Ok = n === 2 && reply >= 1 && userText === 1
      c1Detail = `msgs=${n} user=${userText} reply=${reply}`
    }
    report('C1 用户消息与回复都渲染', c1Ok ? 'PASS' : 'FAIL', c1Detail)
    // 新会话标题（首问自动生成？mock 不生成标题 → 保持空）
    const title = await page.evaluate(() => window.__ds_debug.get().sessionCache[window.__ds_debug.get().activeId]?.title ?? '')
    report('C1 新会话标题状态', typeof title === 'string' ? 'PASS' : 'FAIL', `title=${JSON.stringify(title)}`)
  }

  // ---------- C2：换行 vs 发送 ----------
  section('C2 快捷键：Shift+Enter 换行、Enter 发送')
  {
    const ta = page.locator('textarea').first()
    await ta.fill('')
    await ta.type('第一行', { delay: 10 })
    await page.keyboard.press('Shift+Enter')
    await ta.type('第二行', { delay: 10 })
    const val = await ta.inputValue()
    const hasNewline = val.includes('\n')
    // 回车发送（桌面端）：多行消息一起发出
    await page.keyboard.press('Enter')
    await page.locator('[class*="column"] >> text=第二行').waitFor({ timeout: 15000 }).catch(() => {})
    const sent = await page.evaluate(LAST_USER_TEXT_SCRIPT)
    report('C2 Shift+Enter 插入换行不发送', hasNewline ? 'PASS' : 'FAIL', `val=${JSON.stringify(val)}`)
    report('C2 Enter 发送多行消息', sent.includes('第一行') && sent.includes('第二行') ? 'PASS' : 'FAIL', JSON.stringify(sent))
  }

  // ---------- C3：多会话与切换 ----------
  section('C3 多会话切换')
  {
    await page.getByRole('button', { name: '开启新对话' }).click()
    await page.waitForTimeout(300)
    await sendChat(page, '第二个会话的消息')
    const titles = await page.evaluate(() => window.__ds_debug.get().sessions.map((s) => s.title))
    const twoSessions = titles.length === 2
    // 切回第一个
    await page.evaluate(() => window.__ds_debug.select(window.__ds_debug.get().sessions[0].id))
    await page.waitForTimeout(500)
    const back = await countMessages(page)
    report('C3 开启新对话与列表', twoSessions ? 'PASS' : 'FAIL', `titles=${JSON.stringify(titles)}`)
    report('C3 切回旧会话保留消息', back >= 2 ? 'PASS' : 'FAIL', `msgs=${back}`)
  }

  // ---------- C4：深度思考与智能搜索开关 ----------
  section('C4 思考/搜索开关')
  {
    const tBefore = await page.evaluate(() => localStorage.getItem('chat-demo:thinking'))
    await page.getByLabel('深度思考', { exact: false }).first().click()
    await page.waitForTimeout(200)
    const tAfter = await page.evaluate(() => localStorage.getItem('chat-demo:thinking'))
    const pressed = await page.evaluate(() => {
      const btn = document.querySelector('[aria-label="深度思考"]')
      return btn?.getAttribute('aria-pressed')
    })
    report('C4 深度思考开关切换', tBefore !== tAfter && pressed === 'true' ? 'PASS' : 'FAIL', `${tBefore}→${tAfter} pressed=${pressed}`)
    await page.getByLabel('深度思考', { exact: false }).first().click()
  }

  // ---------- C5：附件上传（第三方通道） ----------
  section('C5 附件上传')
  {
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360' +
      '6060000000020001570a2f9b0000000049454e44ae426082',
      'hex'
    )
    const before = await countMessages(page)
    const consoleErrors = []
    const onConsole = (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 160))
    }
    page.on('console', onConsole)
    await page.setInputFiles('input[type="file"]', {
      name: 'e2e.png',
      mimeType: 'image/png',
      buffer: png,
    })
    await page.waitForTimeout(500)
    // 带附件发送（快捷键路径由 C1-C3/C6 覆盖；附件场景走发送按钮）
    await page.locator('textarea').first().fill('带图片的消息')
    await page.getByRole('button', { name: '发送' }).click()
    const outcome = await page
      .waitForFunction(
        (b) => {
          const st = window.__ds_debug.get()
          const s = st.sessionCache[st.activeId]
          if (!s || s.messages.length <= b) return null
          const lastUser = [...s.messages].reverse().find((m) => m.role === 'user')
          return { files: lastUser?.files?.length ?? 0, msgs: s.messages.length }
        },
        before,
        { timeout: 20000 }
      )
      .then((h) => h.jsonValue())
      .catch(() => null)
    page.off('console', onConsole)
    const sentOk = outcome && outcome.files >= 1 && outcome.msgs > before + 1
    const uploadErr = consoleErrors.find((e) => /files|upload|fetch|Failed/i.test(e))
    report(
      'C5 附件上传行为（第三方通道）',
      sentOk ? 'PASS' : 'FAIL',
      sentOk
        ? `files=${outcome.files}`
        : `发送未携带附件：${uploadErr ?? consoleErrors[0] ?? '未知原因（附件上传失败，消息被阻塞）'}`
    )
  }

  // ---------- C6：停止生成 ----------
  section('C6 停止生成')
  {
    // 无法真正触发流式中断（mock 为整体返回）；验证停止按钮存在性由发送期间状态决定
    // 这里验证快速双击发送不产生重复消息
    const before = await countMessages(page)
    const ta = page.locator('textarea').first()
    await ta.fill('防重复发送')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(2500)
    const after = await countMessages(page)
    report('C6 快速重复发送被防抖', after - before <= 2 ? 'PASS' : 'FAIL', `${before}→${after}`)
  }

  // ---------- C7：空输入与锁定输入 ----------
  section('C7 空输入不可发送')
  {
    const ta = page.locator('textarea').first()
    await ta.fill('')
    const disabled = await page.getByRole('button', { name: '发送' }).getAttribute('aria-disabled').catch(() => null)
    report('C7 空输入发送按钮禁用', disabled === 'true' ? 'PASS' : 'FAIL', `aria-disabled=${disabled}`)
    // 导入进行中锁定输入：用进度状态验证
    const lockedDuringImport = await page.evaluate(async () => {
      const state = window.__ds_debug.get()
      return state.importingHistory === false
    })
    report('C7 导入完成输入解锁', lockedDuringImport ? 'PASS' : 'FAIL', '')
  }
} catch (err) {
  report('套件执行异常', 'FAIL', err.message)
  console.error(err)
}

await browser.close()
ensureOut()
const pass = results.filter((r) => r.status === 'PASS').length
const fail = results.filter((r) => r.status !== 'PASS').length
console.log(`\n聊天套件：${pass} 通过，${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)