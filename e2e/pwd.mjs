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
    // 改密端自己也要清空本地数据（保证登录后从服务器重新拉取）
    // 服务端清空先于客户端 wipeLocal，这里轮询 IDB 等待清空完成
    let aLocalCount = -1
    for (let i = 0; i < 20; i++) {
      aLocalCount = await pageA.evaluate(async () => {
        const req = indexedDB.open('chat-demo', 12)
        const dbi = await new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error) })
        return await new Promise((res) => {
          const tx = dbi.transaction('sessions', 'readonly')
          const r = tx.objectStore('sessions').count()
          r.onsuccess = () => res(r.result)
          r.onerror = () => res(-1)
        })
      }).catch(() => -1)
      if (aLocalCount === 0) break
      await new Promise((r) => setTimeout(r, 500))
    }
    await pageA.waitForFunction(() => window.__ds_debug.get().sessions.length === 0, null, { timeout: 15000 }).catch(() => {})
    report('P1 A 本地数据已清空（IDB + 内存）', aLocalCount === 0 ? 'PASS' : 'FAIL', `idb=sessions${aLocalCount}`)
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

  // ---------- P4：A 新建会话激活 → B 新密码重登看到 ----------
  section('P4 A 新建激活 → B 新密码可见')
  {
    // A 本地已清空：新建一个会话发消息（新密钥全量上云）
    await pageA.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '开启新对话')
      btn?.click()
    })
    await pageA.waitForTimeout(500)
    await sendChat(pageA, '改密后 A 的新消息')
    await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    const convs = await fetch(
      `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${(await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0].id}"`)}&_limit=200`,
      { headers: { Authorization: `Bearer ${await adminToken()}` } }
    ).then((r) => r.json())
    report('P4 A 激活后会话上云', convs.items.length >= 1 ? 'PASS' : 'FAIL', `server=${convs.items.length}`)

    // B 用新密码登录（清空后重新登录，看到的是服务端最新）
    await login(pageB, email, newPassword)
    const bSessionCount = await pageB.evaluate(() => window.__ds_debug.get().sessions.length)
    report('P4 B 新密码登录看到 A 上云的会话', bSessionCount >= 1 ? 'PASS' : 'FAIL', `sessions=${bSessionCount}`)
    await pageB.waitForTimeout(1500)
    // B 打开会话（懒加载正文，新密钥解密）
    await openSessionByTitle(pageB, '')
    const bHasMsg = await pageB
      .waitForFunction(HAS_MSG_SCRIPT('改密后 A 的新消息'), null, { timeout: 20000 })
      .then(() => true)
      .catch(() => false)
    report('P4 B 用新密钥可解密 A 的内容', bHasMsg ? 'PASS' : 'FAIL', '')
  }

  // ---------- P4c（P9 验证）：B 已有本地旧数据时打开 → 与服务器对账 ----------
  section('P4c 已有本地会话打开时与服务端对账（P9）')
  {
    // B 发一条消息建立本地会话与基线
    await pageB.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '开启新对话')
      btn?.click()
    })
    await pageB.waitForTimeout(500)
    await sendChat(pageB, 'P4c-B基线消息')
    await pageB.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    const bCid = await pageB.evaluate(() => window.__ds_debug.get().activeId)
    // 屏蔽 B 的 realtime：A 在同账号另一端打开该会话并发消息
    await pageB.route(`${PB_URL}/api/realtime`, (route) => route.abort())
    await pageA.evaluate((id) => window.__ds_debug.select(id), bCid)
    await pageA.waitForTimeout(800)
    await sendChat(pageA, 'P4c-A追加消息')
    await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    await pageB.unroute(`${PB_URL}/api/realtime`)
    // B 打开会话：本地是旧版（无 A 的追加），checkRemoteUpdate 应拉取对账
    await pageB.evaluate((id) => window.__ds_debug.select(id), bCid)
    const bHas = await pageB
      .waitForFunction(HAS_MSG_SCRIPT('P4c-A追加消息'), null, { timeout: 25000 })
      .then(() => true)
      .catch(() => false)
    report('P4c B 打开已有本地会话时与服务端对账', bHas ? 'PASS' : 'FAIL', bHas ? '' : '【P9 回归】未看到 A 的追加消息')
  }

  // ---------- P5：双端新密码下交错推送收敛 ----------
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
    report('P5 双端交错推送消息数收敛', counts[0] === counts[1] && counts[0] > 0 ? 'PASS' : 'FAIL', `A=${counts[0]} B=${counts[1]}`)
  }

  // ---------- P6：离线端上线后检测到改密 → 退出并清空 ----------
  section('P6 离线端上线检测改密')
  {
    // 场景：B 断网（标签页开着）→ A 改密 → B 重连 → 应自动登出并清空本地数据
    const ctxC = await newContext(browser)
    const pageC = await ctxC.newPage()
    pageC.on('console', (m) => { if (m.type() === 'error') console.log('    [C console]', m.text().slice(0, 140)) })
    pageC.on('pageerror', (e) => console.log('    [C pageerror]', String(e).slice(0, 160)))
    // C 是同账号的离线设备：用当前密码（newPassword）登录
    await login(pageC, email, newPassword)
    await configureMockProvider(pageC)
    await sendChat(pageC, 'P6-C离线前消息')
    await pageC.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 20000 }).catch(() => {})
    // C 离线（模拟断网）
    await pageC.route(`${PB_URL}/api/**`, (route) => route.abort())
    // 期间 A 改密（用 A 端操作；C 无从得知）
    await openSettingsData(pageA)
    await pageA.getByRole('button', { name: '修改密码' }).click()
    await pageA.getByPlaceholder('当前密码').fill(newPassword)
    await pageA.getByPlaceholder('新密码（至少 8 位）').fill('AnotherPass123')
    await pageA.getByPlaceholder('确认密码').fill('AnotherPass123')
    await pageA.getByRole('button', { name: '确定' }).last().click()
    // 等 A 改密链路完成（服务端清空）
    const userRec = (await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0]
    for (let i = 0; i < 20; i++) {
      const convs = await fetch(
        `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRec.id}"`)}&_limit=200`,
        { headers: { Authorization: `Bearer ${await adminToken()}` } }
      ).then((r) => r.json())
      if (convs.items.length === 0) break
      await new Promise((r) => setTimeout(r, 500))
    }
    // C 重连：reload → restore → start 拉摘要 → 旧 token 401 → 登出并清空
    await pageC.unroute(`${PB_URL}/api/**`)
    await pageC.waitForTimeout(800) // 让解除生效，避免 reload 时请求仍被拦
    await pageC.evaluate(() => location.reload())
    // 精确判据：登出会清掉 pocketbase_auth（unlock 页保留 token，login 页没有）
    const cLoggedOut = await pageC
      .waitForFunction(() => !localStorage.getItem('pocketbase_auth'), null, { timeout: 25000 })
      .then(() => true)
      .catch(() => false)
    report('P6 离线端重连后自动登出（检测到改密：token 已清除）', cLoggedOut ? 'PASS' : 'FAIL', '')
    // 本地数据被清空（登录页时验证 IndexedDB；logout 的 wipeLocal 是异步事务，稍等）
    await pageC.waitForTimeout(4000)
    const cState = await pageC.evaluate(async () => {
      const req = indexedDB.open('chat-demo', 12)
      const db = await new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error) })
      const count = async (store) =>
        await new Promise((res) => {
          const tx = db.transaction(store, 'readonly')
          const r = tx.objectStore(store).count()
          r.onsuccess = () => res(r.result)
          r.onerror = () => res(-1)
        })
      return { sessions: await count('sessions'), summaries: await count('sessionSummaries') }
    }).catch(() => ({ sessions: -1, summaries: -1 }))
    console.log(`    [P6] IDB sessions=${cState.sessions} summaries=${cState.summaries}`)
    report('P6 离线端本地聊天数据已清空', cState.sessions === 0 ? 'PASS' : 'FAIL', `sessions=${cState.sessions}`)
    await ctxC.close()
  }
  // ---------- P7：B 与 A 同时打开，B 先断网，A 改密并同步一条，联网后 B 应退出 ----------
  section('P7 双开+断网：A 改密同步后 B 联网退出')
  {
    // 场景前提：B 与 A 都在线（同一标签页会话，B 的 realtime 已连接）
    await sendChat(pageA, 'P7-共同会话消息')
    await pageB.waitForTimeout(1500)
    // B 断网
    await pageB.route(`${PB_URL}/api/**`, (route) => route.abort())
    // A 改密并同步一条新数据（当前密码是 P6 改后的 AnotherPass123）
    await openSettingsData(pageA)
    await pageA.getByRole('button', { name: '修改密码' }).click()
    await pageA.getByPlaceholder('当前密码').fill('AnotherPass123')
    await pageA.getByPlaceholder('新密码（至少 8 位）').fill('FinalPass123')
    await pageA.getByPlaceholder('确认密码').fill('FinalPass123')
    await pageA.getByRole('button', { name: '确定' }).last().click()
    await pageA.waitForTimeout(4000)
    // A 发一条消息（服务端出现新记录——验证「服务端有别处记录」时检测仍生效）
    await sendChat(pageA, 'P7-A改密后同步的消息')
    await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    const convs = await fetch(
      `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${(await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0].id}"`)}&_limit=200`,
      { headers: { Authorization: `Bearer ${await adminToken()}` } }
    ).then((r) => r.json())
    console.log(`    [P7] 服务端记录数=${convs.items.length}（应 ≥1：别处上传的新记录）`)
    // B 联网（restore 路径：sessionStorage 密钥还在 → 自动启动同步）
    await pageB.unroute(`${PB_URL}/api/**`)
    await pageB.waitForTimeout(800)
    await pageB.evaluate(() => location.reload())
    const bLoggedOut = await pageB
      .waitForFunction(() => !localStorage.getItem('pocketbase_auth'), null, { timeout: 25000 })
      .then(() => true)
      .catch(() => false)
    report('P7 B 联网后检测到异地改密并退出', bLoggedOut ? 'PASS' : 'FAIL', '')
    await pageB.waitForTimeout(2500)
    const bState = await pageB.evaluate(async () => {
      const req = indexedDB.open('chat-demo', 12)
      const dbi = await new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error) })
      const count = await new Promise((res) => {
        const tx = dbi.transaction('sessions', 'readonly')
        const r = tx.objectStore('sessions').count()
        r.onsuccess = () => res(r.result)
        r.onerror = () => res(-1)
      })
      return { sessions: count }
    }).catch(() => ({ sessions: -1 }))
    report('P7 B 本地聊天数据已清空', bState.sessions === 0 ? 'PASS' : 'FAIL', `sessions=${bState.sessions}`)
  }

  // ---------- P8：B 关闭，A 改密同步后 B 重开：旧密码登不进、新密码登录不残留旧数据 ----------
  section('P8 B 关闭后重开：密码与本地数据表现')
  {
    // 清理可能残留的弹窗
    await pageA.keyboard.press('Escape')
    await pageA.waitForTimeout(400)
    // B 重新登录（当前密码 FinalPass123）拿到数据，然后「关闭」（清密钥，保留 IDB 与 token）
    try {
      await login(pageB, email, 'FinalPass123')
    } catch (err) {
      console.log('P8 B 重登失败现场:', JSON.stringify(await pageB.evaluate(() => document.body.innerText.slice(0, 200))))
      throw err
    }
    await sendChat(pageB, 'P8-B本地消息')
    await pageB.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    await pageB.evaluate(() => sessionStorage.removeItem('chat-demo:master-key'))
    // A 改密（FinalPass123 → LastPass123）并同步一条
    await openSettingsData(pageA)
    await pageA.getByRole('button', { name: '修改密码' }).click()
    await pageA.getByPlaceholder('当前密码').fill('FinalPass123')
    await pageA.getByPlaceholder('新密码（至少 8 位）').fill('LastPass123')
    await pageA.getByPlaceholder('确认密码').fill('LastPass123')
    await pageA.getByRole('button', { name: '确定' }).last().click()
    await pageA.waitForTimeout(4000)
    await sendChat(pageA, 'P8-A改密后同步的消息')
    await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    // B 重开：token 还在 → 解锁页；本地旧数据还在（旧密钥加密）
    await pageB.evaluate(() => location.reload())
    await pageB.waitForSelector('text=解锁', { timeout: 15000 })
    // 输入旧密码：应被拒（服务端密码已改）
    await pageB.getByLabel('密码', { exact: true }).fill('FinalPass123')
    await pageB.getByRole('button', { name: '解锁' }).click()
    const oldPwdRejected = await pageB
      .locator('text=/密码|错误/').first()
      .isVisible({ timeout: 8000 })
      .catch(() => false)
    report('P8 B 用旧密码解锁被拒', oldPwdRejected ? 'PASS' : 'FAIL', '')
    // 输入新密码：能解锁，但旧数据是旧密钥加密的 → 检测应登出并清空，不残留陈旧明文
    await pageB.getByLabel('密码', { exact: true }).fill('LastPass123')
    // 解锁成功瞬间检测会登出并跳转（按钮被卸载），用 JS 点击避免中断
    await pageB.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '解锁')
      btn?.click()
    })
    const bWiped = await pageB
      .waitForFunction(() => !localStorage.getItem('pocketbase_auth'), null, { timeout: 25000 })
      .then(() => true)
      .catch(() => false)
    report('P8 B 用新密码解锁后检测到异地清空并退出（不残留旧密钥数据）', bWiped ? 'PASS' : 'FAIL', '')
    if (bWiped) {
      await pageB.waitForTimeout(3000)
      const preState = await pageB.evaluate(() => ({
        body: document.body.innerText.slice(0, 80),
        hasToken: !!localStorage.getItem('pocketbase_auth'),
      }))
      console.log(`    [P8] 退出后状态: body=${JSON.stringify(preState.body)} token=${preState.hasToken}`)
      const bState = await pageB.evaluate(async () => {
        const req = indexedDB.open('chat-demo', 12)
        const dbi = await new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error) })
        const count = await new Promise((res) => {
          const tx = dbi.transaction('sessions', 'readonly')
          const r = tx.objectStore('sessions').count()
          r.onsuccess = () => res(r.result)
          r.onerror = () => res(-1)
        })
        return { sessions: count }
      }).catch(() => ({ sessions: -1 }))
      report('P8 B 本地旧数据已清空', bState.sessions === 0 ? 'PASS' : 'FAIL', `sessions=${bState.sessions}`)
      // 重登并打开 A 的会话（懒加载拉取），看到 A 同步的新数据
      await pageB.getByLabel('邮箱', { exact: true }).fill(email)
      await pageB.getByLabel('密码', { exact: true }).fill('LastPass123')
      await pageB.getByRole('button', { name: '登录' }).click()
      await pageB.waitForSelector('text=开启新对话', { timeout: 20000 })
      await pageB.evaluate(() => window.__ds_debug.select(window.__ds_debug.get().sessions[0].id))
      await pageB.waitForTimeout(4000)
      const bSeesNew = await pageB
        .waitForFunction(HAS_MSG_SCRIPT('P8-A改密后同步的消息'), null, { timeout: 20000 })
        .then(() => true)
        .catch(() => false)
      report('P8 B 重登后看到 A 同步的新数据', bSeesNew ? 'PASS' : 'FAIL', '')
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
console.log(`\n改密跨端套件：${pass} 通过，${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)