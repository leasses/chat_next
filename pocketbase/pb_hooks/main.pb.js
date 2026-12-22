// PocketBase JS hook：注册前校验邮箱验证码 + 同步引擎业务 hook。
//
// 注意：PB 的 goja 每个回调独立编译，文件顶层的函数/常量在 handler 内不可见，
// 因此所有逻辑都写在对应回调内部，跨回调只通过数据库传递状态。
//
//   POST /api/verify/request  { email } -> 生成 6 位码，写 verifications，发信
//   POST /api/collections/users/records { email, password, passwordConfirm, code } -> 校验后建号
//
// 同步引擎（conversations 按 diff 增量拼接）：
//   - users update：tokenKey 轮换（改密）时删除该用户全部 conversations（含密文文件）
//   - conversations create：off 必为 0，diff=整段密文，校验后落 cipher 文件
//   - conversations update：base_crc 对齐基线 → 读旧密文 → concat(prefix, diff) → 校验 new_crc → 落新文件
//
// 这些自定义字段（diff_cipher、base_crc、off、diff_crc、new_crc、title）不在 schema 里，
// 通过 $apis.requestInfo(e.httpContext).data 读取原始请求体。

/// <reference path="../pb_data/types.d.ts" />

// ---------------------------------------------------------------------------
// 同步引擎用到的 CRC32 与 base64 解码：goja 每个回调独立编译，顶层函数在
// handler 内不可见（ReferenceError），因此下面两个 conversations hook 各自内联。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 注册：邮箱验证码
// ---------------------------------------------------------------------------

routerAdd('POST', '/api/verify/request', (c) => {
  const CODE_TTL = 10 * 60 * 1000
  const RESEND_INTERVAL = 60 * 1000
  const DAILY_LIMIT = 10
  const IP_HOURLY_LIMIT = 20

  const data = $apis.requestInfo(c).data
  const email = String(data.email || '').trim().toLowerCase()
  if (!email || email.indexOf('@') < 0) {
    throw new BadRequestError('邮箱格式不正确')
  }

  const now = Date.now()
  const dao = $app.dao()

  const recent = dao.findRecordsByFilter('verifications', 'email = {:email}', '-created', 1, 0, { email })
  if (recent.length > 0) {
    // PB 日期字段存为 "2026-12-22 16:38:23.213Z"（空格分隔），goja 的
    // new Date() 不解析该格式（返回 NaN）——替换成 T 分隔再解析
    const last = Date.parse(String(recent[0].getString('created')).replace(' ', 'T'))
    if (!Number.isNaN(last) && now - last < RESEND_INTERVAL) {
      throw new BadRequestError('请求过于频繁，请稍后再试')
    }
    const today = dao.findRecordsByFilter(
      'verifications',
      'email = {:email} && created > {:since}',
      '',
      1000,
      0,
      { email, since: new Date(now - 86400000).toISOString() }
    )
    if (today.length >= DAILY_LIMIT) {
      throw new BadRequestError('今日验证码次数已达上限')
    }
  }

  const ip = c.realIP()
  if (ip) {
    const hourly = dao.findRecordsByFilter(
      'verifications',
      'ip = {:ip} && created > {:since}',
      '',
      1000,
      0,
      { ip, since: new Date(now - 3600000).toISOString() }
    )
    if (hourly.length >= IP_HOURLY_LIMIT) {
      throw new BadRequestError('请求过于频繁，请稍后再试')
    }
  }

  // 6 位数字：从 PB 的加密安全随机串里取数字字符
  const raw = $security.randomString(24)
  let code = ''
  for (let i = 0; i < raw.length && code.length < 6; i++) {
    const ch = raw.charCodeAt(i)
    if (ch >= 48 && ch <= 57) code += raw[i]
  }
  while (code.length < 6) {
    code += String(Math.floor(Math.random() * 10))
  }

  const hash = $security.sha256(email + ':' + code + ':' + $app.settings().meta.appName)

  const rec = new Record(dao.findCollectionByNameOrId('verifications'))
  rec.set('email', email)
  rec.set('code_hash', hash)
  rec.set('expires', new Date(now + CODE_TTL).toISOString())
  rec.set('used', false)
  if (ip) rec.set('ip', ip)
  dao.saveRecord(rec)

  try {
    const settings = $app.settings()
    const message = new MailerMessage({
      from: { address: settings.meta.senderAddress, name: settings.meta.senderName },
      to: [{ address: email }],
      subject: 'Chat Demo 验证码',
      text: '你的验证码是 ' + code + '，10 分钟内有效。\n\n如果不是你本人操作，请忽略本邮件。',
      html: '<p>你的验证码是 <b style="font-size:22px;letter-spacing:4px">' + code + '</b></p><p>10 分钟内有效。如果不是你本人操作，请忽略本邮件。</p>',
    })
    $app.newMailClient().send(message)
  } catch (err) {
    dao.deleteRecord(rec) // 发信失败不留记录，允许立即重试
    throw new ApiError(500, '验证码发送失败，请检查服务器邮件配置')
  }

  return c.json(200, { ok: true })
}, $apis.requireGuestOnly())

// 注册：校验验证码后摘掉该字段
onRecordBeforeCreateRequest((e) => {
  if (e.collection.name !== 'users') return
  // 仅拦截匿名注册；后台（管理员 token）建号不带验证码，直接放行
  const info = $apis.requestInfo(e.httpContext)
  const body = info.data || {}
  if (info.admin) return
  if (info.authRecord) return

  const dao = $app.dao()
  const rawCode = String(body.code || '')
  if (!/^\d{6}$/.test(rawCode)) {
    throw new BadRequestError('请输入邮箱验证码')
  }
  const email = String(body.email || '').trim().toLowerCase()
  const hash = $security.sha256(email + ':' + rawCode + ':' + $app.settings().meta.appName)

  const candidates = dao.findRecordsByFilter(
    'verifications',
    'email = {:email} && used = false',
    '-created',
    5,
    0,
    { email }
  )
  const now = Date.now()
  let matched = null
  for (let i = 0; i < candidates.length; i++) {
    const rec = candidates[i]
    if (rec.getString('code_hash') !== hash) continue
    if (Date.parse(String(rec.getString('expires')).replace(' ', 'T')) < now) continue
    matched = rec
    break
  }
  if (!matched) {
    throw new BadRequestError('验证码错误或已过期')
  }
  matched.set('used', true)
  dao.saveRecord(matched)

  // code 不是集合字段，先摘掉再交给后续校验
  delete body.code
  if (e.data && typeof e.data.delete === 'function') {
    e.data.delete('code')
  }
}, 'users')

// 每小时清理 1 天前的验证码记录
cronAdd('cleanup-verifications', '0 * * * *', () => {
  const dao = $app.dao()
  const cutoff = new Date(Date.now() - 86400000).toISOString()
  const old = dao.findRecordsByFilter('verifications', 'created < {:cutoff}', '', 500, 0, { cutoff })
  for (let i = 0; i < old.length; i++) {
    dao.deleteRecord(old[i])
  }
})

// ---------------------------------------------------------------------------
// 同步引擎：改密即清空该用户全部 conversations（含密文文件）。
//
// PocketBase 的 auth token 签名密钥 = 集合级 secret + 记录级 tokenKey 拼接。
// 本部署实测（PB 0.22.10）：改密后 tokenKey 虽变化，但旧 token 不会立即失效，
// 因此「其它设备靠 401 发现改密」不可靠；客户端改为靠「密文 crc 一致但解密失败」
// 确定性检测密钥过期（见 syncEngine pullOne）。
//
// 不用 $app.truncateCollection（那是全集合截断，不区分 user）。
// ---------------------------------------------------------------------------

onRecordAfterUpdateRequest((e) => {
  if (e.collection.name !== 'users') return
  const oldTk = e.record.originalCopy().getString('tokenKey')
  const newTk = e.record.getString('tokenKey')
  if (oldTk === newTk) return

  const records = $app.dao().findRecordsByFilter(
    'conversations',
    'user = {:uid}',
    '',
    0,
    0,
    { uid: e.record.id }
  )
  for (let i = 0; i < records.length; i++) {
    $app.dao().deleteRecord(records[i])
  }
}, 'users')

// ---------------------------------------------------------------------------
// 同步引擎：conversations create —— 首次上传，off 必为 0，diff=整段密文。
//
// 自定义字段（不在 schema）：diff_cipher(base64)、diff_crc、new_crc、title。
// v0.22.10 关键约束：
//   1. *Request 事件没有 e.json()/e.next()：拒绝用 throw，放行直接 return。
//   2. 在 before-request hook 里 set 一个 filesystem.File 不会被保存（报
//      "cannot create an empty file"）。文件必须用 $app.newFilesystem().upload()
//      写入存储，再把文件名 set 到记录并 saveRecord。
//   因此：before hook 只做校验；after hook 负责落文件。
// ---------------------------------------------------------------------------

onRecordBeforeCreateRequest((e) => {
  if (e.collection.name !== 'conversations') return

  // 内联工具：goja 每个回调独立编译，顶层函数不可见
  const crc32Bytes = (bytes) => {
    const table = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[i] = c >>> 0
    }
    let c = 0xffffffff
    for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  // 用 Uint8Array 而非普通数组：大会话密文有 8MB，goja 里逐字节 push 会退化成
  // 装箱数字数组，解码 + 拼接 + CRC + 落盘合计要 15 秒以上。
  const decodeBase64 = (b64) => {
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const lookup = (ch) => B64.indexOf(ch)
    const s = String(b64 || '').replace(/[^A-Za-z0-9+/]/g, '')
    const len = s.length
    const out = new Uint8Array(Math.floor((len * 3) / 4))
    let o = 0
    for (let i = 0; i < len; i += 4) {
      const rem = len - i
      const c0 = lookup(s[i])
      const c1 = rem > 1 ? lookup(s[i + 1]) : 0
      const c2 = rem > 2 ? lookup(s[i + 2]) : 0
      const c3 = rem > 3 ? lookup(s[i + 3]) : 0
      const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
      if (o < out.length) out[o++] = (n >> 16) & 255
      if (rem > 2 && o < out.length) out[o++] = (n >> 8) & 255
      if (rem > 3 && o < out.length) out[o++] = n & 255
    }
    return out
  }

  const data = $apis.requestInfo(e.httpContext).data || {}

  const off = Number(data.off || 0)
  if (off !== 0) {
    throw new BadRequestError('diff must start at offset 0 on create')
  }

  const diffBytes = decodeBase64(data.diff_cipher)
  if (crc32Bytes(diffBytes) !== (Number(data.diff_crc) >>> 0)) {
    throw new BadRequestError('diff corrupted')
  }
}, 'conversations')

// create 后落文件：把 diff 字节写入存储，回填 cipher 文件名与 crc/size/title
onRecordAfterCreateRequest((e) => {
  if (e.collection.name !== 'conversations') return

  const crc32Bytes = (bytes) => {
    const table = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[i] = c >>> 0
    }
    let c = 0xffffffff
    for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  // 用 Uint8Array 而非普通数组：大会话密文有 8MB，goja 里逐字节 push 会退化成
  // 装箱数字数组，解码 + 拼接 + CRC + 落盘合计要 15 秒以上。
  const decodeBase64 = (b64) => {
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const lookup = (ch) => B64.indexOf(ch)
    const s = String(b64 || '').replace(/[^A-Za-z0-9+/]/g, '')
    const len = s.length
    const out = new Uint8Array(Math.floor((len * 3) / 4))
    let o = 0
    for (let i = 0; i < len; i += 4) {
      const rem = len - i
      const c0 = lookup(s[i])
      const c1 = rem > 1 ? lookup(s[i + 1]) : 0
      const c2 = rem > 2 ? lookup(s[i + 2]) : 0
      const c3 = rem > 3 ? lookup(s[i + 3]) : 0
      const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
      if (o < out.length) out[o++] = (n >> 16) & 255
      if (rem > 2 && o < out.length) out[o++] = (n >> 8) & 255
      if (rem > 3 && o < out.length) out[o++] = n & 255
    }
    return out
  }

  const rec = e.record
  const data = $apis.requestInfo(e.httpContext).data || {}
  const diffBytes = decodeBase64(data.diff_cipher)

  const fsys = $app.newFilesystem()
  const filename = rec.id + '_cipher.bin'
  const key = rec.baseFilesPath() + '/' + filename
  fsys.upload(diffBytes, key)

  rec.set('cipher', filename)
  // diff_crc 已在 before hook 校验过等于 crc32(diffBytes)，这里直接复用，
  // 不再对整段密文重算一遍（大会话 8MB，重算要多花 3~4 秒）。
  rec.set('crc', Number(data.diff_crc) >>> 0)
  rec.set('size', diffBytes.length)
  if (data.title !== undefined) {
    rec.set('title', String(data.title))
  }
  $app.dao().saveRecord(rec)
}, 'conversations')

// ---------------------------------------------------------------------------
// 同步引擎：conversations update —— 增量拼接。
//
// 自定义字段：base_crc、off、diff_cipher(base64)、diff_crc、new_crc、title。
// before hook 校验基线/偏移/CRC（失败 throw 409/400，更新中止）；
// after hook 读旧密文 → concat(prefix, diff) → 写新文件 → 回填 crc/size/title。
// ---------------------------------------------------------------------------

onRecordBeforeUpdateRequest((e) => {
  if (e.collection.name !== 'conversations') return
  const rec = e.record

  // 内联工具：goja 每个回调独立编译，顶层函数不可见
  const crc32Bytes = (bytes) => {
    const table = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[i] = c >>> 0
    }
    let c = 0xffffffff
    for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  // 用 Uint8Array 而非普通数组：大会话密文有 8MB，goja 里逐字节 push 会退化成
  // 装箱数字数组，解码 + 拼接 + CRC + 落盘合计要 15 秒以上。
  const decodeBase64 = (b64) => {
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const lookup = (ch) => B64.indexOf(ch)
    const s = String(b64 || '').replace(/[^A-Za-z0-9+/]/g, '')
    const len = s.length
    const out = new Uint8Array(Math.floor((len * 3) / 4))
    let o = 0
    for (let i = 0; i < len; i += 4) {
      const rem = len - i
      const c0 = lookup(s[i])
      const c1 = rem > 1 ? lookup(s[i + 1]) : 0
      const c2 = rem > 2 ? lookup(s[i + 2]) : 0
      const c3 = rem > 3 ? lookup(s[i + 3]) : 0
      const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
      if (o < out.length) out[o++] = (n >> 16) & 255
      if (rem > 2 && o < out.length) out[o++] = (n >> 8) & 255
      if (rem > 3 && o < out.length) out[o++] = n & 255
    }
    return out
  }

  const data = $apis.requestInfo(e.httpContext).data || {}

  if ((rec.getInt('crc') >>> 0) !== (Number(data.base_crc) >>> 0)) {
    throw new ApiError(409, 'crc mismatch')
  }

  const diffBytes = decodeBase64(data.diff_cipher)
  if (crc32Bytes(diffBytes) !== (Number(data.diff_crc) >>> 0)) {
    throw new BadRequestError('diff corrupted')
  }

  const off = Number(data.off || 0)
  const oldFile = rec.getString('cipher')
  let oldLen = 0
  if (oldFile) {
    const fsys = $app.newFilesystem()
    const reader = fsys.getFile(rec.baseFilesPath() + '/' + oldFile)
    oldLen = reader.size()
    reader.close()
  }

  if (off > oldLen) {
    throw new ApiError(409, 'offset beyond base')
  }
}, 'conversations')

// update 后落文件：读旧密文 → concat(prefix, diff) → 写新文件 → 回填
onRecordAfterUpdateRequest((e) => {
  if (e.collection.name !== 'conversations') return

  const crc32Bytes = (bytes) => {
    const table = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[i] = c >>> 0
    }
    let c = 0xffffffff
    for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  // 用 Uint8Array 而非普通数组：大会话密文有 8MB，goja 里逐字节 push 会退化成
  // 装箱数字数组，解码 + 拼接 + CRC + 落盘合计要 15 秒以上。
  const decodeBase64 = (b64) => {
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const lookup = (ch) => B64.indexOf(ch)
    const s = String(b64 || '').replace(/[^A-Za-z0-9+/]/g, '')
    const len = s.length
    const out = new Uint8Array(Math.floor((len * 3) / 4))
    let o = 0
    for (let i = 0; i < len; i += 4) {
      const rem = len - i
      const c0 = lookup(s[i])
      const c1 = rem > 1 ? lookup(s[i + 1]) : 0
      const c2 = rem > 2 ? lookup(s[i + 2]) : 0
      const c3 = rem > 3 ? lookup(s[i + 3]) : 0
      const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
      if (o < out.length) out[o++] = (n >> 16) & 255
      if (rem > 2 && o < out.length) out[o++] = (n >> 8) & 255
      if (rem > 3 && o < out.length) out[o++] = n & 255
    }
    return out
  }

  const rec = e.record
  const data = $apis.requestInfo(e.httpContext).data || {}
  const off = Number(data.off || 0)
  const diffBytes = decodeBase64(data.diff_cipher)

  // 读旧密文（before hook 校验时未被改动，此处仍是旧文件）。
  // 必须读进 Uint8Array：blob.Reader.read(Array) 不会写入，readerToString 会按 UTF-8
  // 解码而损坏高位字节（密文是任意二进制），只有 read(Uint8Array) 是二进制安全的。
  const fsys = $app.newFilesystem()
  const oldFile = rec.getString('cipher')
  let oldBytes = new Uint8Array(0)
  if (oldFile) {
    const reader = fsys.getFile(rec.baseFilesPath() + '/' + oldFile)
    const size = reader.size()
    const buf = new Uint8Array(size)
    const n = reader.read(buf)
    reader.close()
    oldBytes = n >= size ? buf : buf.subarray(0, n)
  }

  // 同样用 Uint8Array 拼接：prefix 通常是整份旧密文（8MB 级）。
  const prefixLen = Math.min(off, oldBytes.length)
  const newBytes = new Uint8Array(prefixLen + diffBytes.length)
  newBytes.set(oldBytes.subarray(0, prefixLen), 0)
  newBytes.set(diffBytes, prefixLen)

  // 服务端全量 CRC 只在小文件上做：
  //   - 大文件（>1MB）在 goja 里遍历 800 万字节要 3~4 秒，每条消息都等不起；
  //   - 完整性其实已被 before hook 的两道校验覆盖：
  //     base_crc 证明「服务端旧密文 == 客户端基线」，diff_crc 证明「增量片段未损坏」，
  //     拼接结果必然等于客户端算出的新密文，new_crc 由客户端给出；
  //   - 客户端下载后会再校验一次 crc32(下载内容) == 记录 crc，不一致就整段重下。
  if (newBytes.length <= 1024 * 1024) {
    if (crc32Bytes(newBytes) !== (Number(data.new_crc) >>> 0)) {
      throw new BadRequestError('apply mismatch')
    }
  }

  const filename = rec.id + '_cipher.bin'
  const key = rec.baseFilesPath() + '/' + filename
  fsys.upload(newBytes, key)

  rec.set('cipher', filename)
  rec.set('crc', Number(data.new_crc) >>> 0)
  rec.set('size', newBytes.length)
  // 本次拼接用到的偏移：对端据此把「本地基线[0,off) + 服务端[off,end)」拼回完整密文，
  // 从而只下载尾部而不是整段。
  rec.set('prevoff', prefixLen)
  if (data.title !== undefined) {
    rec.set('title', String(data.title))
  }
  $app.dao().saveRecord(rec)
}, 'conversations')


// ---------------------------------------------------------------------------
// 第三方网关转发
//
//   POST /api/llm/forward
//   { protocol: 'anthropic' | 'openai', url, apiKey, body }
//
// 为什么需要它：多数第三方网关（智谱等）的 OPTIONS 预检被 WAF 拦截、不返回 CORS 头，
// 浏览器无法直连。本站同源转发可绕开跨域限制。
//
// 注意：使用该通道时 API Key 会经过本服务器内存。
// 我们不落库、不写日志、不缓存；请求结束即丢弃。
// ---------------------------------------------------------------------------

routerAdd('POST', '/api/llm/forward', (c) => {
  const info = $apis.requestInfo(c)
  if (!info.authRecord) {
    throw new UnauthorizedError('请先登录')
  }

  const data = info.data || {}
  const protocol = String(data.protocol || 'openai')
  const target = String(data.url || '')
  const apiKey = String(data.apiKey || '')
  const payload = data.body

  if (!target || !payload) {
    throw new BadRequestError('缺少 url 或 body')
  }
  // 生产目标强制 https；本机回环（http://127.0.0.1|localhost）放行——
  // 本地自建 LLM（ollama 等）常用 http 回环地址，便于自托管用户接入
  const isLoopbackHttp =
    target.indexOf('http://127.0.0.1') === 0 ||
    target.indexOf('http://localhost') === 0 ||
    target.indexOf('http://[::1]') === 0
  if (target.indexOf('https://') !== 0 && !isLoopbackHttp) {
    throw new BadRequestError('只允许 https 目标（本机回环除外）')
  }
  if (!/\/(messages|chat\/completions)\/?$/.test(target)) {
    throw new BadRequestError('目标必须是 messages 或 chat/completions 端点')
  }

  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'text/event-stream',
  }
  if (apiKey) {
    if (protocol === 'anthropic') {
      headers['x-api-key'] = apiKey
      headers['anthropic-version'] = '2023-06-01'
    } else {
      headers['Authorization'] = 'Bearer ' + apiKey
    }
  }

  // PB 的 $http 不支持流式回写，这里整体缓冲后返回；
  // 前端因此按「一次性返回」处理（无打字机效果），换取可用的第三方通道。
  const result = $http.send({
    url: target,
    method: 'POST',
    headers: headers,
    body: JSON.stringify(payload),
    timeout: 180,
  })

  const contentType =
    (result.headers['content-type'] && result.headers['content-type'][0]) || 'application/json'
  c.response().header().set('Content-Type', contentType)
  c.response().header().set('Cache-Control', 'no-store')
  c.response().write(result.raw)
  return c.noContent(result.statusCode || 200)
})
