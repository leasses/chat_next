/**
 * e2e 全量运行器：依次跑 chat → settings → forgot → sync → edge，
 * 汇总通过/失败并以非零退出码表示存在失败。任一套件异常不中断后续。
 * 前置：npm run build && npm run deploy:copy，PocketBase 已在 PB_URL 运行。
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
]

let failedSuites = 0
for (const [file, label] of suites) {
  console.log(`\n======== 套件：${label}（${file}.mjs）========`)
  const code = await new Promise((resolve) => {
    const p = spawn('node', [`e2e/${file}.mjs`], { stdio: 'inherit' })
    p.on('exit', resolve)
  })
  if (code !== 0) failedSuites++
}
console.log(failedSuites === 0 ? '\n全部套件通过' : `\n${failedSuites} 个套件存在失败`)
process.exit(failedSuites > 0 ? 1 : 0)