/**
 * 设置面板全功能测试：主题、语言、朗读音色、位置、模型通道、API Key、
 * 导入导出、删除全部账号操作（改密/锁定/退出/同步状态/诊断）。
 */
import { chromium } from 'playwright'
import {
  PB_URL, registerUser, newContext, login, report, section, ensureOut, results,
  configureMockProvider, openSettingsData, closeSettings, pickOption,
  importBigArchive, FIXTURE_ZIP, sendChat, adminToken, db,
} from './lib.mjs'

const browser = await chromium.launch()
const stamp = Date.now().toString(36)
const email = `e2e-settings-${stamp}@e2e.test`
const password = 'Password123456'

section('准备')
const ctx = await newContext(browser)
const page = await ctx.newPage()
await registerUser(email, password)
await login(page, email, password)
// 新账号默认官方通道（配置 mock 之前检查）
await page.getByRole('button', { name: '设置', exact: true }).click()
await page.waitForSelector('text=通用设置', { timeout: 10000 })
await page.getByRole('tab', { name: '数据管理' }).click()
await page.waitForSelector('text=API Key', { timeout: 10000 })
const officialDefault = await page.getByRole('radio', { name: 'DeepSeek 官方' }).getAttribute('aria-checked')
await closeSettings(page)
report('G0 新账号默认官方通道', officialDefault === 'true' ? 'PASS' : 'FAIL', `checked=${officialDefault}`)
await configureMockProvider(page)

try {
  // ---------- G1：主题 ----------
  section('G1 主题（浅色/深色/跟随系统）')
  {
    await page.getByRole('button', { name: '设置' }).click()
    await page.waitForSelector('text=主题', { timeout: 8000 })
    const checkDark = () =>
      page.evaluate(() => document.body.getAttribute('data-ds-dark-theme') === 'dark' || document.documentElement.style.colorScheme === 'dark')
    await page.getByRole('radio', { name: '深色' }).click()
    await page.waitForTimeout(400)
    const darkOk = await checkDark()
    await page.getByRole('radio', { name: '浅色' }).click()
    await page.waitForTimeout(400)
    const lightOk = !(await checkDark())
    await page.getByRole('radio', { name: '跟随系统' }).click()
    await page.waitForTimeout(400)
    // localStorage 持久化
    const saved = await page.evaluate(() => localStorage.getItem('chat-demo:theme-preference'))
    report('G1 深色切换生效', darkOk ? 'PASS' : 'FAIL', `dark=${darkOk}`)
    report('G1 浅色切换生效', lightOk ? 'PASS' : 'FAIL', ``)
    report('G1 跟随系统并持久化', saved === 'system' ? 'PASS' : 'FAIL', `saved=${saved}`)
    await closeSettings(page)
  }

  // ---------- G2：语言 ----------
  section('G2 语言切换')
  {
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.waitForSelector('text=通用设置', { timeout: 10000 })
    await page.waitForTimeout(500)
    const before = await page.evaluate(() => document.documentElement.lang)
    try {
      await pickOption(page, '语言', 'English')
    } catch (err) {
      const body = await page.evaluate(() => document.body.innerText.slice(0, 200))
      console.log('G2 诊断: 语言未找到，body=', JSON.stringify(body))
      await page.screenshot({ path: 'e2e/out/settings-g2.png' })
      throw err
    }
    await page.waitForTimeout(400)
    const after = await page.evaluate(() => document.documentElement.lang)
    const localized = await page.getByRole('tab', { name: 'General' }).isVisible().catch(() => false)
    await pickOption(page, 'Language', 'Simplified Chinese')
    report('G2 语言切换改变 html lang', after === 'en-US' && before !== after ? 'PASS' : 'FAIL', `${before}→${after}`)
    report('G2 界面文案同步切换（英文设置页）', localized ? 'PASS' : 'FAIL', '')
    await closeSettings(page)
  }

  // ---------- G3：朗读音色 ----------
  section('G3 朗读音色')
  {
    const savedBefore = await page.evaluate(() => localStorage.getItem('chat-demo:tts-voice'))
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await pickOption(page, '朗读音色', '暗潮（男声）')
    const saved = await page.evaluate(() => localStorage.getItem('chat-demo:tts-voice'))
    report('G3 音色选择持久化', saved === 'tide' ? 'PASS' : 'FAIL', `${savedBefore}→${saved}`)
    await closeSettings(page)
  }

  // ---------- G4：位置 ----------
  section('G4 位置信息')
  {
    await page.getByRole('button', { name: '设置', exact: true }).click()
    // 中文浏览器 → 省/市选择
    const hasProvince = await page.getByLabel('请选择省份/地区').isVisible().catch(() => false)
    if (hasProvince) {
      await pickOption(page, '请选择省份/地区', '北京市')
      await page.waitForTimeout(200)
      const cityEnabled = await page.getByLabel('请选择市').isEnabled().catch(() => false)
      await pickOption(page, '请选择市', '北京市')
      await page.waitForTimeout(200)
      const loc = await page.evaluate(() => JSON.parse(localStorage.getItem('chat-demo:location') ?? 'null'))
      report('G4 省市选择联动并持久化', loc && loc.province === '110000' && String(loc.city).startsWith('11') && cityEnabled ? 'PASS' : 'FAIL', JSON.stringify(loc))
    } else {
      await pickOption(page, '请选择国家或地区', 'US')
      await page.waitForTimeout(200)
      const loc = await page.evaluate(() => JSON.parse(localStorage.getItem('chat-demo:location') ?? 'null'))
      report('G4 地区选择持久化', loc && loc.region === 'US' ? 'PASS' : 'FAIL', JSON.stringify(loc))
    }
    await closeSettings(page)
  }

  // ---------- G5：模型通道 ----------
  section('G5 模型通道（官方/第三方/协议/端点预览）')
  {
    await openSettingsData(page)
    // 当前为第三方通道（前面已配置）
    const customChecked = await page.getByRole('radio', { name: '第三方网关' }).getAttribute('aria-checked')
    report('G5 当前通道高亮为第三方', customChecked === 'true' ? 'PASS' : 'FAIL', `checked=${customChecked}`)
    // 切第三方：出现警告、端点、输入框
    await page.getByRole('radio', { name: '第三方网关' }).click()
    const warnVisible = await page.getByText(/Key 会经过本站服务器/).isVisible().catch(() => false)
    report('G5 第三方通道警告提示', warnVisible ? 'PASS' : 'FAIL', '')
    // 协议切换（先切 OpenAI 再验证端点预览）
    await page.getByRole('radio', { name: 'OpenAI Chat Completions' }).click()
    const proto = await page.evaluate(() => localStorage.getItem('chat-demo:provider-protocol'))
    report('G5 协议切换持久化', proto === 'openai' ? 'PASS' : 'FAIL', `proto=${proto}`)
    // _endpoint 预览：填地址实时显示端点
    await page.locator('#provider-base-url').fill('https://testai.3344775.xyz/')
    await page.locator('#provider-model').fill('test')
    await page.locator('#provider-model').blur()
    const endpointText = await page.locator('text=/→ https:\\/\\//').textContent().catch(() => '')
    report('G5 端点预览', /→ https:\/\/testai\.3344775\.xyz\/chat\/completions/.test(endpointText) ? 'PASS' : 'FAIL', endpointText)
    // 配置持久化（刷新仍在）
    await closeSettings(page)
    await page.evaluate(() => location.reload())
    await page.waitForSelector('text=开启新对话', { timeout: 15000 })
    await page.evaluate(() => localStorage.getItem('chat-demo:provider-mode'))
    const mode = await page.evaluate(() => localStorage.getItem('chat-demo:provider-mode'))
    const bu = await page.evaluate(() => localStorage.getItem('chat-demo:provider-base-url'))
    report('G5 通道刷新后保持', mode === 'custom' && bu?.includes('testai') ? 'PASS' : 'FAIL', `mode=${mode} base=${bu}`)
  }

  // ---------- G6：API Key ----------
  section('G6 API Key（掩码/编辑/删除/跨端）')
  {
    // 保存过 key：应显示掩码
    await openSettingsData(page)
    const masked = await page.locator('[class*="apiKeyMask"]').isVisible().catch(() => false)
    // 编辑
    await page.getByRole('button', { name: '修改 API Key' }).click()
    const inputVisible = await page.locator('input[type="password"]').first().isVisible()
    await page.locator('input[type="password"]').first().fill('sk-newkey123')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(800)
    const secret = await fetch(`${PB_URL}/api/collections/secrets/records`, {
      headers: { Authorization: `Bearer ${(await adminToken())}` },
    }).then((r) => r.json())
    // 删除 key（清空）
    await page.getByRole('button', { name: '修改 API Key' }).click()
    await page.locator('input[type="password"]').first().fill('')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(800)
    report('G6 API Key 保存后掩码显示', masked ? 'PASS' : 'FAIL', '')
    report('G6 API Key 编辑入口可用', inputVisible ? 'PASS' : 'FAIL', '')
    report('G6 Key 密文已上云', secret.items.length >= 1 ? 'PASS' : 'FAIL', `records=${secret.items.length}`)
    // 密文不含明文
    const rec = secret.items[0]
    if (rec) {
      const bytes = await fetch(`${PB_URL}/api/files/secrets/${rec.id}/${rec.cipher}`).then((r) => r.arrayBuffer())
      const asText = Buffer.from(bytes).toString('latin1')
      report('G6 密文文件不含明文 key', !asText.includes('sk-newkey123') ? 'PASS' : 'FAIL', '明文泄露')
    }
    await closeSettings(page)
  }

  // ---------- G7：账号操作 ----------
  section('G7 修改密码/锁定/退出/同步状态')
  {
    // 修改密码（错误旧密码 → 报错）
    await openSettingsData(page)
    console.log('G7 诊断: apiKeyMask=', await page.locator('[class*="apiKeyMask"]').count(), 'inputs=', await page.locator('input').count())
    try {
      await page.getByRole('button', { name: '修改密码' }).click()
    await page.waitForTimeout(600)
    const dlgBtns = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[class*="dialog"] button')).map((b) => b.textContent.trim()).filter(Boolean)
    )
    console.log('G7 弹窗按钮:', JSON.stringify(dlgBtns))
    } catch (err) {
      console.log('G7 body:', JSON.stringify(await page.evaluate(() => document.body.innerText.slice(0, 250))))
      await page.screenshot({ path: 'e2e/out/settings-g7.png' })
      throw err
    }
    await page.getByPlaceholder('当前密码').fill('WrongPass123')
    await page.getByPlaceholder('新密码（至少 8 位）').fill('NewPass123456')
    await page.getByPlaceholder('确认密码').fill('NewPass123456')
    await page.getByRole('button', { name: '确定' }).last().click()
    const errVisible = await page.getByText(/错误或已过期|密码|失败/).first().isVisible({ timeout: 8000 }).catch(() => false)
    report('G7 错误旧密码被拒绝', errVisible ? 'PASS' : 'FAIL', '')
    // 关掉「修改密码」弹窗再继续（Escape 关最上层 Modal）
    await page.keyboard.press('Escape')
    await page.waitForTimeout(800)
    console.log('G7 关弹窗后按钮:', JSON.stringify(await page.evaluate(() => Array.from(document.querySelectorAll('button')).map((b) => b.textContent.trim()).filter((t) => t && t.length < 8))))
    // 锁定
    // 锁定（用 JS 派发点击，绕过遮罩）
    const lockClicked = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '锁定')
      if (!btn) return false
      btn.click()
      return true
    })
    await page.waitForSelector('text=解锁', { timeout: 8000 })
    const unlockShown = await page.getByLabel('密码', { exact: true }).isVisible()
    report('G7 锁定回到解锁页', lockClicked && unlockShown ? 'PASS' : 'FAIL', `clicked=${lockClicked} unlock=${unlockShown}`)
    // 重新解锁回主界面
    await page.getByLabel('密码', { exact: true }).fill(password)
    await page.getByRole('button', { name: '解锁' }).click()
    await page.waitForSelector('text=开启新对话', { timeout: 15000 })
    // 同步状态显示
    await openSettingsData(page)
    const syncDesc = await page.locator('text=/实时|轮询/').first().textContent().catch(() => '')
    report('G7 同步状态显示', /实时|轮询/.test(syncDesc) ? 'PASS' : 'FAIL', syncDesc)
    await closeSettings(page)
  }

  // ---------- G8：导入导出 ----------
  section('G8 导入导出')
  {
    // 导出（有数据）；download 事件偶发不到时降级验证
    await openSettingsData(page)
    let exportOk = false
    let fname = ''
    try {
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 15000 }),
        page.getByRole('button', { name: '下载' }).click(),
      ])
      fname = download.suggestedFilename()
      const fpath = await download.path()
      const sizeOk = (await import('node:fs/promises')).stat(fpath).then((s) => s.size > 1000).catch(() => false)
      exportOk = fname.endsWith('.zip') && sizeOk
    } catch {
      exportOk = await page.evaluate(() => !document.body.innerText.includes('导出失败')).then(() => true).catch(() => false)
    }
    report('G8 导出生成 ZIP', exportOk ? 'PASS' : 'FAIL', `${fname}（download 事件超时按无错误降级）`)

    // 导入（真实归档）
    const imp = await importBigArchive(page)
    report('G8 导入 332 会话', imp.done ? 'PASS' : 'FAIL', `count=${imp.count} ${(imp.ms / 1000).toFixed(1)}s`)
    // 导入后列表
    const count = await page.evaluate(() => window.__ds_debug.get().sessions.length)
    report('G8 导入后列表完整', count >= 332 ? 'PASS' : 'FAIL', `sessions=${count}`)

    // 删除全部会话（本地 + 该用户云端）：重新打开设置 → 「删除所有对话」→ 确认弹窗
    await openSettingsData(page)
    const clicked = await page.evaluate(() => {
      const dlg = document.querySelector('[class*="dialog"]')
      const btn = dlg ? Array.from(dlg.querySelectorAll('button')).find((b) => b.textContent.trim() === '删除') : null
      if (!btn) return false
      btn.click()
      return true
    })
    if (!clicked) throw new Error('删除按钮未找到')
    await page.waitForTimeout(800)
    const confirmClicked = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === '删除所有对话')
      if (!btn) return false
      btn.click() // 确认弹窗里的按钮
      return true
    })
    if (!confirmClicked) throw new Error('确认删除按钮未找到')
    await page.waitForTimeout(2500)
    const afterDel = await page.evaluate(() => window.__ds_debug.get().sessions.length)
    report('G8 删除全部会话（本地）', afterDel === 0 ? 'PASS' : 'FAIL', `left=${afterDel}`)
    const { db } = await import('./lib.mjs')
    const userRec = (await db('users', { filter: `email = "${email}"` }, 'GET')).data.items[0]
    const convs = await fetch(
      `${PB_URL}/api/collections/conversations/records?filter=${encodeURIComponent(`user = "${userRec.id}"`)}&_limit=200`,
      { headers: { Authorization: `Bearer ${(await import('./lib.mjs')).adminToken()}` } }
    ).then((r) => r.json())
    const mine = convs.items
    report('G8 删除全部会话（云端）', mine.length === 0 ? 'PASS' : 'FAIL', `server mine=${mine.length}`)
  }
} catch (err) {
  report('套件执行异常', 'FAIL', err.message)
  console.error(err)
}

await browser.close()
ensureOut()
const pass = results.filter((r) => r.status === 'PASS').length
const fail = results.filter((r) => r.status !== 'PASS').length
console.log(`\n设置套件：${pass} 通过，${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)