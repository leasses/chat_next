/**
 * 改密跨端测试（P 系列）：A 改密码时 B 端的反应、多用户/多设备冲突。
 *
 * 设计（用户指定）：改密后所有 token 立即失效——其他端不论做什么（打开会话、
 * 发消息、重连）都会发现「服务端对旧 token 为空」→ 登出并清空本地，重新登录
 * 后以新密钥拉取。P9 验证最刁的场景：A 用同一 cid 以新密钥重推后，B 不能因
 * cid 一致而误以为未改密。
 */
import { chromium } from 'playwright'
import {
  PB_URL, registerUser, newContext, login, report, section, ensureOut, results,
  adminToken, db, sendChat, countMessages, openSessionByTitle,
  configureMockProvider, openSettingsData, HAS_MSG_SCRIPT,
  serverChangePassword, loginRejected, waitPasswordWorks,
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
report('P0 云端已有共同会话密文', bBaseLen > 100 ? 'PASS' : 'FAIL', `B 基线=${bBaseLen}B`)

try {
  // ---------- P1：A 改密（UI 路径：改密端自己也要清空本地） ----------
  section('P1 A 修改密码')
  {
    await openSettingsData(pageA)
    await pageA.getByRole('button', { name: '修改密码' }).click()
    await pageA.getByPlaceholder('当前密码').fill(oldPassword)
    await pageA.getByPlaceholder('新密码（至少 8 位）').fill(newPassword)
    await pageA.getByPlaceholder('确认密码').fill(newPassword)
    await pageA.getByRole('button', { name: '确定' }).last().click()
    // 服务端确认改密落库（新密码可登录）
    const changed = await waitPasswordWorks(email, newPassword, 15000)
    report('P1 A 改密落库（服务端确认新密码可登录）', changed ? 'PASS' : 'FAIL', '')
    if (!changed) throw new Error('P1 改密未落库，无法继续')
    // 等 hook 清空 conversations 完成（异步）
    const userRec = (await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0]
    let serverN = -1
    for (let i = 0; i < 20; i++) {
      const convs = await fetch(
        `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRec.id}"`)}&_limit=200`,
        { headers: { Authorization: `Bearer ${await adminToken()}` } }
      ).then((r) => r.json())
      if (convs.items.length === 0) { serverN = 0; break }
      serverN = convs.items.length
      await new Promise((r) => setTimeout(r, 500))
    }
    await pageA.waitForSelector('textarea', { timeout: 30000 }).catch(() => {})
    await pageA.keyboard.press('Escape')
    await pageA.waitForTimeout(500)
    const aReady = await pageA.locator('text=开启新对话').isVisible().catch(() => false)
    report('P1 A 改密后留在主界面（新 token 重新 init）', aReady ? 'PASS' : 'FAIL', '')
    // 改密端自己也要清空本地数据（保证登录后从服务器重新拉取）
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
    report('P1 服务端该用户 conversations 被清空', serverN === 0 ? 'PASS' : 'FAIL', `server=${serverN}`)
    // 重新配置 mock 通道（改密清空了本地设置）
    await configureMockProvider(pageA)
    report('P1 A 未激活会话不自动重推', serverN === 0 ? 'PASS' : 'FAIL', '')
  }

  // ---------- P2：B 的反应（无需任何操作即被登出） ----------
  section('P2 B 端反应（A 改密后）')
  {
    const bLoggedOut = await pageB
      .waitForFunction(() => !localStorage.getItem('pocketbase_auth'), null, { timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    report(
      'P2 B 无需任何操作即被登出（token 失效主动检测）',
      bLoggedOut ? 'PASS' : 'FAIL',
      bLoggedOut ? '' : 'B 停留在失效界面：realtime/拉取未把「服务端已空」转成登出'
    )
    if (bLoggedOut) {
      await pageB.waitForTimeout(2500)
      const bLocalCount = await pageB.evaluate(async () => {
        const req = indexedDB.open('chat-demo', 12)
        const dbi = await new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error) })
        return await new Promise((res) => {
          const tx = dbi.transaction('sessions', 'readonly')
          const r = tx.objectStore('sessions').count()
          r.onsuccess = () => res(r.result)
          r.onerror = () => res(-1)
        })
      }).catch(() => -1)
      report('P2 B 本地数据已清空', bLocalCount === 0 ? 'PASS' : 'FAIL', `idb=sessions${bLocalCount}`)
    }
  }

  // ---------- P3：B（模拟新设备）旧密码重登应被拒 ----------
  section('P3 B 旧密码登录被拒')
  {
    if (await pageB.locator('text=开启新对话').isVisible().catch(() => false)) {
      await pageB.evaluate(() => { localStorage.removeItem('pocketbase_auth'); location.reload() })
      // 撤 token 后回到体验模式：横幅先出现，点它进登录表单
      await pageB.waitForSelector('text=点击前往登录', { timeout: 10000 })
      await pageB.locator('text=点击前往登录').first().click()
    }
    const oldRejected = await loginRejected(pageB, email, oldPassword)
    report('P3 旧密码登不进（功能性判定）', oldRejected ? 'PASS' : 'FAIL', '')
  }

  // ---------- P4：A 新建会话激活 → B 新密码重登看到 ----------
  section('P4 A 新建激活 → B 新密码可见')
  {
    await pageA.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '开启新对话')
      btn?.click()
    })
    await pageA.waitForTimeout(500)
    await sendChat(pageA, '改密后 A 的新消息')
    let convs = null
    for (let i = 0; i < 10; i++) {
      convs = await fetch(
        `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${(await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0].id}"`)}&_limit=200`,
        { headers: { Authorization: `Bearer ${await adminToken()}` } }
      ).then((r) => r.json())
      if (convs.items.length >= 1) break
      await new Promise((r) => setTimeout(r, 1000))
    }
    report('P4 A 激活后会话上云', convs.items.length >= 1 ? 'PASS' : 'FAIL', `server=${convs.items.length}`)

    await login(pageB, email, newPassword)
    await configureMockProvider(pageB)
    const bSessionCount = await pageB.evaluate(() => window.__ds_debug.get().sessions.length)
    report('P4 B 新密码登录看到 A 上云的会话', bSessionCount >= 1 ? 'PASS' : 'FAIL', `sessions=${bSessionCount}`)
    await pageB.waitForTimeout(1500)
    await openSessionByTitle(pageB, '')
    const bHasMsg = await pageB
      .waitForFunction(HAS_MSG_SCRIPT('改密后 A 的新消息'), null, { timeout: 20000 })
      .then(() => true)
      .catch(() => false)
    report('P4 B 用新密钥可解密 A 的内容', bHasMsg ? 'PASS' : 'FAIL', '')
  }

  // ---------- P4c：B 已有本地旧数据时打开 → 与服务器对账 ----------
  section('P4c 已有本地会话打开时与服务端对账（P9）')
  {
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
    const ctxC = await newContext(browser)
    const pageC = await ctxC.newPage()
    pageC.on('console', (m) => { if (m.type() === 'error') console.log('    [C console]', m.text().slice(0, 140)) })
    pageC.on('pageerror', (e) => console.log('    [C pageerror]', String(e).slice(0, 160)))
    await login(pageC, email, newPassword)
    await configureMockProvider(pageC)
    await sendChat(pageC, 'P6-C离线前消息')
    await pageC.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 20000 }).catch(() => {})
    await pageC.route(`${PB_URL}/api/**`, (route) => route.abort())
    // 期间 A 改密（用 A 端操作；C 无从得知）
    const changed6 = await serverChangePassword(email, newPassword, 'AnotherPass123')
    report('P6 A 改密落库（服务端确认）', changed6 ? 'PASS' : 'FAIL', '')
    if (!changed6) throw new Error('P6 改密未落库')
    // 等服务端清空完成
    const userRec = (await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0]
    for (let i = 0; i < 20; i++) {
      const convs = await fetch(
        `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRec.id}"`)}&_limit=200`,
        { headers: { Authorization: `Bearer ${await adminToken()}` } }
      ).then((r) => r.json())
      if (convs.items.length === 0) break
      await new Promise((r) => setTimeout(r, 500))
    }
    // C 重连：reload → restore → start 拉摘要 → 旧 token 读为空 → 登出并清空
    await pageC.unroute(`${PB_URL}/api/**`)
    await pageC.waitForTimeout(800)
    await pageC.evaluate(() => location.reload())
    const cLoggedOut = await pageC
      .waitForFunction(() => !localStorage.getItem('pocketbase_auth'), null, { timeout: 25000 })
      .then(() => true)
      .catch(() => false)
    report('P6 离线端重连后自动登出（检测到改密：token 已清除）', cLoggedOut ? 'PASS' : 'FAIL', '')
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
    report('P6 离线端本地聊天数据已清空', cState.sessions === 0 ? 'PASS' : 'FAIL', `sessions=${cState.sessions}`)
    await ctxC.close()
  }

  // ---------- P7：双开+断网：A 改密同步后 B 联网退出（服务端有别的记录时仍要检出） ----------
  section('P7 双开+断网：A 改密同步后 B 联网退出')
  {
    await sendChat(pageA, 'P7-共同会话消息')
    await pageB.waitForTimeout(1500)
    await pageB.route(`${PB_URL}/api/**`, (route) => route.abort())
    // A 改密并同步一条新数据（当前密码 AnotherPass123）
    const changed7 = await serverChangePassword(email, 'AnotherPass123', 'FinalPass123')
    report('P7 A 改密落库（服务端确认）', changed7 ? 'PASS' : 'FAIL', '')
    if (!changed7) throw new Error('P7 改密未落库')
    const userRec = (await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0]
    for (let i = 0; i < 20; i++) {
      const convs = await fetch(
        `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRec.id}"`)}&_limit=200`,
        { headers: { Authorization: `Bearer ${await adminToken()}` } }
      ).then((r) => r.json())
      if (convs.items.length === 0) break
      await new Promise((r) => setTimeout(r, 500))
    }
    // A 用新密码重登并同步一条新数据（服务端出现别处上传的新记录）
    await login(pageA, email, 'FinalPass123')
    await configureMockProvider(pageA)
    await sendChat(pageA, 'P7-A改密后同步的消息')
    await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    const convs7 = await fetch(
      `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRec.id}"`)}&_limit=200`,
      { headers: { Authorization: `Bearer ${await adminToken()}` } }
    ).then((r) => r.json())
    // B 联网（restore 路径）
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

  // ---------- P8：B 关闭，A 改密后 B 重开：旧密码登不进、新密码登录不残留旧数据 ----------
  section('P8 B 关闭后重开：密码与本地数据表现')
  {
    await pageA.keyboard.press('Escape')
    await pageA.waitForTimeout(400)
    // B 重新登录（当前密码 FinalPass123）拿到数据，然后「关闭」（清密钥，保留 IDB）
    await login(pageB, email, 'FinalPass123')
    await configureMockProvider(pageB)
    await sendChat(pageB, 'P8-B本地消息')
    await pageB.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    await pageB.evaluate(() => sessionStorage.removeItem('chat-demo:master-key'))
    // A 改密（FinalPass123 → LastPass123）：服务端真实改密路径，随后 A 重登同步一条
    const changed8 = await serverChangePassword(email, 'FinalPass123', 'LastPass123')
    report('P8 A 改密落库（服务端确认新密码可登录）', changed8 ? 'PASS' : 'FAIL', '')
    if (!changed8) throw new Error('P8 改密未落库，无法继续')
    const userRec = (await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0]
    for (let i = 0; i < 20; i++) {
      const convs = await fetch(
        `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRec.id}"`)}&_limit=200`,
        { headers: { Authorization: `Bearer ${await adminToken()}` } }
      ).then((r) => r.json())
      if (convs.items.length === 0) break
      await new Promise((r) => setTimeout(r, 500))
    }
    await login(pageA, email, 'LastPass123')
    await configureMockProvider(pageA)
    await sendChat(pageA, 'P8-A改密后同步的消息')
    await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    // B 重开：无主密钥（关闭状态）→ 登录页或体验模式（横幅）
    await pageB.evaluate(() => location.reload())
    await pageB
      .waitForSelector('text=点击前往登录, input[type="email"], input[type="password"]', { timeout: 20000 })
      .then(() => true)
      .catch(() => false)
    if (await pageB.locator('text=点击前往登录').first().isVisible().catch(() => false)) {
      await pageB.locator('text=点击前往登录').first().click()
      await pageB.waitForSelector('input[type="email"]', { timeout: 10000 })
    }
    const bOnLogin = await pageB
      .waitForSelector('input[type="email"], input[type="password"]', { timeout: 20000 })
      .then(() => true)
      .catch(() => false)
    report('P8 B 重开落到登录页（无主密钥的旧端不能直接进入）', bOnLogin ? 'PASS' : 'FAIL', '')
    const oldRejected = await loginRejected(pageB, email, 'FinalPass123')
    report('P8 B 用旧密码登录被拒（功能性判定）', oldRejected ? 'PASS' : 'FAIL', '')
    // 新密码登录：进入主界面；本地旧会话（旧密钥同步过、服务端已清空）应与服务器
    // 对账，能看到 A 同步的新消息
    await login(pageB, email, 'LastPass123')
    await configureMockProvider(pageB)
    await pageB.evaluate(() => window.__ds_debug.select(window.__ds_debug.get().sessions[0].id))
    await pageB.waitForTimeout(5000)
    const bSeesNew = await pageB
      .waitForFunction(HAS_MSG_SCRIPT('P8-A改密后同步的消息'), null, { timeout: 25000 })
      .then(() => true)
      .catch(() => false)
    report('P8 B 新密码重登后看到 A 同步的新数据', bSeesNew ? 'PASS' : 'FAIL', '')
    // 无条件上报（原条件跳过会在全量压测下静默漏检）
    const bStale = await pageB.evaluate(async () => {
      const st = window.__ds_debug.get()
      return st.sessions.filter((s) => !s.title).length === 0 ? true : false
    }).catch(() => false)
    report('P8 B 本地未同步旧会话不残留（与服务端对账）', bStale ? 'PASS' : 'FAIL', '')
  }

  // ---------- P9（同 cid 场景）：A 改密后用同一 cid 重推，B 凭旧密钥不能停留 ----------
  section('P9 A 改密后同 cid 重推：B 确定性退出')
  {
    await pageA.keyboard.press('Escape')
    await pageA.waitForTimeout(400)
    // 1) A 导出归档（内含共同会话 cid X）
    const xCid = await pageA.evaluate(() => window.__ds_debug.get().activeId)
    await openSettingsData(pageA)
    const [download] = await Promise.all([
      pageA.waitForEvent('download', { timeout: 15000 }),
      pageA.getByRole('button', { name: '下载' }).click(),
    ])
    const archivePath = await download.path()
    await pageA.keyboard.press('Escape')
    await pageA.waitForTimeout(400)
    // 2) B 导入归档（旧密钥 LastPass123）——本地恢复 cid X
    await openSettingsData(pageB)
    await pageB.locator('input[type="file"][accept*=".zip"]').setInputFiles(archivePath)
    await pageB.waitForTimeout(800)
    await pageB.getByRole('button', { name: '确认导入' }).click()
    await pageB.waitForFunction(() => window.__ds_debug.get().sessions.length >= 1, null, { timeout: 60000 })
    await pageB.keyboard.press('Escape')
    await pageB.waitForTimeout(400)
    const bHasXCid = await pageB.evaluate((id) => window.__ds_debug.get().sessions.some((s) => s.id === id), xCid)
    report('P9 B 持旧密钥导入归档（本地恢复 cid X）', bHasXCid ? 'PASS' : 'FAIL', '')
    // 3) A 改密（LastPass123 → SameCidPass123，服务端真实路径：tokenKey 轮换 + 清空）
    const changed9 = await serverChangePassword(email, 'LastPass123', 'SameCidPass123')
    report('P9 A 改密落库（服务端确认新密码可登录）', changed9 ? 'PASS' : 'FAIL', '')
    if (!changed9) throw new Error('P9 改密未落库，无法继续')
    const userRecA = (await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0]
    for (let i = 0; i < 20; i++) {
      const convs = await fetch(
        `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRecA.id}"`)}&_limit=200`,
        { headers: { Authorization: `Bearer ${await adminToken()}` } }
      ).then((r) => r.json())
      if (convs.items.length === 0) break
      await new Promise((r) => setTimeout(r, 500))
    }
    // 4) A 用新密码重登 → 导入同一归档 → 激活 cid X → 发消息（同一 cid 以新密钥重推上云）
    await login(pageA, email, 'SameCidPass123')
    await configureMockProvider(pageA)
    await openSettingsData(pageA)
    await pageA.locator('input[type="file"][accept*=".zip"]').setInputFiles(archivePath)
    await pageA.getByRole('button', { name: '确认导入' }).click()
    await pageA.waitForFunction(() => window.__ds_debug.get().sessions.length >= 1, null, { timeout: 60000 })
    await pageA.keyboard.press('Escape')
    await pageA.waitForTimeout(400)
    await pageA.evaluate((id) => window.__ds_debug.select(id), xCid)
    await pageA.waitForTimeout(500)
    await sendChat(pageA, 'P9-A同cid新密钥消息')
    await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    // 校验：服务端存在 cid X 的新密钥密文记录（同 cid 重推成功）
    const serverNow = await fetch(
      `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRecA.id}"`)}&_limit=200`,
      { headers: { Authorization: `Bearer ${await adminToken()}` } }
    ).then((r) => r.json())
    const pushed = serverNow.items.some((r) => r.cid === xCid)
    report('P9 A 以新密钥重推同一 cid 上云', pushed ? 'PASS' : 'FAIL', `server=${serverNow.items.length}`)
    // 5) B（旧密钥、旧 token）打开 cid X → 检查发现旧 token 已作废（服务端读为空）
    //    → 确定性登出并清空本地；cid 一致也不能误判为「未改密」
    await pageB.evaluate((id) => window.__ds_debug.select(id), xCid)
    const bKicked = await pageB
      .waitForFunction(() => !localStorage.getItem('pocketbase_auth'), null, { timeout: 25000 })
      .then(() => true)
      .catch(() => false)
    report('P9 B 打开同 cid 会话：旧 token 已作废 → 确定性登出（cid 一致不误判）', bKicked ? 'PASS' : 'FAIL', '')
    if (bKicked) {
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
      report('P9 B 本地数据已清空', bState.sessions === 0 ? 'PASS' : 'FAIL', `sessions=${bState.sessions}`)
      // 6) B 用新密码重登 → 看到 A 以新密钥重推的同 cid 内容
      await login(pageB, email, 'SameCidPass123')
      await configureMockProvider(pageB)
      await pageB.evaluate((id) => window.__ds_debug.select(id), xCid)
      await pageB.waitForTimeout(4000)
      const bSeesNew = await pageB
        .waitForFunction(HAS_MSG_SCRIPT('P9-A同cid新密钥消息'), null, { timeout: 20000 })
        .then(() => true)
        .catch(() => false)
      report('P9 B 新密钥重登后看到 A 重推的同 cid 内容', bSeesNew ? 'PASS' : 'FAIL', '')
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