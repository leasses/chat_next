/**
 * e2e 全量运行器：依次跑 chat → settings → forgot → pwd → sync → edge → monkey → demo，
 * 汇总通过/失败并以非零退出码表示存在失败。任一套件异常不中断后续。
 * 前置：npm run build && npm run deploy:copy，PocketBase 已在 PB_URL 运行。
 *
 * 自足性：未显式指定 MOCK_API 时自动启动本地 mock 网关（127.0.0.1:8099），
 * 避免外部 mock 抖动/宕机污染回归结果。
 */
import { spawn } from 'node:child_process'

const suites = [
  ['chat', '聊天功能'],
  ['settings', '设置面板'],
  ['forgot', '忘记密码/清空重建'],
  ['pwd', '改密跨端'],
  ['sync', '多端同步'],
  ['edge', '边缘与极限'],
  ['monkey', 'Monkey 随机操作'],
  ['demo', '体验模式'],
]

// 本地 mock 网关：外部依赖不可用时保证回归可跑
let mockProc = null
let mockPort = 8099
if (!process.env.MOCK_API) {
  mockProc = spawn('node', ['e2e/mockServer.mjs'], {
    env: { ...process.env, E2E_MOCK_PORT: String(mockPort) },
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  process.env.MOCK_API = `http://127.0.0.1:${mockPort}`
  // 等 mock 端口就绪
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${mockPort}/health`)
      if (res.ok) break
    } catch {
      // 尚未就绪
    }
    await new Promise((r) => setTimeout(r, 200))
  }
}

let failedSuites = 0
for (const [file, label] of suites) {
  console.log(`\n======== 套件：${label}（${file}.mjs）========`)
  const code = await new Promise((resolve) => {
    const p = spawn('node', [`e2e/${file}.mjs`], { stdio: 'inherit', env: process.env })
    p.on('exit', resolve)
  })
  if (code !== 0) failedSuites++
}
if (mockProc) {
  mockProc.kill()
}
console.log(failedSuites === 0 ? '\n全部套件通过' : `\n${failedSuites} 个套件存在失败`)
process.exit(failedSuites > 0 ? 1 : 0)