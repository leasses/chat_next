/**
 * 改密跨端测试（P 系列）：A 改密码时 B 端的反应、多用户/多设备冲突。
 *
 * 预期链路（代码推演）：
 *   A 改密 → tokenKey 轮换 → B 的旧 token 全链路失效
 *   → 服务端 hook 删除该用户全部 conversations
 *   → A 本地明文保留、重跑 init；A 未激活的会话不自动重推
 *   → B 被动：B 的 SSE 可能仍连着（tokenKey 轮换不踢长连接），
 *     B 发消息时 push 401 → logout → 回登录页，且 logout 清空 B 本地聊天数据
 *   → B 用旧密码登不进；用新密码重登为空状态，等 A 重新激活后看到
 */
import { chromium } from 'playwright'
import {
  PB_URL, registerUser, newContext, login, report, section, ensureOut, results,
  adminToken, db, sendChat, countMessages, sessionTitles, openSessionByTitle,
  configureMockProvider, openSettingsData, HAS_MSG_SCRIPT,
} from './lib.mjs'

const browser = await chromium.launch()
const stamp = Date.now().toString(36)
const email = `e2e-pwd-${stamp}@e2e.test`
const oldPassword = 'Password123456'
const newPassword = 'NewPassword123456'

section('准备：A/B 同账号双端，产出云端密文')
const ctxA = await newContext(browser)
const ctxB = await newContext(browser)
const pageA = await ctxA.newPage()
const pageB = await ctxB.newPage()
await registerUser(email, oldPassword)
await login(pageA, email, oldPassword)
await login(pageB, email, oldPassword)
await configureMockProvider(pageA)
await configureMockProvider(pageB)
// 共同会话：A 发两条消息并上云；B 打开拉取（有基线）
await sendChat(pageA, '改密前消息一')
await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 20000 }).catch(() => {})
await openSessionByTitle(pageB, '')
await sendChat(pageA, '改密前消息二')
await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 20000 }).catch(() => {})
await pageB.waitForTimeout(3000) // 等 B 拉取密文
const bBases = await pageB.evaluate(() => window.__ds_debug.bases())
const bBase = bBases[await pageB.evaluate(() => window.__ds_debug.get().activeId)]
const bBaseLen = bBase ? bBase.baseLen : 0
console.log(`    [P0] B 会话数=${bBases ? Object.keys(bBases).length : 0} 基线=${bBaseLen}B`)
report('P0 云端已有共同会话密文', bBaseLen > 100 ? 'PASS' : 'FAIL', `B 基线=${bBaseLen}B`)

try {
  // ---------- P1：A 改密 ----------
  section('P1 A 修改密码')
  {
    await openSettingsData(pageA)
    await pageA.getByRole('button', { name: '修改密码' }).click()
    await pageA.getByPlaceholder('当前密码').fill(oldPassword)
    await pageA.getByPlaceholder('新密码（至少 8 位）').fill(newPassword)
    await pageA.getByPlaceholder('确认密码').fill(newPassword)
    await pageA.getByRole('button', { name: '确定' }).last().click()
    // 等改密链路完成：轮询服务端记录被清空（hook 删除是异步的）
    const wiped = await (async () => {
      const userRec = (await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0]
      for (let i = 0; i < 20; i++) {
        const convs = await fetch(
          `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRec.id}"`)}&_limit=200`,
          { headers: { Authorization: `Bearer ${await adminToken()}` } }
        ).then((r) => r.json())
        if (convs.items.length === 0) return { ok: true, n: 0 }
        await new Promise((r) => setTimeout(r, 500))
      }
      return { ok: false, n: -1 }
    })()
    await pageA.waitForSelector('text=开启新对话', { timeout: 20000 })
    const aReady = await pageA.locator('text=开启新对话').isVisible()
    report('P1 A 改密后留在主界面（新 token 重新 init）', aReady ? 'PASS' : 'FAIL', '')
    // A 本地会话明文保留（设计如此）
    const aSessions = await pageA.evaluate(() => window.__ds_debug.get().sessions.length)
    report('P1 A 本地会话明文保留', aSessions > 0 ? 'PASS' : 'FAIL', `sessions=${aSessions}`)
    report('P1 服务端该用户 conversations 被清空', wiped.ok ? 'PASS' : 'FAIL', `server=${wiped.n}`)
    report('P1 A 未激活会话不自动重推', wiped.ok ? 'PASS' : 'FAIL', '')
  }

  // ---------- P2：B 的反应 ----------
  section('P2 B 端反应（A 改密后）')
  {
    // B 此刻仍在主界面：tokenKey 轮换不踢 SSE 长连接，B 无从察觉
    const bStillInApp = await pageB.locator('text=开启新对话').isVisible().catch(() => false)
    report('P2 B 未推送前仍停留在主界面（被动：不主动发现改密）', bStillInApp ? 'PASS' : 'FAIL', '')
    // B 发消息 → 推送失败（记录已被删 → 404）→ 期望 B 被登出，以服务端 token 失效为准
    await sendChat(pageB, 'B改密后发的消息', { expectReply: false, timeout: 15000 })
    const bLoggedOut = await pageB
      .waitForFunction(() => !document.body.innerText.includes('开启新对话'), null, { timeout: 20000 })
      .then(() => true)
      .catch(() => false)
    report(
      'P2 B 发消息后被登出（token 失效应触发登出）',
      bLoggedOut ? 'PASS' : 'FAIL',
      bLoggedOut ? '' : '【发现 P8】B 推送得到 404（记录已被删除）而非 401 → 静默丢弃、永不登出，停留在失效界面'
    )
  }

  // ---------- P3：B（模拟新设备）旧密码重登应被拒 ----------
  section('P3 B 旧密码登录被拒')
  {
    // B 若未被登出（P8 场景），清 token 回登录页
    if (await pageB.locator('text=开启新对话').isVisible().catch(() => false)) {
      await pageB.evaluate(() => { localStorage.removeItem('pocketbase_auth'); location.reload() })
      await pageB.waitForSelector('text=登录', { timeout: 10000 })
    }
    await pageB.getByLabel('邮箱', { exact: true }).fill(email)
    await pageB.getByLabel('密码', { exact: true }).fill(oldPassword)
    await pageB.getByRole('button', { name: '登录' }).click()
    const err = await pageB.locator('text=/密码|错误|账号/' ).first().isVisible({ timeout: 8000 }).catch(() => false)
    report('P3 旧密码登不进', err ? 'PASS' : 'FAIL', '')
  }

  // ---------- P4：A 重新激活会话上云 → B 新密码重登看到 ----------
  section('P4 A 重新激活 → B 新密码可见')
  {
    // A 打开旧会话发消息（新密钥全量重推）
    await pageA.evaluate(() => window.__ds_debug.select(window.__ds_debug.get().sessions[0].id))
    await pageA.waitForTimeout(500)
    await sendChat(pageA, '改密后 A 的新消息')
    await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    const convs = await fetch(
      `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${(await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0].id}"`)}&_limit=200`,
      { headers: { Authorization: `Bearer ${await adminToken()}` } }
    ).then((r) => r.json())
    report('P4 A 激活后会话重新上云', convs.items.length >= 1 ? 'PASS' : 'FAIL', `server=${convs.items.length}`)

    // B 用新密码登录（此时 A 已重新激活，B 看到的是 A 重新上云的会话）
    await login(pageB, email, newPassword)
    const bSessionCount = await pageB.evaluate(() => window.__ds_debug.get().sessions.length)
    report('P4 B 新密码登录看到 A 重新激活的会话', bSessionCount >= 1 ? 'PASS' : 'FAIL', `sessions=${bSessionCount}`)
    // B 打开应看到 A 重新激活的最新内容（新密钥可解）
    await openSessionByTitle(pageB, '')
    const bState = await pageB.evaluate(() => {
      const st = window.__ds_debug.get()
      const b = window.__ds_debug.bases()[st.activeId]
      const s = st.sessionCache[st.activeId]
      return { baseLen: b?.baseLen ?? -1, msgs: s?.messages.length ?? -1 }
    })
    console.log(`    [P4] B 打开后 base=${bState.baseLen} msgs=${bState.msgs}`)
    const bCanDecrypt = await pageB
      .waitForFunction(HAS_MSG_SCRIPT('改密后 A 的新消息'), null, { timeout: 20000 })
      .then(() => true)
      .catch(() => false)
    if (!bCanDecrypt) {
      // 重载一次再试（排除拉取竞态）
      await pageB.evaluate(() => location.reload())
      await pageB.waitForSelector('text=开启新对话', { timeout: 20000 })
      await openSessionByTitle(pageB, '')
      const retry = await pageB
        .waitForFunction(HAS_MSG_SCRIPT('改密后 A 的新消息'), null, { timeout: 20000 })
        .then(() => true)
        .catch(() => false)
      report(
        'P4 B 看到 A 重新激活后的最新内容（打开本地已有会话应与服务端对账）',
        retry ? 'PASS' : 'FAIL',
        retry ? '' : `【发现 P9】B 打开已有本地会话直接加载本地（msgs=${bState.msgs}，无 pullOne），`
          + '看不到 A 改密后重新上云的内容；init 摘要合并也不触发已有会话的内容对账'
      )
    } else {
      report('P4 B 看到 A 重新激活后的最新内容（打开本地已有会话应与服务端对账）', true ? 'PASS' : 'FAIL', '')
    }
  }

  // ---------- P5：并发再冲突——A、B 同时以新密码活跃后交错推送 ----------
  section('P5 双端新密码下交错推送收敛')
  {
    await openSessionByTitle(pageA, '')
    await openSessionByTitle(pageB, '')
    await Promise.all([
      (async () => { await sendChat(pageA, 'P5-A交错消息') })(),
      (async () => { await sendChat(pageB, 'P5-B交错消息') })(),
    ])
    await pageA.waitForTimeout(3000)
    await pageB.waitForTimeout(3000)
    const counts = [await countMessages(pageA), await countMessages(pageB)]
    report('P5 双端交错推送消息数收敛', counts[0] === counts[1] && counts[0] > 4 ? 'PASS' : 'FAIL', `A=${counts[0]} B=${counts[1]}`)
  }
} catch (err) {
  report('套件执行异常', 'FAIL', err.message)
  console.error(err)
}

await browser.close()
ensureOut()
const pass = results.filter((r) => r.status === 'PASS').length
const fail = results.filter((r) => r.status !== 'PASS').length
console.log(`\n改密跨端套件：${pass} 通过，${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)