/**
 * 同步引擎：服务端权威的密文增量同步。
 *
 * 模型：
 *   服务端存完整密文（file 字段）+ crc + size；客户端发 diff（off + 密文片段），
 *   服务端 hook 按 off 拼接 prefix=旧密文[0,off) 后 concat(diff)，校验 new_crc 落库。
 *   本地持有同一份密文基线（db.base），因此 pushOne 只需算 diff、pullOne 只需拉尾部。
 *
 * 不变量（见企划书）：
 *   - 服务器权威，冲突不合并；409 后 pullOne 以服务端为准。
 *   - 本地永远明文，加密只在 Worker 里做。
 *   - 有对话才同步，导入的会话只躺在 IndexedDB。
 *   - CRC 一律指密文 CRC32（number）。
 *   - off 每次实算，无快路径。
 *   - 懒加载：启动只拉摘要。
 *   - 轮询仅在 SSE 断开时运行，5s 一次，pullOne 串行 await。
 *   - 认证完全交给 PocketBase 内置 token；tokenKey 轮换 = 旧 token 全链路立即失效。
 *   - 改密后服务端清空该用户全部 conversations；客户端清空 base，sessions 保留。
 *   - 加密确定性流式；Range 拉取后必须先拼接前缀再解密。
 *   - cid 不建唯一索引，record 标识用 PB 内置 id，cid 只做 filter。
 */
import {
  computeDiff,
  decryptCipher,
  initWorker,
  resetWorker,
} from './syncWorker.js'
import { serializeForSync, toBase64 } from './streamcipher.js'
import * as db from '../services/chat/db.js'
import {
  createConversation,
  deleteConversation,
  downloadCipher,
  findConversationByCid,
  isUnauthorized,
  listConversationSummaries,
  pb,
  updateConversation,
  wipeServerData,
  type ConvSummary,
} from './pb.js'
import { setSyncHooks, clearSyncHooks } from '../services/chat/syncHooks.js'
import type { Session } from '../services/chat/types.js'

/** 推送节流：用户连续输入时合并成一次上传 */
const PUSH_DELAY = 1200
/** 仅 SSE 断开时轮询；5s 一次 */
const POLL_INTERVAL = 5_000

let userId: string | null = null
let unlocked = false
/** 主密钥（会话加解密在 Worker 里做；secretSync 复用同一把做 AES-GCM） */
let masterKey: CryptoKey | null = null
let pushTimer: ReturnType<typeof setTimeout> | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
let unsubscribers: (() => void)[] = []
let flushing = false
let realtimeConnected = false
/** 启动/刷新拉摘要、轮询比对期间为 true → UI「会话同步中...」 */
let summarySyncing = false
/** 每个会话 push/pull 期间为 true → UI「当前会话同步中」 */
const sessionSyncing = new Set<string>()
/** 待推送：cid -> 计划推送时间 */
let outbox = new Map<string, number>()
/** 本次解锁期间被激活（用户发过消息）的会话 */
const activated = new Set<string>()
/** 会话推送连续失败次数，用于退避 */
const pushFailures = new Map<string, number>()
/** 同一 cid 的 pull 串行化，避免并发破坏 base */
const pullChains = new Map<string, Promise<void>>()
/** 正在 push 的会话：此期间忽略 realtime 触发的 pull（以本地为准） */
const pushing = new Set<string>()

const listeners = new Set<() => void>()

export function onRemoteChange(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

const notify = () => {
  for (const cb of listeners) {
    try {
      cb()
    } catch {
      // 回调异常不影响同步
    }
  }
}

const syncStateListeners = new Set<() => void>()
/** 订阅同步状态变化（UI 角标用） */
export function onSyncStateChange(cb: () => void): () => void {
  syncStateListeners.add(cb)
  return () => {
    syncStateListeners.delete(cb)
  }
}
const notifyState = () => {
  for (const cb of syncStateListeners) {
    try {
      cb()
    } catch {
      // ignore
    }
  }
}

const setSummarySyncing = (value: boolean) => {
  if (summarySyncing !== value) {
    summarySyncing = value
    notifyState()
  }
}

const setSessionSyncing = (cid: string, value: boolean) => {
  const had = sessionSyncing.has(cid)
  if (value && !had) {
    sessionSyncing.add(cid)
    notifyState()
  } else if (!value && had) {
    sessionSyncing.delete(cid)
    notifyState()
  }
}

/** UI 读取的同步状态快照 */
export const syncState = {
  get summarySyncing(): boolean {
    return summarySyncing
  },
  get realtime(): boolean {
    return realtimeConnected
  },
  get pending(): number {
    return outbox.size
  },
  isSessionSyncing(cid: string): boolean {
    return sessionSyncing.has(cid)
  },
}

// ---------- 推送 ----------

/** 本地落盘后调用。只有激活的会话才会走到这里（store 在「首次发送」后激活）。 */
export function enqueueSession(cid: string): void {
  if (!userId || !unlocked) {
    return
  }
  outbox.set(cid, Date.now())
  schedulePush()
}

/** 立即推送（一轮对话结束时调用，跳过防抖延迟） */
export function flushNow(): void {
  if (pushTimer) {
    clearTimeout(pushTimer)
    pushTimer = null
  }
  void flushOutbox()
}

function schedulePush(): void {
  if (pushTimer) {
    clearTimeout(pushTimer)
  }
  pushTimer = setTimeout(() => {
    pushTimer = null
    void flushOutbox()
  }, PUSH_DELAY)
}

const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible'

/** 推送队列：逐会话算 diff → 上传 */
export async function flushOutbox(): Promise<void> {
  if (flushing || !userId || !unlocked || !visible()) {
    return
  }
  flushing = true
  let retry = false
  try {
    for (const cid of [...outbox.keys()]) {
      outbox.delete(cid)
      try {
        await pushOne(cid)
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('[sync] push failed', cid, error)
        const attempts = (pushFailures.get(cid) ?? 0) + 1
        pushFailures.set(cid, attempts)
        if (attempts <= 2) {
          outbox.set(cid, Date.now())
          retry = true
        } else {
          pushFailures.delete(cid)
        }
      }
    }
    if (retry || outbox.size > 0) {
      schedulePush()
    }
  } finally {
    flushing = false
  }
}

/**
 * 推送一个会话（企划书第五节）：
 *   1. sessionSyncing[cid]=true
 *   2. base = db.base.get(cid)；baseCrc = base?.crc ?? 0；recordId = base?.recordId
 *   3. Worker 实算 {off, diffCipher, newCrc, diffCrc}
 *   4. recordId 存在 → PATCH；否则 → POST
 *   5. 200 → 更新 base；401 → logout；409 → pullOne；400 → 重试一次
 */
async function pushOne(cid: string, isRetry = false): Promise<void> {
  const current = userId
  if (!current) {
    return
  }
  const session = await db.loadSession(cid)
  if (!session) {
    return
  }
  // 只同步用户实际聊过的会话：导入的历史包永远留在本地
  if (!session.messages.some((message) => message.role === 'user')) {
    return
  }

  const base = await db.loadBase(cid)
  // 没有基线且从未被激活 → 不参与同步
  if (!base && !activated.has(cid)) {
    return
  }

  setSessionSyncing(cid, true)
  pushing.add(cid)
  try {
    const plain = serializeForSync(session as unknown as Record<string, unknown>)
    const baseCrc = base?.crc ?? 0
    const recordId = base?.recordId ?? null
    const diff = await computeDiff(cid, plain, base?.cipher)

    const payload = {
      cid,
      baseCrc,
      off: diff.off,
      diffCipher: toBase64(diff.diffCipher),
      diffCrc: diff.diffCrc,
      newCrc: diff.newCrc,
      title: session.title || '',
    }

    let record: { id: string } | null = null
    try {
      if (recordId) {
        await updateConversation(recordId, payload)
        record = { id: recordId }
      } else {
        record = await createConversation(current, payload)
      }
    } catch (error) {
      if (isUnauthorized(error)) {
        logout()
        return
      }
      const status = (error as { status?: number }).status
      if (status === 409) {
        // 冲突：以服务端为准
        await pullOne(cid, true)
        return
      }
      if (status === 400 && !isRetry) {
        // 400 重试一次（可能是 diff 计算竞态）
        await pushOne(cid, true)
        return
      }
      throw error
    }

    await db.saveBase({
      cid,
      recordId: record.id,
      cipher: diff.newCipher,
      crc: diff.newCrc,
      updated: Date.now(),
    })
    pushFailures.delete(cid)
  } finally {
    pushing.delete(cid)
    setSessionSyncing(cid, false)
  }
}

// ---------- 拉取 ----------

/**
 * 拉取一个会话（企划书第六节）。同一 cid 串行化。
 */
export function pullOne(cid: string, force = false): Promise<void> {
  const previous = pullChains.get(cid) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(() => pullOneNow(cid, force))
  pullChains.set(cid, next)
  next.finally(() => {
    if (pullChains.get(cid) === next) {
      pullChains.delete(cid)
    }
  })
  return next
}

async function pullOneNow(cid: string, force = false): Promise<void> {
  // 本地正在 push 该会话：以本地为准，等 push 落库后再按需拉取，避免 base 被半途覆盖。
  // 例外：409 冲突时 pushOne 主动调用（force），必须以服务端为准。
  if (!force && pushing.has(cid)) {
    return
  }
  setSessionSyncing(cid, true)
  try {
    // meta = 摘要（含 record id / crc / size）
    const meta = await findConversationByCid(cid)
    if (!meta) {
      return
    }
    const base = await db.loadBase(cid)
    if (base && base.crc === meta.crc && base.recordId === meta.id) {
      return
    }
    // 下载密文：base 存在且 base.cipher 比服务端短 → Range 尾部；否则全量
    const downloaded = await downloadCipher(meta, base?.cipher.length ?? 0)
    const newCipher =
      base && base.cipher.length > 0
        ? concatBytes(base.cipher, downloaded)
        : downloaded

    let session: Session
    try {
      const { plain } = await decryptCipher(cid, newCipher)
      session = JSON.parse(plain) as Session
    } catch (error) {
      // 解密失败通常是因为半途的 Range 拼接（base 与远端 size 不一致）造成，
      // 属于可恢复：丢弃本次结果，下次 pull 会全量重来。
      // 真正的密钥错误会在 unlock 探针阶段就被拦下，这里不退出登录。
      // eslint-disable-next-line no-console
      console.warn('[sync] decrypt failed, skip this pull', cid, error)
      return
    }

    await db.savePulledWithBase(session, {
      cid,
      recordId: meta.id,
      cipher: newCipher,
      crc: meta.crc,
      updated: Date.now(),
    })
    // 拉取后本地已有明文，若还没激活则补激活，后续编辑才能推送
    activated.add(cid)
    notify()
  } catch (error) {
    if (isUnauthorized(error)) {
      logout()
      return
    }
    // eslint-disable-next-line no-console
    console.error('[sync] pull failed', cid, error)
  } finally {
    setSessionSyncing(cid, false)
  }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

// ---------- 摘要合并 ----------

/** 把远端摘要并入本地：远端有而本地没有的会话写一条摘要占位，标题同步到已有会话 */
const mergeSummaryIntoLocal = async (remote: ConvSummary[]): Promise<void> => {
  const localSummaries = await db.loadSessionSummaries()
  const localById = new Map(localSummaries.map((s) => [s.id, s]))
  for (const item of remote) {
    const local = localById.get(item.cid)
    if (!local) {
      // 其它设备新建的会话：写摘要占位，明文懒加载（点开时 pullOne）
      await db.putRemoteSummary({
        id: item.cid,
        title: item.title || '',
        createdAt: Date.parse(item.updated) || Date.now(),
        updatedAt: Date.parse(item.updated) || Date.now(),
      })
      continue
    }
    if (item.title && item.title !== local.title) {
      await db.putRemoteSummary({ ...local, title: item.title })
    }
  }
  notify()
}

// ---------- Realtime ----------

/** SSE 订阅 conversations：变更时刷新摘要，当前会话则拉正文 */
async function subscribeRealtime(): Promise<void> {
  if (!userId) {
    return
  }
  try {
    const unsubscribe = await pb.collection('conversations').subscribe('*', (event) => {
      const record = event.record as unknown as ConvSummary & { user?: string }
      if (!record || !record.cid) {
        return
      }
      if (event.action === 'delete') {
        maybePull(record.cid)
        return
      }
      maybePull(record.cid, record)
    })
    unsubscribers.push(unsubscribe)
    realtimeConnected = true
    notifyState()
    // 连接成功：停掉轮询
    stopPolling()
  } catch (error) {
    realtimeConnected = false
    notifyState()
    // eslint-disable-next-line no-console
    console.warn('[sync] realtime unavailable, fallback to polling', error)
  }
}

/** 收到远端变更：当前会话且 crc 不同 → pullOne */
let currentCid: string | null = null
export function setCurrentCid(cid: string | null): void {
  currentCid = cid
}

function maybePull(cid: string, meta?: ConvSummary): void {
  if (!userId) {
    return
  }
  void (async () => {
    const base = await db.loadBase(cid)
    if (meta && base && base.crc === meta.crc) {
      return
    }
    // 只对「当前打开的会话」或「已有基线」的会话主动拉正文；其它等用户打开
    if (cid === currentCid || base) {
      await pullOne(cid)
    } else {
      notify()
    }
  })().catch(() => {})
}

// ---------- 轮询（仅 SSE 断开时） ----------

function startPolling(): void {
  if (pollTimer) {
    return
  }
  pollTimer = setInterval(async () => {
    if (!userId || !unlocked) {
      return
    }
    try {
      const list = await pb.collection('conversations').getList(1, 50, {
        fields: 'id,cid,crc',
        sort: '-updated',
      })
      for (const item of list.items as unknown as ConvSummary[]) {
        const base = await db.loadBase(item.cid)
        if (!base || base.crc !== item.crc) {
          // 串行 await，避免并发
          await pullOne(item.cid)
        }
      }
    } catch (error) {
      if (isUnauthorized(error)) {
        logout()
      }
    }
  }, POLL_INTERVAL)
}

function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

// ---------- 生命周期 ----------

/**
 * 启动同步（企划书第八节 init）：
 *   1. 已解锁才继续
 *   2. 拉摘要并入本地
 *   3. 连 SSE；未连上 → 轮询
 */
export async function start(uid: string, key: CryptoKey): Promise<{ ok: boolean; reason?: 'network' }> {
  stop()
  userId = uid
  masterKey = key
  try {
    await initWorker(key)
    unlocked = true
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[sync] worker init failed', error)
    return { ok: false, reason: 'network' }
  }

  try {
    setSummarySyncing(true)
    const remote = await listConversationSummaries()
    await mergeSummaryIntoLocal(remote)
  } catch (error) {
    setSummarySyncing(false)
    if (isUnauthorized(error)) {
      logout()
    }
    // eslint-disable-next-line no-console
    console.error('[sync] initial summary failed', error)
    return { ok: false, reason: 'network' }
  } finally {
    setSummarySyncing(false)
  }

  await subscribeRealtime()
  if (!realtimeConnected) {
    startPolling()
  }

  setSyncHooks({
    onSaved: (cid) => enqueueSession(cid),
    onDeleted: (cid) => deleteRemoteSession(cid),
    onPulled: async () => {},
  })
  return { ok: true }
}

/** 停止同步并清空内存密钥 */
export function stop(): void {
  if (pushTimer) {
    clearTimeout(pushTimer)
    pushTimer = null
  }
  stopPolling()
  for (const unsubscribe of unsubscribers) {
    try {
      unsubscribe()
    } catch {
      // 忽略重复退订
    }
  }
  unsubscribers = []
  if (pb.authStore.isValid) {
    void pb.collection('conversations').unsubscribe('*').catch(() => {})
  }
  void resetWorker()
  clearSyncHooks()
  activated.clear()
  pushFailures.clear()
  outbox = new Map()
  pullChains.clear()
  pushing.clear()
  sessionSyncing.clear()
  userId = null
  unlocked = false
  masterKey = null
  currentCid = null
  flushing = false
  realtimeConnected = false
  setSummarySyncing(false)
  notifyState()
}

/** 本地删除会话：删除服务端记录 */
export function deleteRemoteSession(cid: string): void {
  void (async () => {
    const base = await db.loadBase(cid)
    if (base?.recordId) {
      try {
        await deleteConversation(base.recordId)
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('[sync] delete remote failed', error)
      }
    }
    outbox.delete(cid)
  })()
}

/** 激活会话：用户在其中发过消息后调用，此后参与云端同步 */
export function activateSession(cid: string): void {
  if (!userId || !unlocked) {
    return
  }
  activated.add(cid)
  enqueueSession(cid)
  flushNow()
}

/**
 * 清空云端聊天数据（保留 API Key），用于导入覆盖、删除全部对话。
 * 本地基线一并清掉，下次推送会重新上传全量。
 */
export async function wipeRemoteData(): Promise<void> {
  const current = userId
  if (!current) {
    return
  }
  const pending = outbox
  outbox = new Map()
  try {
    await wipeServerData(current, { keepSecret: true })
    await db.clearAllBases()
    activated.clear()
    pushFailures.clear()
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[sync] wipe remote failed', error)
  } finally {
    for (const cid of pending.keys()) {
      outbox.set(cid, Date.now())
    }
  }
}

/**
 * 改密（企划书第九节 A 端）：
 *   服务端 tokenKey 轮换 → users hook 清空该用户 conversations；
 *   客户端清 base，sessions 明文保留；UI 重新登录拿新 token 后跑 init。
 * 这里只负责客户端侧的清理。
 */
export async function afterPasswordChange(): Promise<void> {
  await db.clearAllBases()
  activated.clear()
  outbox = new Map()
  pushFailures.clear()
  notify()
}

// 默认导出 logout 占位，由 authStore 注入具体实现（避免循环依赖）
type LogoutFn = () => void
let logoutImpl: LogoutFn = () => {}
export function setLogoutHandler(fn: LogoutFn): void {
  logoutImpl = fn
}
function logout(): void {
  logoutImpl()
}

/** 供设置页/诊断读取 */
export const currentSyncUser = (): string | null => userId

/** 当前主密钥（secretSync 用同一把做 AES-GCM）；未解锁返回 null */
export function getMasterKey(): CryptoKey | null {
  return masterKey
}
