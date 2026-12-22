/**
 * 数据库部署兼容性检查（只读，不修改任何数据）。
 *
 * 背景：conversations.cipher 是「文件类型」字段——密文以文件形式存储
 * （文件名 {记录id}_cipher.bin，文件字段上限 50MB），客户端只发增量
 * diff_cipher（base64），create/update 钩子在服务端合并后写文件。
 * 这样绕开了 PB 文本字段 1M 字符限制，大会话（几十 MB）也能同步。
 *
 * 旧库直接部署的坑：旧库的 _migrations 记录是旧文件名（如
 * 1795053615_xxx.js），与仓库 pb_migrations 的文件名不一致 → PB 启动时
 * 会认为迁移未应用 → 重复建集合 → UNIQUE constraint 崩溃。
 *
 * 结论：服务器沿用旧库时，只部署 pb_public + pb_hooks + pocketbase 可执行
 * 文件，不要部署仓库里的 pb_migrations 目录（结构已兼容，无需迁移）。
 *
 * 用法：node scripts/check-db-compat.mjs
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'

const DB_FILE = 'pocketbase/pb_data/data.db'

if (!existsSync(DB_FILE)) {
  console.error(`未找到数据库：${DB_FILE}`)
  process.exit(1)
}

const db = new DatabaseSync(DB_FILE)
const problems = []
const info = []

// 目标结构（与当前代码/钩子匹配）
const EXPECTED = {
  conversations: ['user', 'cid', 'title', 'crc', 'size', 'cipher'],
  users: ['crypto_salt'],
  secrets: ['user', 'cipher'],
  verifications: ['email', 'code_hash', 'expires', 'used'],
}

for (const [name, required] of Object.entries(EXPECTED)) {
  const row = db.prepare('SELECT schema FROM _collections WHERE name=?').get(name)
  if (!row) {
    problems.push(`集合 ${name} 缺失——需要初始化全新库`)
    continue
  }
  const fields = JSON.parse(row.schema).map((f) => f.name)
  const missing = required.filter((f) => !fields.includes(f))
  if (missing.length) {
    problems.push(`集合 ${name} 缺字段：${missing.join(', ')}`)
  } else {
    info.push(`集合 ${name} ✓（${fields.join(', ')}）`)
  }

  if (name === 'conversations') {
    const cipher = JSON.parse(row.schema).find((f) => f.name === 'cipher')
    if (cipher.type !== 'file') {
      problems.push(
        `conversations.cipher 当前是 ${cipher.type} 类型，期望 file（密文文件存储）——需要迁移到文件类型`
      )
    } else {
      info.push(`conversations.cipher ✓ file 类型（上限 ${cipher.options.maxSize} 字节）`)
    }
  }
}

// 迁移文件名是否已对齐（决定能否安全部署仓库 pb_migrations）
const migrations = db.prepare('SELECT file FROM _migrations').all().map((m) => m.file)
const hasRepoMigration = migrations.some((f) => f.includes('1795113924') || f.includes('1795200001'))
if (hasRepoMigration) {
  info.push('迁移记录已对齐仓库 pb_migrations（可安全部署迁移目录）')
} else {
  info.push(
    '迁移记录为旧文件名——部署时【不要】带上仓库 pb_migrations 目录，否则 PB 启动会因' +
      '重复建集合报 UNIQUE constraint 崩溃'
  )
}

// 数据健全性
const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n
const convCount = db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n
info.push(`数据量：users=${userCount}，conversations=${convCount}`)

// cipher 字段值应为文件引用（{id}_cipher.bin）
const badCipher = db
  .prepare("SELECT COUNT(*) AS n FROM conversations WHERE cipher NOT LIKE '%\_cipher.bin' ESCAPE '\\'")
  .get().n
if (badCipher > 0) {
  problems.push(`${badCipher} 条会话的 cipher 值不是文件引用（期望 {id}_cipher.bin）`)
}

console.log('\n数据库兼容性检查：')
info.forEach((line) => console.log('  ✓ ' + line))
if (problems.length) {
  console.log('\n发现问题：')
  problems.forEach((line) => console.log('  ✗ ' + line))
  process.exit(1)
}
console.log('\n结论：数据库与当前代码兼容，可直接部署 pb_public + pb_hooks（勿带 pb_migrations）')
db.close()