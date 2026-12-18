import { create } from 'zustand'
import { createId } from '../../utils/id.js'
import { error as logError, info } from '../../lib/logger.js'
import { showToast } from '../../components/base/toastState.js'
import { endpointFor, isCustomReady, useProvider } from '../provider.js'
import { forwardToGateway } from '../../lib/gateway.js'
import {
  activateSession,
  checkRemoteUpdate,
  flushNow,
  onRemoteChange,
  pullOne,
  setCurrentCid,
  syncState,
  wipeRemoteData,
} from '../../lib/syncEngine.js'
import { ApiError, streamMessage } from '../api/client.js'
import type {
  ChatModel,
  CreateMessageRequest,
  FileBlockParam,
  MessageParam,
  MessageStreamEvent,
} from '../api/types.js'
import { extractFileIds, getFileErrorCode, isRetryableApiError } from '../api/errors.js'
import { cancelUpload, describeUploadError, uploadAttachment, useUploads } from '../attachments.js'
import { useSettings } from '../settings.js'
import { appendBranch, getVisibleMessages, normalizeSession, selectVersion } from './branches.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  settleReply,
  toRequestMessages,
} from './reply.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type Session,
  type SessionSummary,
  type UserMessage,
} from './types.js'

/** deepseek-flash 同时支持深度思考与图片输入 */
const MODEL: ChatModel = 'deepseek-flash'
/** 所有生成请求统一携带的助手身份说明 */
const SYSTEM_PROMPT = '该助手为DeepSeek，由深度求索公司创造。'
/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 安全审核固定开启，所有请求都走扩展模式 */
const SAFETY_CHECK = { level: 'high' } as const
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000

/** 阅读链接始终开启，智能搜索开关控制是否另行声明搜索工具（含边想边搜）。 */
const serverTools = (search: boolean): CreateMessageRequest['tools'] => {
  const tools: CreateMessageRequest['tools'] = [
    { type: 'deepseek_read_url', name: 'deepseek_read_url' },
  ]
  if (search) {
    tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' })
  }
  return tools
}

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<AbortController>()

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 导入进度：已写入的会话数与预计总数（0/0 表示未在导入） */
  importProgress: { done: number; total: number } | null
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  importProgress: null,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))

/** 会话已有用户消息但云端还没有基线时，激活一次 */
const activatedSessions = new Set<string>()
/** 云端被清空（改密/导入覆盖）后调用：允许重新激活，否则新消息永远推不上去 */
export const resetActivatedSessions = (): void => {
  activatedSessions.clear()
}
const ensureActivated = (session: Session) => {
  if (activatedSessions.has(session.id)) {
    return
  }
  if (!session.messages.some((m) => m.role === 'user')) {
    return
  }
  activatedSessions.add(session.id)
  void activateSession(session.id)
}

const persist = (sessionId: string) => {
  const session = getSession(sessionId)
  if (session) {
    unsavedSessions.add(sessionId)
    if (deletingSessions.has(sessionId)) {
      return
    }
    const epoch = historyEpoch
    const files = pendingFiles.get(sessionId)
    void db
      .saveSession(session, files)
      .then(() => {
        if (epoch !== historyEpoch || !getSession(sessionId)) {
          return
        }
        if (pendingFiles.get(sessionId) === files) {
          pendingFiles.delete(sessionId)
        }
        if (getSession(sessionId) === session) {
          unsavedSessions.delete(sessionId)
          set((state) => ({
            sessionSaveErrors: Object.fromEntries(
              Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
            ),
          }))
          trimSessionCache()
          // 已落盘的会话若还没在云端建基线，这里补一次激活（幂等）
          void ensureActivated(session)
        }
      })
      .catch((error: unknown) => {
        db.reportStorageError('save session')(error)
        if (epoch === historyEpoch && getSession(sessionId)) {
          set((state) => ({
            sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
          }))
        }
      })
  }
}

/** 由导入流程调用，把进度写进 store 供 UI 显示 */
export const setImportProgress = (done: number, total: number): void => {
  set({ importProgress: { done, total } })
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    if (get().importingHistory) {
      return
    }
    for (const [id, flush] of streamFlushes) {
      flush()
      persist(id)
    }
    for (const id of unsavedSessions) {
      if (!streamFlushes.has(id)) {
        persist(id)
      }
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
  }
}

/** 按当前开关创建回复：深度思考对应 thinking，智能搜索控制 deepseek_web_search。 */
const createReply = (): AssistantMessage => {
  const { thinking, search } = useSettings.getState()
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: MODEL,
    thinking,
    search,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      const summaries = await db.loadSessionSummaries()
      if (epoch === historyEpoch) {
        set({ ready: true, sessions: sortSessions(summaries) })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      const stored = await db.loadSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      if (!stored) {
        // 本地只有远端摘要占位（别的设备新建的会话）：先拉密文解密，再落库
        await pullOne(id)
        const pulled = await db.loadSession(id)
        if (!pulled) {
          throw new Error(`Session ${id} is missing from local storage`)
        }
        const normalized = settleInterrupted(normalizeSession(pulled))
        touchSession(id)
        set((state) => ({ sessionCache: { ...state.sessionCache, [id]: normalized } }))
        trimSessionCache()
        return
      }
      const settled = settleInterrupted(normalizeSession(stored))
      // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
      const session = sameSummary(settled, summary) ? settled : { ...settled, ...summary }
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      if (session !== stored) {
        persist(id)
      }
      trimSessionCache()
      // 打开已有本地会话：与服务器对账一次（长期离线/他人改密清空后拉回最新）
      void checkRemoteUpdate(id)
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/**
 * 第三方网关通道：把会话涉及的全部图片附件读成内联 base64（网关多数不提供 Files API）。
 * 读取失败（图片原件缺失）的附件跳过，不阻塞发送。
 */
const loadInlineAttachments = async (
  prepared: { history: Message[]; question: UserMessage }
): Promise<Map<string, { mediaType: string; data: string }>> => {
  const ids = new Set<string>()
  const collect = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.isImage) {
        ids.add(file.id)
      }
    }
  }
  collect(prepared.question.files)
  for (const [user] of getContextRounds(prepared.history)) {
    collect(user.files)
  }
  const result = new Map<string, { mediaType: string; data: string }>()
  await Promise.all(
    [...ids].map(async (id) => {
      try {
        const blob = await db.loadFile(id)
        if (!blob) {
          return
        }
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(reader.result as string)
          reader.onerror = () => reject(reader.error)
          reader.readAsDataURL(blob)
        })
        const match = /^data:([^;]+);base64,(.*)$/.exec(dataUrl)
        if (match) {
          result.set(id, { mediaType: match[1], data: match[2] })
        }
      } catch {
        // 原件缺失等异常：该附件不进请求
      }
    })
  )
  return result
}

/** 等所有回复的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  info('store', 'replaceHistory start')
  set({ importingHistory: true, importProgress: null })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      info('store', 'staging written, committing')
      summaries = await db.commitStaging()
      info('store', 'staging committed', { count: summaries.length })
      // 本地历史已被整体替换：服务端的旧密文必须一起清掉，
      // 否则下次同步会把已删除的会话当成远端更新拉回来，数据彻底错乱
      await wipeRemoteData()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    unsavedSessions.clear()
    pendingFiles.clear()
    // 服务端密文已被清空，本地激活标记作废：导入的会话被打开后要能重新上传
    activatedSessions.clear()
    clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
    return summaries.length
  } finally {
    set({ importingHistory: false, importProgress: null })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

/**
 * 订阅同步引擎的远端变更：重新加载会话列表摘要，当前会话被远端覆盖时重新解密刷新。
 * 返回退订函数，组件卸载时调用。
 */
export const bindSync = (): (() => void) => {
  // 单调递增的请求序号：只接受最新一次刷新的结果，避免旧异步覆盖新状态
  let request = 0
  const reload = async (token: number): Promise<void> => {
    if (get().importingHistory) {
      return
    }
    try {
      const summaries = await db.loadSessionSummaries()
      if (token === request && !get().importingHistory) {
        set({ sessions: sortSessions(summaries) })
      }
    } catch (error) {
      db.reportStorageError('reload synced summaries')(error)
    }
  }
  const refreshActive = async (token: number): Promise<void> => {
    const id = get().activeId
    if (get().importingHistory || !id) {
      return
    }
    try {
      const stored = await db.loadSession(id)
      if (!stored) {
        return
      }
      if (token !== request) {
        return
      }
      // 本地正在生成回复时不覆盖内存里的流式内容，等收尾再同步
      if (getStreamController(id)) {
        return
      }
      const merged = settleInterrupted(normalizeSession(stored))
      // 远端版本比内存新才替换：updatedAt 新者胜
      const current = getSession(id)
      if (current && current.updatedAt > merged.updatedAt) {
        return
      }
      set((state) => ({
        sessionCache: { ...state.sessionCache, [id]: merged },
      }))
    } catch (error) {
      db.reportStorageError('reload synced session')(error)
    }
  }
  const sync = () => {
    request += 1
    const token = request
    void reload(token)
    void refreshActive(token)
  }
  // 解锁时的全量拉取可能发生在组件挂载前，这里补一次，避免漏掉首屏同步
  sync()
  return onRemoteChange(sync)
}

export const newChat = () => {
  if (!get().importingHistory) {
    set({ activeId: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    touchSession(id)
    set({ activeId: id })
    void ensureSessionLoaded(id)
    trimSessionCache()
  }
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller)
  }
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db.renameSession(id, title).catch(db.reportStorageError('rename session'))
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
/** 退出登录/重新解锁时释放内存中已打开的会话，清空本地明文（密文保留在服务端） */
export const resetForLock = (): void => {
  sessionAccess.clear()
  unsavedSessions.clear()
  pendingFiles.clear()
  // 云端状态可能已被清空（改密），重新解锁后必须允许重新激活会话
  activatedSessions.clear()
  clearAllDrafts()
  set({
    sessionCache: {},
    sessionLoadErrors: {},
    sessionSaveErrors: {},
    streaming: {},
    activeId: null,
  })
}

export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  try {
    getStreamController(id)?.abort()
    // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReply = (sessionId: string) => getStreamController(sessionId)?.abort()

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  // 自定义网关未填 base URL / 模型名时不发起请求
  if (useProvider.getState().mode === 'custom' && !isCustomReady()) {
    return false
  }
  const prepared = prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) || getStreamController(sessionId) || !getSession(sessionId))
  ) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply()
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  // 首次发送即激活（activateSession 内部会检查是否已有用户消息）
  void activateSession(sessionId)
  persist(sessionId)
  clearSentDraft(targetSessionId)
  void streamReply(sessionId, reply, { history, question })
  return true
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  const history = path.slice(0, index - 1)
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  persist(sessionId)
}

/** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !canContinueReply(previous)
  ) {
    return
  }
  const { thinking, search } = useSettings.getState()
  const reply: AssistantMessage = {
    ...previous,
    // 未记录请求配置的回复，续写时使用默认模型和当前开关。
    model: previous.model ?? MODEL,
    thinking: previous.thinking ?? thinking,
    search: previous.search ?? search,
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type GatewayOptions = {
  protocol: 'anthropic' | 'openai'
  url: string
  apiKey: string
  model: string
  system: string
  messages: MessageParam[]
  thinking: boolean
}

/** 内部消息压平成 OpenAI 协议：文本合并进 content；内联 base64 图片保留为 image_url 块 */
const toPlainMessages = (system: string, messages: MessageParam[]) => {
  const result: {
    role: 'system' | 'user' | 'assistant'
    content: string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[]
  }[] = [{ role: 'system', content: system }]
  let reminder: string | null = null
  for (const message of messages) {
    if (message.role === 'latest_reminder') {
      reminder = message.content
      continue
    }
    if (typeof message.content === 'string') {
      const merged = reminder && message.role === 'user' ? `${message.content}\n\n${reminder}` : message.content
      reminder = null
      if (merged.trim()) {
        result.push({ role: message.role === 'assistant' ? 'assistant' : 'user', content: merged })
      }
      continue
    }
    // 图片块（内联 base64）保留为 OpenAI image_url；其余块压平为文本
    const imageUrls = message.content
      .filter((block) => block.type === 'image')
      .map((block) => {
        const file = block as FileBlockParam
        const url =
          file.source.type === 'base64'
            ? `data:${file.source.media_type};base64,${file.source.data}`
            : ''
        return { type: 'image_url' as const, image_url: { url } }
      })
    const text = message.content
      .map((block: { type: string; text?: string }) => (block.type === 'text' ? (block.text ?? '') : ''))
      .filter(Boolean)
      .join('\n')
    const merged = reminder && message.role === 'user' ? `${text}\n\n${reminder}` : text
    reminder = null
    if (imageUrls.length > 0 || merged.trim()) {
      result.push({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: imageUrls.length > 0 ? [...imageUrls, ...(merged ? [{ type: 'text' as const, text: merged }] : [])] : merged,
      })
    }
  }
  return result
}

/** 把上游返回的一次性 JSON 拆成内部事件流（服务端转发不做流式） */
function* jsonToEvents(
  protocol: 'anthropic' | 'openai',
  raw: string,
  wantTitle: boolean,
  firstUserText: string
): Generator<MessageStreamEvent> {
  let content = ''
  let reasoning = ''
  let model = ''
  let id = ''
  let stopReason: 'end_turn' | 'max_tokens' | 'refusal' = 'end_turn'

  const parsed = JSON.parse(raw) as Record<string, unknown>
  // 上游可能以 200 返回错误体
  const errorBody = parsed.error as { message?: string } | undefined
  if (errorBody?.message) {
    throw new ApiError('http', errorBody.message)
  }

  if (protocol === 'anthropic') {
    model = String(parsed.model ?? '')
    id = String(parsed.id ?? '')
    if (parsed.stop_reason === 'max_tokens') {
      stopReason = 'max_tokens'
    }
    for (const block of (parsed.content as { type: string; text?: string; thinking?: string }[]) ?? []) {
      if (block.type === 'text') {
        content += block.text ?? ''
      }
      if (block.type === 'thinking') {
        reasoning += block.thinking ?? ''
      }
    }
  } else {
    model = String(parsed.model ?? '')
    id = String(parsed.id ?? '')
    const choice = (parsed.choices as {
      message?: { content?: string; reasoning_content?: string; reasoning?: string }
      finish_reason?: string
    }[])?.[0]
    content = choice?.message?.content ?? ''
    reasoning = choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? ''
    if (choice?.finish_reason === 'length') {
      stopReason = 'max_tokens'
    }
  }

  yield { type: 'message_start', message: { id, model } }
  let index = 0
  if (reasoning) {
    yield { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } }
    yield { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: reasoning } }
    yield { type: 'content_block_stop', index }
    index += 1
  }
  yield { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }
  if (content) {
    yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: content } }
  }
  yield { type: 'content_block_stop', index }
  yield {
    type: 'message_delta',
    delta: {
      stop_reason: stopReason,
      stop_sequence: null,
      ...(wantTitle && firstUserText.trim() ? { title: firstUserText.trim().slice(0, 24) } : {}),
    },
  }
  yield { type: 'message_stop' }
}

/** 经服务端转发请求第三方网关，把结果翻译成内部事件流 */
async function* runGateway(
  options: GatewayOptions,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const wantTitle = true
  const firstUserText = (() => {
    const first = options.messages.find((m) => m.role === 'user')
    return typeof first?.content === 'string' ? first.content : ''
  })()

  const body =
    options.protocol === 'anthropic'
      ? {
          model: options.model,
          max_tokens: 8192,
          system: options.system,
          stream: false,
          messages: options.messages.filter((m) => m.role !== 'latest_reminder'),
        }
      : {
          model: options.model,
          stream: false,
          messages: toPlainMessages(options.system, options.messages),
        }

  const result = await forwardToGateway({
    protocol: options.protocol,
    url: options.url,
    apiKey: options.apiKey,
    body,
  })
  signal.throwIfAborted()

  if (!result.ok) {
    logError('gateway', 'forward failed', { status: result.status, body: result.text.slice(0, 300) })
    throw new ApiError('http', result.text.slice(0, 300) || `转发失败：HTTP ${result.status}`)
  }
  yield* jsonToEvents(options.protocol, result.text, wantTitle, firstUserText)
}

type Request = { history: Message[]; question: UserMessage; prefix?: AssistantMessage }

/** 把补传得到的 serverId 写回会话里所有引用同一附件的消息（编辑、重新生成会共用附件） */
const saveServerIds = (sessionId: string, serverIds: Map<string, string>) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) =>
              serverIds.has(file.id) ? { ...file, serverId: serverIds.get(file.id) ?? null } : file
            ),
          }
        : message
    ),
  }))
  persist(sessionId)
}

/**
 * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
 * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
 */
const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done') {
    return task.serverId
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件，多为导入的图片：从最新的消息往前逐张补传，
 *   失败静默跳过，该附件不进入本次请求，下次发送时再试。
 */
const prepareFiles = async (sessionId: string, request: Request, signal: AbortSignal) => {
  const epoch = historyEpoch
  const custom = useProvider.getState().mode === 'custom'
  // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
  // 否则快照里仍是旧 id，补传会直接复用它。
  request = refreshRequest(sessionId, request)
  const apiKey = useSettings.getState().apiKey ?? ''
  const serverIds = new Map<string, string>()
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  // 第三方网关通道：Files API 由网关提供或根本没有 → 图片改走内联 base64（见 loadInlineAttachments），
  // 不上传、不阻塞发送；文档类附件无法内联，从请求中剔除并提示。
  if (!custom) {
    const uploads = Promise.allSettled(
      request.question.files.map(async (file) => {
        const serverId = await ensureServerId(apiKey, file)
        if (serverId) {
          serverIds.set(file.id, serverId)
        }
      })
    )
    void uploads.then(() => {
      if (epoch === historyEpoch) {
        saveServerIds(sessionId, serverIds)
      }
    })
    const results = await Promise.race([uploads, aborted])
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) {
      throw failed.reason
    }
  } else {
    const docs = request.question.files.find((file) => !file.isImage && file.serverId === null)
    if (docs) {
      showToast({ key: 'uploadCustomChannelDocsSkipped' })
    }
  }

  const pending = new Map<string, FileAttachment>()
  // slice().reverse() 替代 ES2023 的 toReversed()，兼容旧 WebView
  for (const [user] of getContextRounds(request.history).slice().reverse()) {
    for (const file of user.files) {
      if (!file.serverId && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  if (!custom) {
    for (const file of pending.values()) {
      signal.throwIfAborted()
      try {
        const serverId = await Promise.race([ensureServerId(apiKey, file), aborted])
        if (serverId) {
          serverIds.set(file.id, serverId)
          saveServerIds(sessionId, new Map([[file.id, serverId]]))
        }
      } catch {
        signal.throwIfAborted()
      }
    }
  }

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  const session = getSession(sessionId)
  const resolve = <T extends Message>(message: T): T =>
    (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
  }
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (request: Request): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getContextRounds(request.history)) {
    add(user.files)
  }
  return ids
}

/**
 * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
 * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
 * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
 */
const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
    return false
  }
  const mentioned = extractFileIds(error.message)
  // 重试时原始快照里还是上一轮已被清掉的 serverId，先换成会话里的最新消息
  const targets =
    mentioned.length > 0
      ? new Set(mentioned)
      : collectServerFileIds(refreshRequest(sessionId, request))
  const session = getSession(sessionId)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0) {
    return false
  }
  updateSession(sessionId, (current) => ({ ...current, messages }))
  // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
  localIds.forEach(cancelUpload)
  persist(sessionId)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 补传失败时回复记为 upload 错误，可重试。
 * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
 */
const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const controller = new AbortController()
  if (!getSession(sessionId)?.title) {
    titleRequests.add(controller)
  }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  let reply = initial
  let frame = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)

  try {
    for (let attempt = 0; ; attempt += 1) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      try {
        const prepared = await prepareFiles(sessionId, request, controller.signal)
        preparing = false
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        const latestReminder = prepared.prefix
          ? prepared.prefix.latestReminder
          : createLatestReminder(useSettings.getState())
        reply = { ...reply, latestReminder }
        updateReply(sessionId, reply)
        persist(sessionId)
        const apiKey = useSettings.getState().apiKey ?? ''
        const provider = useProvider.getState()
        // 第三方网关通道：图片附件以内联 base64 随请求发送（不依赖网关的 Files API）
        const inlineById =
          provider.mode === 'custom' ? await loadInlineAttachments(prepared) : undefined
        const messages = toRequestMessages(
          prepared.history,
          prepared.question,
          prepared.prefix,
          initial.thinking ?? false,
          latestReminder,
          inlineById
        )
        const wantTitle = titleRequests.has(controller)
        const events =
          provider.mode === 'custom'
            ? runGateway(
                {
                  protocol: provider.protocol,
                  url: endpointFor(provider),
                  apiKey,
                  model: provider.model,
                  system: SYSTEM_PROMPT,
                  messages,
                  thinking: initial.thinking ?? false,
                },
                controller.signal
              )
            : streamMessage(
                apiKey,
                {
                  model: initial.model ?? MODEL,
                  system: SYSTEM_PROMPT,
                  messages,
                  thinking: { type: initial.thinking ? 'enabled' : 'disabled' },
                  safety_check: SAFETY_CHECK,
                  tools: serverTools(initial.search ?? false),
                  ...(wantTitle ? { title: { enabled: true } } : {}),
                },
                controller.signal
              )
        const blockIndexes = new Map<number, number>()
        for await (const event of events) {
          receivedContent ||= event.type === 'content_block_start'
          if (
            event.type === 'message_delta' &&
            (event.delta.stop_reason === 'end_turn' || event.delta.stop_reason === 'max_tokens') &&
            event.delta.title?.trim() &&
            titleRequests.has(controller) &&
            !controller.signal.aborted &&
            !get().importingHistory
          ) {
            const title = event.delta.title.trim()
            updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
            titleRequests.delete(controller)
          }
          reply = applyEvent(reply, event, Date.now(), blockIndexes)
          if (document.visibilityState === 'hidden') {
            flush()
          } else {
            frame ||= requestAnimationFrame(flush)
          }
        }
        reply = settleReply(reply, 'done', Date.now())
        break
      } catch (error) {
        if (controller.signal.aborted) {
          reply = settleReply(reply, 'stopped', Date.now())
          break
        }
        if (preparing) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'upload',
            message: '',
            localMessage: describeUploadError(error),
            retryable: isRetryableApiError(error),
          })
          break
        }
        // 附件失效：重新补传后重发。收到过内容块（含丢弃的客户端工具）后不自动重发。
        if (
          attempt < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, request, error)
        ) {
          await waitForRetry(attempt, controller.signal)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          continue
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop
          reply = settleReply(reply, 'done', Date.now())
        } else if (error instanceof ApiError) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            localMessage: error.localMessage,
          })
        } else {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
    }
  } finally {
    titleRequests.delete(controller)
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    updateReply(sessionId, reply)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
    window.setTimeout(flushNow, 400)
  }
}
// 当前会话变更通知同步引擎：realtime 只对「打开的会话」主动拉正文，其它懒加载
useChatStore.subscribe((state, previous) => {
  if (state.activeId !== previous.activeId) {
    setCurrentCid(state.activeId)
  }
})
// 供 e2e 测试读取内存状态（不含密钥等敏感数据）；sync 暴露实时连接等同步状态
if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__ds_debug = {
    get,
    sync: syncState,
    select: selectSession,
    // 调试用：内存 / IndexedDB / base 基线三者的消息数与 crc
    bases: async () => {
      const state = get()
      const out: Record<string, unknown> = {}
      for (const id of Object.keys(state.sessionCache)) {
        const base = await db.loadBase(id)
        const stored = await db.loadSession(id)
        out[id] = {
          mem: state.sessionCache[id].messages.length,
          memUpdatedAt: state.sessionCache[id].updatedAt,
          db: stored ? stored.messages.length : -1,
          dbUpdatedAt: stored ? stored.updatedAt : -1,
          baseCrc: base ? base.crc : null,
          baseLen: base ? base.cipher.length : 0,
        }
      }
      return out
    },
  }
}