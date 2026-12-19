/**
 * 认证状态机：boot → login/unlock → ready。
 * - 密码仅用于：PocketBase 鉴权 + 本地 PBKDF2 派生 AES-256 主密钥；
 * - 主密钥原始字节存 sessionStorage（同标签页刷新免重新解锁），关标签页即清；
 * - 忘记密码无法恢复数据，仅支持「清空加密数据并重建」（产品明示）。
 */
import { create } from 'zustand'
import { deriveKey, exportMasterKey, generateSalt, importMasterKey } from './crypto.js'
import {
  pb,
  signIn,
  signUp,
  requestEmailCode,
  ensureSalt,
  overwriteSalt,
  wipeServerData,
  changePassword as pbChangePassword,
  currentUser,
  getPbUrl,
  setPbUrl,
} from './pb.js'
import * as sync from './syncEngine.js'
import { loadSecretIntoMemory, pushSecret } from './secretSync.js'
import { resetActivatedSessions, resetForLock } from '../services/chat/store.js'
import * as db from '../services/chat/db.js'
import { setApiKeyMemory, useSettings } from '../services/settings.js'
import { translate } from '../i18n/index.js'

export type AuthPhase = 'boot' | 'demo' | 'login' | 'unlock' | 'ready'

type AuthState = {
  phase: AuthPhase
  email: string
  error: string | null
  busy: boolean
  /** 密钥校验失败（密码在别处被重置等），可走清空重建 */
  needsWipe: boolean
  pbUrl: string
}

export const useAuthStore = create<AuthState>(() => ({
  phase: 'boot',
  email: '',
  error: null,
  busy: false,
  needsWipe: false,
  pbUrl: getPbUrl(),
}))

const setState = useAuthStore.setState

/** sessionStorage 里的主密钥槽位（仅当前标签页） */
const KEY_SLOT = 'chat-demo:master-key'

const readStoredKey = (): string | null => {
  try {
    return sessionStorage.getItem(KEY_SLOT)
  } catch {
    return null
  }
}
const writeStoredKey = (value: string | null): void => {
  try {
    if (value === null) {
      sessionStorage.removeItem(KEY_SLOT)
    } else {
      sessionStorage.setItem(KEY_SLOT, value)
    }
  } catch {
    // 存储不可用时仅本次内存有效
  }
}

/** PocketBase 报错转界面文案；不回显服务端原始堆栈 */
const friendlyError = (error: unknown): string => {
  if (error instanceof TypeError) {
    return translate('errNetwork')
  }
  const status = (error as { status?: number } | null)?.status
  const data = (error as { response?: { data?: Record<string, { message?: string; code?: string }> } })
    ?.response?.data
  const code = data ? Object.values(data)[0]?.code : undefined
  if (code?.startsWith('validation_')) {
    const field = Object.keys(data ?? {})[0] ?? ''
    if (code === 'validation_not_unique') {
      return translate('errEmailTaken')
    }
    if (field === 'email') {
      return translate('errEmailInvalid')
    }
    if (field.startsWith('password')) {
      return translate('errPasswordShort')
    }
    return translate('errInvalidField', { field })
  }
  const serverMessage = (error as { response?: { message?: string } } | null)?.response?.message
  if (status === 400 && serverMessage && /验证码|频繁|上限|邮箱/.test(serverMessage)) {
    return serverMessage
  }
  if (status === 400 || status === 401 || status === 404) {
    return translate('errCredentials')
  }
  if (status === 429) {
    return translate('errTooMany')
  }
  const message = error instanceof Error ? error.message : String(error)
  return /failed to fetch/i.test(message)
    ? translate('errNetwork')
    : translate('errGeneric', { message })
}

// 启动：SDK 恢复的会话有效则进入解锁态，否则进入体验模式（本地可用、无同步），
// 点击横幅再登录；登录表单仅在点「前往登录」后出现
const user = currentUser()
setState({
  phase: user ? 'unlock' : 'demo',
  email: user?.email ?? '',
})

/**
 * 用已解锁的主密钥启动同步并进入主界面。
 * 登录（含从体验模式登录）后的数据对账：云端为权威——云端存在的同 cid
 * 本地会话一律清掉（后续懒加载自动从云端拉最新版）；云端 0 数据时啥也不干
 * （体验模式攒下的本地数据原样保留，首次聊天即上云）。
 */
const enterReady = async (uid: string, key: CryptoKey): Promise<void> => {
  // 登录（含从体验模式登录）后的数据对账：云端为权威——云端存在的同 cid
  // 本地会话一律清掉（占位摘要随后由 sync.start 的 merge 写入，懒加载自动拉最新版）；
  // 云端 0 数据时啥也不干（体验模式攒下的本地数据原样保留，首次聊天即上云）。
  // 必须在 sync.start 之前：start 的 merge 会为云端会话写入本地占位摘要，
  // 若在其后删会把占位摘要一起删掉，导致后续无法懒加载。
  await reconcileAgainstCloud()
  const result = await sync.start(uid, key)
  if (!result.ok) {
    sync.stop()
    throw new Error('sync start failed')
  }
  await loadSecretIntoMemory()
  const legacy = useLegacyApiKey()
  if (legacy && !useSettings.getState().apiKey) {
    setApiKeyMemory(legacy)
    void pushSecret(legacy)
  }
  setState({ phase: 'ready', busy: false, error: null })
}

/** 云端有会话而本地同 cid 的也删除（以云端为准）；云端 0 会话则不动本地 */
const reconcileAgainstCloud = async (): Promise<void> => {
  const remote = await sync.listSummaries()
  if (remote.length === 0) {
    return
  }
  const local = await db.loadSessionSummaries()
  for (const session of local) {
    if (remote.some((item) => item.cid === session.id)) {
      // 云端已有同 cid：本地（可能的体验模式旧版本）作废，懒加载时拉云端。
      // 只删本地——不能走 deleteSession（会联动删除云端记录）；
      // base 基线一并清掉，否则 checkRemoteUpdate 见 crc 一致会跳过拉取。
      await db.deleteSessionLocal(session.id)
      await db.clearBase(session.id)
    }
  }
}

export const actions = {
  setPbUrl(url: string): void {
    if (url && url !== getPbUrl()) {
      setPbUrl(url) // 内部会刷新页面
    }
  },

  /** 体验模式横幅点击：进入登录（demo → login） */
  enterDemoLogin(): void {
    if (useAuthStore.getState().phase === 'demo') {
      setState({ phase: 'login' })
    }
  },

  async login(email: string, password: string): Promise<void> {
    setState({ busy: true, error: null })
    try {
      const authUser = await signIn(email.trim(), password)
      const salt = await ensureSalt(authUser)
      // 登录即派生并暂存主密钥，随后尝试自动解锁（免二次输入）
      const key = await deriveKey(password, salt)
      writeStoredKey(await exportMasterKey(key))
      setState({ email: authUser.email, phase: 'unlock', busy: false, needsWipe: false })
      await enterReady(authUser.id, key)
    } catch (error) {
      setState({ busy: false, error: friendlyError(error), phase: 'unlock' })
    }
  },

  /** 发送邮箱验证码；返回 true 表示已发出，界面据此开始倒计时 */
  async sendCode(email: string): Promise<boolean> {
    setState({ error: null })
    try {
      await requestEmailCode(email.trim())
      return true
    } catch (error) {
      setState({ error: friendlyError(error) })
      return false
    }
  },

  async register(email: string, password: string, code: string): Promise<void> {
    setState({ busy: true, error: null })
    try {
      const authUser = await signUp(email.trim(), password, code.trim())
      const salt = await ensureSalt(authUser)
      const key = await deriveKey(password, salt)
      writeStoredKey(await exportMasterKey(key))
      setState({ email: authUser.email, busy: false, needsWipe: false })
      await enterReady(authUser.id, key)
    } catch (error) {
      setState({ busy: false, error: friendlyError(error) })
    }
  },

  /** 解锁：派生密钥 → 暂存 → 启动同步 → 进主界面 */
  async unlock(password: string): Promise<void> {
    const user = currentUser()
    if (!user?.crypto_salt) {
      setState({ error: translate('errNoSalt') })
      return
    }
    setState({ busy: true, error: null, needsWipe: false })
    try {
      const key = await deriveKey(password, user.crypto_salt)
      writeStoredKey(await exportMasterKey(key))
      await enterReady(user.id, key)
    } catch (error) {
      sync.stop()
      setState({ busy: false, error: friendlyError(error) })
    }
  },

  /** 刷新后静默恢复：sessionStorage 有主密钥则直接启动同步 */
  async restore(): Promise<boolean> {
    const user = currentUser()
    const raw = readStoredKey()
    if (!user || !raw) {
      return false
    }
    try {
      const key = await importMasterKey(raw)
      setState({ busy: true, error: null })
      await enterReady(user.id, key)
      return true
    } catch (error) {
      sync.stop()
      setState({ busy: false, error: friendlyError(error) })
      return false
    }
  },

  /**
   * 修改密码（企划书第九节）：
   *   1. PocketBase 改密 → tokenKey 轮换 → 旧 token 全链路失效
   *   2. 服务端 users hook 删除该用户全部 conversations
   *   3. 客户端用新密码派生新 key，写 sessionStorage
   *   4. 清空 db.base；sessions 明文保留
   *   5. 跑 init（服务端已空，摘要为空）
   */
  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    const user = currentUser()
    if (!user?.crypto_salt) {
      setState({ error: translate('errNoSalt') })
      return
    }
    setState({ busy: true, error: null })
    try {
      await pbChangePassword(oldPassword, newPassword)
      // tokenKey 已轮换：当前 token 立即失效，重新登录拿新 token
      const authUser = await signIn(user.email, newPassword)
      const key = await deriveKey(newPassword, authUser.crypto_salt ?? user.crypto_salt)
      writeStoredKey(await exportMasterKey(key))
      // 标记本机改密：后续 push 遇 404 时按「本机改密」处理（重建记录）而非登出
      sync.markOwnPasswordChange()
      // 改密即换主密钥：本机聊天数据一并清空，登录后从服务器重新拉取
      // （服务端已被 hook 清空，与其它设备一致地进入空状态，避免旧密钥残留的陈旧视图）
      try {
        await db.wipeLocal()
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('[auth] wipe local after password change failed', error)
      }
      await sync.afterPasswordChange()
      // 服务端已清空：本地“已激活”标记一并作废，否则旧对话的新消息推不上去
      resetActivatedSessions()
      // 重跑 init（清掉旧同步状态后重启）
      sync.stop()
      await enterReady(authUser.id, key)
      // 换密码即换主密钥：服务端那条旧密钥加密的 secret 其他设备再也解不开，
      // 这里用新密钥把内存里的 Key 与通道配置重新加密上行，别的设备才能继续用。
      await pushSecret(useSettings.getState().apiKey)
      setState({ busy: false })
    } catch (error) {
      setState({ busy: false, error: friendlyError(error) })
      throw error
    }
  },

  /** 清空加密数据并重建：删除服务端全部密文、重置 salt、清空本地明文 */
  async resetData(): Promise<void> {
    const user = currentUser()
    if (!user) {
      return
    }
    setState({ busy: true, error: null })
    try {
      sync.stop()
      await wipeServerData(user.id)
      await overwriteSalt(user.id, generateSalt())
      await db.wipeLocal()
      writeStoredKey(null)
      setState({ busy: false, needsWipe: false, error: null })
    } catch (error) {
      setState({ busy: false, error: friendlyError(error) })
    }
  },

  /** 锁定：停同步、清内存密钥与 sessionStorage，回到解锁页 */
  lock(): void {
    sync.stop()
    resetForLock()
    setApiKeyMemory(null)
    writeStoredKey(null)
    setState({ phase: 'unlock', error: null, needsWipe: false })
  },

  /** 退出登录：同步停、清服务端凭据与本地明文 → 体验模式（数据已清除，不回登录页） */
  async logout(): Promise<void> {
    sync.stop()
    resetForLock()
    setApiKeyMemory(null)
    writeStoredKey(null)
    try {
      await db.wipeLocal()
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('[auth] wipe local failed', error)
    }
    pb.authStore.clear()
    setState({ phase: 'demo', email: '', error: null, needsWipe: false })
  },
}

/** syncEngine 的 401 处理：调用 logout */
sync.setLogoutHandler(() => {
  void actions.logout()
})

/** 读取并移除老版本遗留在 localStorage 的 API Key（只进内存，不再落盘） */
function useLegacyApiKey(): string | null {
  try {
    const legacy = localStorage.getItem('chat-demo:api-key')
    if (legacy !== null) {
      localStorage.removeItem('chat-demo:api-key')
      setApiKeyMemory(legacy)
      return legacy
    }
  } catch {
    // 存储不可用时跳过
  }
  return null
}
