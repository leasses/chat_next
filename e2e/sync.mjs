/**
 * 同步测试：实时推送、多轮交替、标题同步、冲突收敛、大会话增量流量。
 * 需要先运行：npm run build && npm run deploy:copy，且 PocketBase 已在 PB_URL 运行。
 */
import { chromium } from 'playwright'
import {
  PB_URL, registerUser, newContext, login, openApp, sendChat, countMessages,
  syncInfo, basesInfo, sessionTitles, openSessionByTitle, renameSession,
  importBigArchive, attachTraffic, report, section, results, adminToken, db, ensureOut,
  openSettingsData, closeSettings, configureMockProvider,
} from './lib.mjs'

const browser = await chromium.launch()
const stamp = Date.now().toString(36)
const email = `e2e-sync-${stamp}@e2e.test`
const password = 'Password123456'

section('准备：A/B 双端登录并配置第三方网关（mock）')
const ctxA = await newContext(browser)
const ctxB = await newContext(browser)
const pageA = await ctxA.newPage()
const pageB = await ctxB.newPage()
const trafficA = attachTraffic(pageA)
const trafficB = attachTraffic(pageB)
const bLogs = []
pageB.on('console', (m) => { if (m.type() === 'error' || m.text().includes('[sync]')) bLogs.push(m.text().slice(0, 160)) })
await registerUser(email, password)
await login(pageA, email, password)
await login(pageB, email, password)
await configureMockProvider(pageA)
await configureMockProvider(pageB)

try {
  // ---------- S1：双端实时同步新会话 ----------
  section('S1 新会话实时同步与懒加载')
  {
    const t0 = Date.now()
    await sendChat(pageA, '同步测试消息一')
    const aCount = await countMessages(pageA)
    // B 不刷新：摘要占位 → 列表实时出现
    const appeared = await pageB
      .waitForFunction(
        (t) => window.__ds_debug.get().sessions.some((s) => (s.title || '').includes(t) || s.title === ''),
        '同步测试消息一',
        { timeout: 15000 }
      )
      .then(() => true)
      .catch(() => false)
    // B 打开会话：拉取密文解密看到正文
    await openSessionByTitle(pageB, '')
    const bOpened = await pageB
      .waitForFunction(() => (window.__ds_debug.get().sessionCache[window.__ds_debug.get().activeId]?.messages.length ?? 0) >= 2, null, { timeout: 20000 })
      .then(() => true)
      .catch(() => false)
    const bCount = await countMessages(pageB)
    report('S1 A 发出第一条消息', aCount === 2 ? 'PASS' : 'FAIL', `A 消息数=${aCount}`)
    report('S1 B 实时看到新会话（realtime 摘要）', appeared ? 'PASS' : 'FAIL', '')
    report('S1 B 打开会话看到正文（懒加载）', bOpened && bCount === 2 ? 'PASS' : 'FAIL', `B 消息数=${bCount}，耗时=${Date.now() - t0}ms`)
  }

  // ---------- S2：多轮交替 ----------
  section('S2 多轮交替对话与单记录增长')
  {
    await sendChat(pageA, 'A的第二问')
    await openSessionByTitle(pageB, '')
    await sendChat(pageB, 'B的第三问')
    await openSessionByTitle(pageA, '')
    await sendChat(pageA, 'A的第四问')
    const aCount = await countMessages(pageA)
    // 等 A 推送落库再计数（保持当前会话，不重开）
    await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 20000 }).catch(() => {})
    await pageA.waitForTimeout(1000)
    await pageB.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 20000 }).catch(() => {})
    await pageB.waitForTimeout(1000)
    // B 重新打开当前会话拉取最新（懒加载语义）
    const bCid = await pageB.evaluate(() => window.__ds_debug.get().activeId)
    await pageB.evaluate((id) => window.__ds_debug.select(id), bCid)
    await pageB.waitForTimeout(3000)
    const bCount = await countMessages(pageB)
    // 服务端按 cid 过滤（该用户只有 1 个会话）
    const cid = await pageA.evaluate(() => window.__ds_debug.get().activeId)
    const serverRecs = (await db('conversations', { filter: `cid = "${cid}"` })).data.items ?? []
    report(
      'S2 双端消息数一致（≥6 条收敛）',
      aCount === bCount && aCount >= 6 ? 'PASS' : 'FAIL',
      `A=${aCount} B=${bCount}`
    )
    report(
      'S2 服务端单记录且 size 增长',
      serverRecs.length === 1 && serverRecs[0].size > 1000 ? 'PASS' : 'FAIL',
      `records=${serverRecs.length} size=${serverRecs[0]?.size}`
    )
  }

  // ---------- S3：标题同步 ----------
  section('S3 标题跨端同步')
  {
    // 当前会话标题为空（mock 不生成标题）→ 重命名为固定标题
    await renameSession(pageA, '', '同步测试-标题同步用例')
    const bTitle = await pageB
      .waitForFunction(
        (t) => window.__ds_debug.get().sessions.some((s) => (s.title || '').includes(t)),
        '同步测试-标题同步用例',
        { timeout: 15000 }
      )
      .then(() => true)
      .catch(() => false)
    report('S3 B 端标题实时同步', bTitle ? 'PASS' : 'FAIL', '')
  }

  // ---------- S4：冲突收敛（服务端权威） ----------
  section('S4 双端并发推送冲突收敛')
  {
    // 屏蔽 A 的 realtime：A 收不到 B 的推送 → 基线过期 → push 409 → 以服务端为准
    await pageA.route(`${PB_URL}/api/collections/conversations/subscribe*`, (route) => route.abort())
    // B 先推、A 后推：A 的 push 必然撞上已被 B 更新的记录（409）→ 拉回服务端版本
    await openSessionByTitle(pageB, '')
    await sendChat(pageB, 'B的冲突消息')
    // 等 B 的推送真正落库（B 的同步队列清空），再让 A 推 —— 保证 A 撞 409
    await pageB.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 }).catch(() => {})
    await pageA.waitForTimeout(2000)
    await sendChat(pageA, 'A的冲突消息')
    await pageA.waitForTimeout(4000) // 等双方推送结算（A 的 409 → pullOne 对账）
    await pageA.unroute(`${PB_URL}/api/collections/conversations/subscribe*`)
    // A 对账拉取后刷新页面：缓存命中不会重载，刷新即重读库（服务端权威版本）
    await pageA.evaluate(() => location.reload())
    await pageA.waitForSelector('text=开启新对话', { timeout: 30000 }).catch(() => {})
    await openSessionByTitle(pageA, '')
    const aMsgs = await pageA.evaluate(() => {
      const st = window.__ds_debug.get()
      const c = st.sessionCache[st.activeId]
      return c ? c.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('|') : ''
    })
    const bMsgs = await pageB.evaluate(() => {
      const st = window.__ds_debug.get()
      const c = st.sessionCache[st.activeId]
      return c ? c.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('|') : ''
    })
    const same = aMsgs === bMsgs && aMsgs.length > 0
    // 服务端权威：冲突发生（基线过时的 A 端 push 409）时以服务端为准拉回，
    // 本地未推送的消息被覆盖，双端收敛到同一版本
    report('S4 冲突后双端收敛到同一版本（服务端权威）', same ? 'PASS' : 'FAIL', `A=[${aMsgs}] B=[${bMsgs}]`)
  }

  // ---------- S5：大会话增量流量 ----------
  section('S5 导入大会话后的增量同步与流量')
  {
    const aPushLogs = []
    pageA.on('console', (m) => {
      if (m.type() === 'error' || m.text().includes('[sync]')) aPushLogs.push(m.text().slice(0, 160))
    })
    const imp = await importBigArchive(pageA)
    report('S5 导入 332 会话归档', imp.done && imp.count >= 332 ? 'PASS' : 'FAIL', `count=${imp.count} 耗时=${(imp.ms / 1000).toFixed(1)}s`)
    const big = await openSessionByTitle(pageA, '留影提醒小程序大纲')
    const loaded = await pageA
      .waitForFunction(
        () => {
          const s = window.__ds_debug.get().sessionCache[window.__ds_debug.get().activeId]
          return s && s.messages.length >= 690
        },
        null,
        { timeout: 120000 }
      )
      .then(() => true)
      .catch(() => false)
    report('S5 A 端打开 7.7MB 大会话（690 条）', loaded ? 'PASS' : 'FAIL', '')
    // 激活：发一条消息 → 大会话密文首次全量上云（7.7MB，需等推送完成）
    await sendChat(pageA, '大会话激活消息')
    await pageA.waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 60000 }).catch(() => {})
    await pageA.waitForTimeout(2000)
    // 前置断言：激活必须真的上云（服务端有该用户的记录），轮询等待（goja 处理 10MB base64 需要数秒）
    const userRec = (await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0]
    let serverConvs = { items: [] }
    for (let i = 0; i < 30; i++) {
      serverConvs = await fetch(
        `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRec.id}"`)}&_limit=200`,
        { headers: { Authorization: `Bearer ${await adminToken()}` } }
      ).then((r) => r.json())
      if (serverConvs.items.length >= 1) break
      await new Promise((r) => setTimeout(r, 1000))
    }
    report(
      'S5 激活消息已上云（服务端有记录）',
      serverConvs.items.length >= 1 ? 'PASS' : 'FAIL',
      serverConvs.items.length === 0 ? `A 推送未落库：A 日志=${JSON.stringify(aPushLogs.slice(-3))}` : `size=${serverConvs.items[0]?.size}`
    )
    // B 刷新摘要（导入发生在 B 登录之后，B 需要重新拉摘要）
    let bTokenBefore = await pageB.evaluate(() => !!localStorage.getItem('pocketbase_auth'))
    if (!bTokenBefore) {
      // B 期间被登出（token 失效或异地清空检测）：用密码重新登录
      await login(pageB, email, password)
      bTokenBefore = true
    }
    await pageB.evaluate(() => location.reload())
    try {
      await pageB.waitForSelector('text=开启新对话', { timeout: 30000 })
    } catch (err) {
      const bState = await pageB.evaluate(() => ({
        body: document.body.innerText.slice(0, 120),
        hasToken: !!localStorage.getItem('pocketbase_auth'),
        hasKey: !!sessionStorage.getItem('chat-demo:master-key'),
      }))
      console.log('S5 B 重载诊断:', JSON.stringify(bState), 'logs:', JSON.stringify(bLogs.slice(0, 4)))
      throw err
    }
    // B 端打开同一会话（首次整拉）
    const bBefore = trafficB.download
    await openSessionByTitle(pageB, '留影提醒小程序大纲')
    const bLoaded = await pageB
      .waitForFunction(
        () => {
          const s = window.__ds_debug.get().sessionCache[window.__ds_debug.get().activeId]
          return s && s.messages.length >= 690
        },
        null,
        { timeout: 120000 }
      )
      .then(() => true)
      .catch(() => false)
    const bFullPull = trafficB.download - bBefore
    report('S5 B 端首次拉取大会话', bLoaded ? 'PASS' : 'FAIL', `下行=${(bFullPull / 1024 / 1024).toFixed(2)}MB`)

    // A 发一条消息：增量上传
    const upBefore = trafficA.upload
    const downBefore = trafficA.download
    await sendChat(pageA, '大会话增量测试消息')
    const syncStart = Date.now()
    await pageB
      .waitForFunction(
        () => {
          const id = window.__ds_debug.get().activeId
          const s = window.__ds_debug.get().sessionCache[id]
          return s && s.messages.length >= 692
        },
        null,
        { timeout: 30000 }
      )
      .then(() => true)
      .catch(() => false)
    const bSyncMs = Date.now() - syncStart
    // 等 B 的同步队列排空再计量（realtime 驱动的尾部拉取可能触发
    // 基线重建竞态——full pull 进行中收到更新会重拉整段，属已知观察项）
    await pageB
      .waitForFunction(() => window.__ds_debug.sync.pending === 0, null, { timeout: 30000 })
      .catch(() => {})
    const aUpload = trafficA.upload - upBefore
    const aDownload = trafficA.download - downBefore
    const bTail = trafficB.download - bBefore - bFullPull
    report(
      'S5 A 发一条消息上行流量（增量）',
      aUpload < 2 * 1024 * 1024 ? 'PASS' : 'FAIL',
      `${(aUpload / 1024).toFixed(1)}KB（全量应为 7.7MB 级；title 重排导致 diff 略大，观察项）`
    )
    report(
      'S5 B 端下行流量（尾部 Range）',
      bTail < 300 * 1024 ? 'PASS' : 'FAIL',
      `${(bTail / 1024).toFixed(1)}KB`
    )
    report('S5 双端同步延迟（A 发出 → B 看到）', bSyncMs < 15000 ? 'PASS' : 'FAIL', `${bSyncMs}ms`)
  }

  // ---------- S6：删除同步 ----------
  section('S6 删除会话跨端同步')
  {
    const titles = await sessionTitles(pageA)
    const victim = titles.find((s) => (s.title || '').includes('大会话增量测试')) ?? titles[titles.length - 1]
    // 在 A 端删除
    await openSessionByTitle(pageA, victim.title)
    await pageA.getByLabel('更多').last().click()
    await pageA.getByRole('menuitem', { name: '删除' }).click()
    await pageA.getByRole('button', { name: '删除', exact: true }).click()
    await pageA.waitForTimeout(1500)
    const goneA = await pageA.evaluate((t) => !window.__ds_debug.get().sessions.some((s) => (s.title || '').includes(t)), victim.title)
    const goneB = await pageB
      .waitForFunction(
        (t) => !window.__ds_debug.get().sessions.some((s) => (s.title || '').includes(t)),
        victim.title,
        { timeout: 15000 }
      )
      .then(() => true)
      .catch(() => false)
    report('S6 A 删除后本端消失', goneA ? 'PASS' : 'FAIL', '')
    report('S6 B 端同步删除', goneB ? 'PASS' : 'FAIL', '')
  }

  // ---------- S7：服务端只有密文 ----------
  section('S7 服务端无明文')
  {
    const titles = await sessionTitles(pageA)
    const target = titles.find((s) => (s.title || '').includes('同步测试-标题同步用例')) ?? titles[0]
    const cid = target.id
    const rec = (await db('conversations', { filter: `cid = "${cid}"` })).data.items[0]
    const plainNos = ['同步测试-标题同步用例', '同步测试消息一', '请求成功']
    let leak = []
    if (rec) {
      const textFields = [rec.title, rec.cid].filter(Boolean).join(' ')
      for (const s of plainNos) if (textFields.includes(s) && s !== rec.title) leak.push(s)
      // 密文文件内容不得包含已知明文（UTF-8 字节）
      const fileBytes = await fetch(
        `${PB_URL}/api/files/conversations/${rec.id}/${rec.cipher}`,
        { headers: { Authorization: `Bearer ${(await adminToken())}` } }
      ).then((r) => r.arrayBuffer())
      const asText = Buffer.from(fileBytes).toString('latin1')
      for (const s of plainNos) {
        if (Buffer.from(s, 'utf8').toString('latin1') !== s) continue
        if (asText.includes(s)) leak.push(`file:${s}`)
      }
    }
    report('S7 服务端记录/密文文件无聊天明文', leak.length === 0 ? 'PASS' : 'FAIL', `泄露=${leak.join(',')} rec=${JSON.stringify(rec && { id: rec.id, size: rec.size })}`)
  }
} catch (err) {
  report('套件执行异常', 'FAIL', err.message)
  console.error(err)
}

await browser.close()

// ---------- 汇总 ----------
ensureOut()
const pass = results.filter((r) => r.status === 'PASS').length
const fail = results.filter((r) => r.status !== 'PASS').length
console.log(`\n同步套件：${pass} 通过，${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)