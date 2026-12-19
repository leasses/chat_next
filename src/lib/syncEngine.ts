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
  cipherCrc,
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
  downloadCipherTail,
  findConversationByCid,
  isUnauthorized,
  isTokenLive,
  listConversationSummaries,
  pb,
  updateConversation,
  wipeServerData,
  type ConvSummary,
} from './pb.js'
import { setSyncHooks, clearSyncHooks } from '../services/chat/syncHooks.js'
import type { Session } from '../services/chat/types.js'

/** 本机最近一次改密的时间戳；用于区分 404 的两种来源：
 *  本机改密（记录被自己的改密清空 → 重建记录）vs 异地改密（→ 登出清空）。 */
let ownPasswordChangeAt = 0
const OWN_CHANGE_WINDOW = 10 * 60 * 1000
export const markOwnPasswordChange = (): void => {
  ownPasswordChangeAt = Date.now()
}

/** 推送节流：用户连续输入时合并成一次上传 */
const PUSH_DELAY = 1200
/** 仅 SSE 断开时轮询；5s 一次 */
const POLL_INTERVAL = 5_000

let userId: string | null = null
let unlocked = false
/** 网络恢复/前台事件监听只绑一次 */
let netListenersBound = false

/**
 * 异地改密/清空检测（服务端权威，不依赖 token 失效信号）：
 * PB 0.22.10 在用户改密（self-PATCH 带 oldPassword）时会把旧 token 真正作废——
 * 旧 token 仍能通过签名校验，但服务端按匿名处理：摘要列表对该 token 恒为空，
 * 写入被记录规则拒绝（400）。本机却持有该账号的会话数据 → 结论唯一：
 * 异地改密/清空 → 登出并清空本地，登录后以新密钥重新拉取。
 * 网络错误不误判（返回 false 由调用方按错误处理）。
 */
async function detectRemoteWipe(): Promise<boolean> {
  const localSummaries = await db.loadSessionSummaries()
  if (localSummaries.length === 0) {
    return false
  }
  // 本机刚改过密码（10 分钟内）：此时服务端为空是自己的改密所致，不是异地改密，
  // 静默期结束后再恢复检测（避免误判）。
  if (Date.now() - ownPasswordChangeAt < OWN_CHANGE_WINDOW) {
    return false
  }
  try {
    const remote = await listConversationSummaries()
    if (remote.length > 0) {
      return false
    }
    // 服务端为空还可能是「全新账号 + 本地仅导入未推送」——token 完好时不该登出。
    // 改密的确定性特征是 token 已作废（读 auth 记录 404）：只有 token 死了才判定
    // 异地改密/清空。
    if (await isTokenLive()) {
      return false
    }
    // eslint-disable-next-line no-console
    console.warn('[sync] remote-wipe detection: local sessions exist, server empty, token dead → logout')
    return true
  } catch {
    return false
  }
}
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

/** 按队列中最早的计划推送时间安排下一次 flush（backoff 生效） */
function schedulePushAt(): void {
  if (pushTimer) {
    clearTimeout(pushTimer)
  }
  let earliest = Infinity
  for (const t of outbox.values()) {
    if (t < earliest) {
      earliest = t
    }
  }
  if (earliest === Infinity) {
    return
  }
  const delay = Math.max(0, earliest - Date.now())
  pushTimer = setTimeout(() => {
    pushTimer = null
    void flushOutbox()
  }, delay)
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
        const status = (error as { status?: number }).status
        const isNetwork = status === 0 || (error as { isAbort?: boolean }).isAbort
        if (isNetwork) {
          // 网络层失败（断网/请求被中断）：不丢弃，指数退避持续重试——恢复网络后
          // 必须把离线期间的消息补推上去（P3：曾因重试上限丢弃导致消息丢失）。
          // 页面隐藏时 flushOutbox 直接返回，重试自然暂停。
          if (attempts <= 6) {
            outbox.set(cid, Date.now() + Math.min(30000, 1000 * 2 ** Math.min(attempts, 5)))
            retry = true
            continue
          }
          pushFailures.delete(cid)
        } else if (attempts <= 2) {
          outbox.set(cid, Date.now())
          retry = true
        } else {
          pushFailures.delete(cid)
        }
      }
    }
    if (retry || outbox.size > 0) {
      // 有带退避时间的待推项时按最早计划时间调度，否则按防抖间隔
      const hasFuture = [...outbox.values()].some((t) => t > Date.now())
      if (hasFuture) {
        schedulePushAt()
      } else {
        schedulePush()
      }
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
    // 密文与服务端基线一致（只改了纯本地字段）：无需上传
    if (diff.unchanged) {
      return
    }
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
      if (status === 404) {
        if (Date.now() - ownPasswordChangeAt < OWN_CHANGE_WINDOW) {
          // 本机刚改过密码：记录被自己的改密清空 → 清掉过期基线，以新密钥全量重建记录
          await db.clearBase(cid)
          return pushOne(cid, true)
        }
        // 异地改密/清空：本机没改过密码，记录却消失了 → 旧密钥的数据已被重置，
        // 继续用只是静默失败 → 登出并清空本地。
        logout()
        return
      }
      if (status === 409) {
        // 冲突：以服务端为准
        await pullOne(cid, true)
        return
      }
      // 写入被拒（400/500 等）：先排除「旧 token 已被改密作废」——服务端对该
      // token 的摘要列表为空而本机却有会话数据时是确定性信号。区分「异地改密」
      // 与「真的坏了」：服务端尚有数据 → token 有效，是真实错误，走下面的重试。
      // 仅对本设备此前已同步过的会话（无基线的全新首传不是改密信号，而是
      // 载荷问题，重试即可，不能据此登出）。
      if (
        (status === 400 || status === 500) &&
        base &&
        (await detectRemoteWipe())
      ) {
        logout()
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

/** 供 authStore 等读取当前会话摘要列表（云端视角） */
export const listSummaries = (): Promise<ConvSummary[]> => listConversationSummaries()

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

/**
 * 取回服务端完整密文：先试尾部增量，校验不过再整段下载。
 *
 * 服务端更新密文的方式是「旧密文[0,off) + 增量」，off 记录在记录的 prevoff 字段里。
 * 本地基线与服务端同属一条记录时：
 *   完整密文 = 本地基线[0,prevoff) + 服务端[prevoff,end)
 * 所以只需要下载尾部。拼接结果必须与服务端 crc 对上，
 * 对不上说明期间被别的设备改写过（本地基线已不是服务端上一版）→ 整段重下。
 */
async function fetchCipherWithBase(
  meta: ConvSummary,
  base: { recordId: string | null; cipher: Uint8Array; crc: number } | undefined
): Promise<Uint8Array> {
  const off = meta.prevoff ?? 0
  if (base && base.recordId === meta.id && off > 0 && base.cipher.length >= off) {
    const tail = await downloadCipherTail(meta, off)
    if (tail && tail.length > 0) {
      const merged = new Uint8Array(off + tail.length)
      merged.set(base.cipher.subarray(0, off), 0)
      merged.set(tail, off)
      const { crc } = await cipherCrc(merged)
      if (crc === (meta.crc >>> 0)) {
        return merged
      }
    }
  }
  return downloadCipher(meta)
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
      // 服务端查不到这条会话（listRule 过滤后）：若是异地改密，旧 token 被降级
      // 为匿名，任何查询都为空 → 登出；服务端仍有其它会话 → 该会话确实不在服务端
      // （别处删除）→ 丢弃本地基线。
      if (await detectRemoteWipe()) {
        logout()
        return
      }
      return
    }
    const base = await db.loadBase(cid)
    if (base && base.crc === meta.crc && base.recordId === meta.id) {
      return
    }
    // 下载密文：优先取尾部增量。
    // 服务端每次更新都是「旧密文[0,off) + 增量」，本地基线与服务端同属一条记录时，
    // 服务端文件必然以本地基线为前缀，追加尾部字节即可还原。
    // 拼接结果必须与服务端 crc 对上，对不上说明前缀已被别的设备改写 → 整段重下。
    const newCipher = await fetchCipherWithBase(meta, base)

    let session: Session
    try {
      let result: { plain: string; crc: number }
      try {
        result = await decryptCipher(cid, newCipher)
      } catch (decryptError) {
        // 下载内容与服务端 crc 一致但本机密钥解不开 → 密钥已过期（异地改密/清空重建后
        // 别人用新密钥重推了同一 cid）。这是确定性信号：任何正常同步都不会出现
        // 「crc 完好却解不开」。强制登出并清空本地，登录后以新密钥重新拉取。
        const serverCrc = meta.crc >>> 0
        const downloadedCrc = await cipherCrc(newCipher).catch(() => -1)
        if (downloadedCrc === serverCrc) {
          // eslint-disable-next-line no-console
          console.warn('[sync] cipher crc ok but decrypt failed → key outdated, logout', cid)
          logout()
          return
        }
        throw decryptError
      }
      const { plain, crc } = result
      if (crc !== (meta.crc >>> 0)) {
        // 下载内容与服务端记录不一致：密文被截断或中途被改写，丢弃基线下次整段重下
        // eslint-disable-next-line no-console
        console.warn('[sync] cipher crc mismatch, drop base', cid, crc, meta.crc)
        await db.clearBase(cid)
        return
      }
      session = JSON.parse(plain) as Session
    } catch (error) {
      // 整份密文仍解不开：多半是本地基线来自旧密钥（改密）或写入中途被打断。
      // 丢掉基线，下次 pull 以服务端为准重新建立；不清会话明文，也不退出登录。
      // eslint-disable-next-line no-console
      console.warn('[sync] decrypt failed, drop base', cid, error)
      await db.clearBase(cid)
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

/**
 * 打开已有本地会话时与服务端对账：密文存在但 crc/size 与服务端不一致
 * （例如长期离线期间别的设备改过、或改密清空后重推），就增量拉取覆盖本地。
 * 已一致的会话零成本返回，避免每次打开都触发网络请求。
 */
export async function checkRemoteUpdate(cid: string): Promise<void> {
  if (!userId || !unlocked) {
    return
  }
  try {
    const meta = await findConversationByCid(cid)
    if (!meta) {
      // 服务端没有这条会话：先排除「异地改密（旧 token 被降级为匿名，任何查询
      // 都为空而本机却有会话数据）」——这是确定性信号，登出并清空。
      if (await detectRemoteWipe()) {
        logout()
        return
      }
      // 否则：本机却有已同步的密文基线 → 别处删除了该会话且 realtime 事件没送达
      // → 丢弃这些基线（服务端权威），不登出。
      const localBases = await db.loadAllBases()
      if (localBases.length > 0) {
        const serverCids = new Set((await listConversationSummaries()).map((item) => item.cid))
        const localSummaryIds = new Set((await db.loadSessionSummaries()).map((s) => s.id))
        for (const base of localBases) {
          if (localSummaryIds.has(base.cid) && !serverCids.has(base.cid)) {
            await db.clearBase(base.cid)
          }
        }
      }
      return
    }
    const base = await db.loadBase(cid)
    if (base && base.recordId === meta.id && base.crc === (meta.crc >>> 0)) {
      return
    }
    await pullOne(cid)
  } catch (error) {
    if (isUnauthorized(error)) {
      logout()
      return
    }
    // eslint-disable-next-line no-console
    console.warn('[sync] remote update check failed', cid, String(error).slice(0, 120))
  }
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
    // 已有本地会话但密文与服务端不一致（离线期间被改密清空/重推等）：后台对账
    const base = await db.loadBase(item.cid)
    if (base && (base.recordId !== item.id || base.crc !== (item.crc >>> 0))) {
      void pullOne(item.cid).catch(() => {})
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
    // eslint-disable-next-line no-console
    // eslint-disable-next-line no-console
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
    // 本地还没有这个会话（其它设备新建）：先落一条摘要占位，列表才能实时出现
    if (meta) {
      const existing = await db.loadSessionSummaries()
      const local = existing.find((item) => item.id === cid)
      if (!local) {
        const updated = Date.parse(meta.updated) || Date.now()
        await db.putRemoteSummary({ id: cid, title: meta.title || '', createdAt: updated, updatedAt: updated })
        notify()
      } else if (meta.title && meta.title !== local.title) {
        // 新建会话时标题还是空的（等模型回复才定型），服务端补上标题后要同步过来，
        // 否则对端列表里会一直是一条没有标题的会话。
        await db.putRemoteSummary({ ...local, title: meta.title })
        notify()
      }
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
  // stop() 会清掉 currentCid，重启前先保留用户当前打开的会话
  const activeCid = currentCid
  stop()
  currentCid = activeCid
  userId = uid
  masterKey = key
  try {
    await initWorker(key)
    // eslint-disable-next-line no-console
    // eslint-disable-next-line no-console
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
    // 异地改密检测（服务端权威）：token 已被改密作废时，本机持有的会话数据
    // 在服务端摘要里全部消失（改密 hook 删掉该用户全部 conversations；此后
    // 新设备用新密钥重推的是新记录）。本地摘要还在说明不是本机删除的。
    // （tokenKey 轮换在本部署的改密路径下不必然生效，不能只依赖 401 检测。）
    if (await detectRemoteWipe()) {
      logout()
      return { ok: false, reason: 'network' }
    }
    // 服务端仍有数据但个别本地已同步会话缺失：仅丢弃这些基线（服务端权威），不登出。
    const localBases = await db.loadAllBases()
    if (localBases.length > 0) {
      const serverCids = new Set(remote.map((item) => item.cid))
      const localSummaries = await db.loadSessionSummaries()
      const localSummaryIds = new Set(localSummaries.map((s) => s.id))
      for (const base of localBases) {
        if (localSummaryIds.has(base.cid) && !serverCids.has(base.cid)) {
          await db.clearBase(base.cid)
        }
      }
    }
  } catch (error) {
    setSummarySyncing(false)
    // eslint-disable-next-line no-console
    // eslint-disable-next-line no-console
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

  // 断网期间积压的推送：网络恢复/页面回到前台时立即补推（P3）
  if (typeof window !== 'undefined' && !netListenersBound) {
    netListenersBound = true
    window.addEventListener('online', () => void flushOutbox())
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void flushOutbox()
      }
    })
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
        // eslint-disable-next-line no-console
    // eslint-disable-next-line no-console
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
    // eslint-disable-next-line no-console
    // eslint-disable-next-line no-console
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
