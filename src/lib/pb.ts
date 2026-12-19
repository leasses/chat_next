/**
 * PocketBase 客户端：单例、集合类型与同步所需的最小 CRUD 封装。
 * 鉴权 token 由 SDK 存 localStorage；密码与加密密钥不落盘。
 */
import PocketBase from 'pocketbase'

// 开发时后端跑在 8091（8090 留给前端 dev server）；生产环境在登录页「服务器地址」里改成实际域名
// 默认与前端同源：生产由 PocketBase 同时托管前端与 API；
// 开发时由 rspack devServer 把 /api 代理到本地 PocketBase（见 rspack.config.ts）
const DEFAULT_URL = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8090'
const URL_KEY = 'chat-demo:pb-url'

function initialUrl(): string {
  try {
    return localStorage.getItem(URL_KEY) || DEFAULT_URL
  } catch {
    return DEFAULT_URL
  }
}

export const pb = new PocketBase(initialUrl())

/** 切换后端地址（登录页可改）；会丢失当前会话状态，由调用方处理。 */
export function setPbUrl(url: string): void {
  const trimmed = url.replace(/\/+$/, '')
  try {
    localStorage.setItem(URL_KEY, trimmed)
  } catch {
    // 存储不可用时仅本次会话生效
  }
  window.location.reload()
}

export function getPbUrl(): string {
  return pb.baseUrl
}

/** users 集合上存放 KDF salt 的字段名 */
export const SALT_FIELD = 'crypto_salt'

export type AuthUser = {
  id: string
  email: string
  crypto_salt?: string
}

/** conversations 记录（服务端视角）。cipher 是 file 字段的文件名。 */
export type ConvRecord = {
  id: string
  user: string
  cid: string
  cipher: string
  crc: number
  size: number
  title: string
  updated: string
  /** 服务端上次更新密文时的拼接偏移；对端据此只下载尾部 */
  prevoff: number
}

export type SecretRecord = {
  id: string
  user: string
  cipher: string
}

export function currentUser(): AuthUser | null {
  return pb.authStore.isValid ? (pb.authStore.record as unknown as AuthUser) : null
}

/** PocketBase 返回的错误是否表示「未认证 / token 已失效」 */
export function isUnauthorized(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 401
}

// ---------- users / salt ----------

/** 请求邮箱验证码（服务端限流：60 秒一次、同邮箱每日 10 次、同 IP 每小时 20 次） */
export async function requestEmailCode(email: string): Promise<void> {
  await pb.send('/api/verify/request', {
    method: 'POST',
    body: { email },
  })
}

export async function signUp(email: string, password: string, code: string): Promise<AuthUser> {
  await pb.collection('users').create({
    email,
    password,
    passwordConfirm: password,
    code,
  })
  const auth = await pb.collection('users').authWithPassword(email, password)
  return auth.record as unknown as AuthUser
}

export async function signIn(email: string, password: string): Promise<AuthUser> {
  const auth = await pb.collection('users').authWithPassword(email, password)
  return auth.record as unknown as AuthUser
}

export async function ensureSalt(user: AuthUser): Promise<string> {
  if (user.crypto_salt && /^[0-9a-f]{64}$/.test(user.crypto_salt)) {
    return user.crypto_salt
  }
  const { generateSalt } = await import('./crypto.js')
  const salt = generateSalt()
  await pb.collection('users').update(user.id, { [SALT_FIELD]: salt })
  pb.authStore.save(pb.authStore.token, { ...pb.authStore.record, [SALT_FIELD]: salt } as never)
  return salt
}

/** 覆写 salt（清空重建时使用） */
export async function overwriteSalt(userId: string, salt: string): Promise<void> {
  await pb.collection('users').update(userId, { [SALT_FIELD]: salt })
  pb.authStore.save(pb.authStore.token, { ...pb.authStore.record, [SALT_FIELD]: salt } as never)
}

/**
 * 修改密码。PocketBase 在密码变更时轮换记录级 tokenKey，所有旧 token 立即验签失败；
 * 服务端 users update hook 检测到 tokenKey 变化会删除该用户全部 conversations。
 */
export async function changePassword(
  oldPassword: string,
  newPassword: string
): Promise<void> {
  const user = currentUser()
  if (!user) {
    throw new Error('not authenticated')
  }
  await pb.collection('users').update(user.id, {
    oldPassword,
    password: newPassword,
    passwordConfirm: newPassword,
  })
}

// ---------- conversations：摘要 / 拉取 ----------

export type ConvSummary = Pick<
  ConvRecord,
  'id' | 'cid' | 'title' | 'updated' | 'crc' | 'size' | 'prevoff'
>

/** 启动时只拉摘要（不含密文文件内容） */
export async function listConversationSummaries(): Promise<ConvSummary[]> {
  const items = (await pb.collection('conversations').getFullList({
    fields: 'id,cid,title,updated,crc,size,prevoff',
    sort: '-updated',
  })) as unknown as ConvSummary[]
  return items
}

/** 某 cid 的元信息（含 record id / crc / size）；不存在返回 null */
export async function findConversationByCid(cid: string): Promise<ConvSummary | null> {
  const list = (await pb.collection('conversations').getList(1, 1, {
    filter: pb.filter('cid = {:cid}', { cid }),
    fields: 'id,cid,title,updated,crc,size,prevoff',
  })) as unknown as { items: ConvSummary[] }
  return list.items[0] ?? null
}

/** 密文下载地址（file 字段） */
export function conversationFileUrl(recordId: string, filename: string): string {
  return `${pb.baseUrl}/api/files/conversations/${recordId}/${encodeURIComponent(filename)}`
}

/**
 * 下载整份密文（无本地基线时用）。
 */
export async function downloadCipher(record: ConvSummary): Promise<Uint8Array> {
  const full = await cipherFileInfo(record)
  if (!full.filename) {
    return new Uint8Array(0)
  }
  // 同 downloadCipherTail：文件名不变 + 服务端 30 天 max-age，必须让 URL 随内容变化，
  // 否则浏览器会直接用缓存里的旧密文。
  const url = `${conversationFileUrl(record.id, full.filename)}?v=${record.crc >>> 0}`
  return fetchCipher(url)
}

/** 密文文件信息（文件名 + 服务端字节数） */
async function cipherFileInfo(record: ConvSummary): Promise<{ filename: string; size: number }> {
  const full = (await pb.collection('conversations').getOne(record.id, {
    fields: 'id,cipher,size',
  })) as unknown as { cipher: string; size: number }
  return { filename: full.cipher, size: full.size ?? 0 }
}

/**
 * 增量下载：只取服务端密文 [from, end) 这一段。
 *
 * 服务端每次更新都是「旧密文[0,off) + 增量」，
 * 因此当本地基线与服务端是同一条记录时，服务端文件必然以本地基线为前缀，
 * 追加尾部字节即可还原完整密文。调用方必须用记录里的 crc 校验拼接结果，
 * 不一致就整段重下（多设备并发推送时前缀可能已被改写）。
 */
export async function downloadCipherTail(
  record: ConvSummary,
  from: number
): Promise<Uint8Array | null> {
  const full = await cipherFileInfo(record)
  if (!full.filename) {
    return new Uint8Array(0)
  }
  // 文件名固定不变，服务端又带 30 天 max-age，浏览器缓存会直接复用旧响应；
  // 带上 crc 作查询参数，URL 随内容变化，缓存自然失效。
  const url = `${conversationFileUrl(record.id, full.filename)}?v=${record.crc >>> 0}`
  const headers: Record<string, string> = {}
  if (pb.authStore.token) {
    headers.Authorization = `Bearer ${pb.authStore.token}`
  }
  headers.Range = `bytes=${from}-`
  const response = await fetch(url, { headers })
  if (response.status === 401) {
    const err = new Error('unauthorized') as Error & { status?: number }
    err.status = 401
    throw err
  }
  // 服务端忽略了 Range（200 全量）时不能按尾部处理，交给调用方整段重下。
  if (response.status !== 206) {
    return null
  }
  const buffer = await response.arrayBuffer()
  return new Uint8Array(buffer)
}

async function fetchCipher(url: string, range?: string): Promise<Uint8Array> {
  const headers: Record<string, string> = {}
  if (pb.authStore.token) {
    headers.Authorization = `Bearer ${pb.authStore.token}`
  }
  if (range) {
    headers.Range = range
  }
  const response = await fetch(url, { headers })
  if (response.status === 401) {
    const err = new Error('unauthorized') as Error & { status?: number }
    err.status = 401
    throw err
  }
  // Range 越界：服务端可能回 416，说明没有新字节
  if (response.status === 416) {
    return new Uint8Array(0)
  }
  if (!response.ok) {
    throw new Error(`cipher download failed: HTTP ${response.status}`)
  }
  const buffer = await response.arrayBuffer()
  return new Uint8Array(buffer)
}

// ---------- conversations：推送 ----------

type PushPayload = {
  cid: string
  baseCrc: number
  off: number
  diffCipher: string
  diffCrc: number
  newCrc: number
  title: string
}

/** 首次上传：POST，off 必须为 0，diff 即整段密文 */
export async function createConversation(
  userId: string,
  payload: PushPayload
): Promise<{ id: string }> {
  const record = (await pb.collection('conversations').create({
    user: userId,
    cid: payload.cid,
    off: payload.off,
    diff_cipher: payload.diffCipher,
    diff_crc: payload.diffCrc,
    new_crc: payload.newCrc,
    title: payload.title,
  })) as unknown as { id: string }
  return { id: record.id }
}

/** 增量更新：PATCH，服务端按 off 拼接 */
export async function updateConversation(
  recordId: string,
  payload: PushPayload
): Promise<void> {
  await pb.collection('conversations').update(recordId, {
    cid: payload.cid,
    base_crc: payload.baseCrc,
    off: payload.off,
    diff_cipher: payload.diffCipher,
    diff_crc: payload.diffCrc,
    new_crc: payload.newCrc,
    title: payload.title,
  })
}

export async function deleteConversation(recordId: string): Promise<void> {
  await pb.collection('conversations').delete(recordId)
}

/**
 * 当前 token 是否仍然有效（能读到自己的 auth 记录）。
 * PB 0.22.10 改密后旧 token：读 conversations 降级为匿名 200 空列表，写被拒，
 * 读 auth 记录直接 404 —— 这是区分「异地改密」与「全新账号/仅导入未推送」的
 * 确定性信号（后者 token 完好、服务端确实没有数据）。
 */
export async function isTokenLive(): Promise<boolean> {
  try {
    const user = currentUser()
    if (!user?.id) {
      return false
    }
    await pb.collection('users').getOne(user.id)
    return true
  } catch {
    return false
  }
}

// ---------- secrets (API Key 密文) ----------

export async function getSecretRecord(userId: string): Promise<SecretRecord | null> {
  const items = (await pb.collection('secrets').getList(1, 1, {
    filter: pb.filter('user = {:user}', { user: userId }),
  })) as unknown as { items: SecretRecord[] }
  return items.items[0] ?? null
}

export async function upsertSecret(userId: string, cipher: string): Promise<void> {
  const existing = await getSecretRecord(userId)
  if (existing) {
    await pb.collection('secrets').update(existing.id, { cipher })
  } else {
    await pb.collection('secrets').create({ user: userId, cipher })
  }
}

export async function deleteSecretRecord(userId: string): Promise<void> {
  const existing = await getSecretRecord(userId)
  if (existing) {
    await pb.collection('secrets').delete(existing.id)
  }
}

// ---------- 清空重建 ----------

/**
 * 清空该用户在服务端的全部同步数据（conversations + secrets）。
 * 导入/删除全部/重置密码后必须调用：否则本地已不存在的数据仍留在服务端，
 * 下一次同步会被当成「远端更新」拉回来，状态彻底错乱。
 *
 * keepSecret=true 时保留 secrets（仅换掉聊天数据，Key 不动）。
 */
export async function wipeServerData(
  userId: string,
  options: { keepSecret?: boolean } = {}
): Promise<void> {
  const convs = (await pb.collection('conversations').getFullList({
    filter: pb.filter('user = {:user}', { user: userId }),
    fields: 'id',
  })) as unknown as { id: string }[]
  for (const rec of convs) {
    await pb.collection('conversations').delete(rec.id)
  }
  if (!options.keepSecret) {
    await deleteSecretRecord(userId)
  }
}
