/**
 * 同步 Worker 的主线程 RPC 封装。
 *
 * 用一个常驻 Worker 承载加解密与 diff 计算；请求按自增 id 配对，
 * 每个 op 返回一条 Promise。Worker 崩溃或不可用时抛错，由同步引擎降级处理。
 */

type Pending = {
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
}

let worker: Worker | null = null
let seq = 0
const pending = new Map<number, Pending>()

const ensureWorker = (): Worker => {
  if (worker) {
    return worker
  }
  worker = new Worker(new URL('./sync.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (event: MessageEvent<{ id: number; ok: boolean; error?: string }>) => {
    const payload = event.data as { id: number; ok: boolean; error?: string } & Record<string, unknown>
    const { id, ok, error } = payload
    const entry = pending.get(id)
    if (!entry) {
      return
    }
    pending.delete(id)
    if (ok) {
      const { id: _id, ok: _ok, error: _error, ...rest } = payload
      void _id
      void _ok
      void _error
      entry.resolve(rest)
    } else {
      entry.reject(new Error(error ?? 'sync worker error'))
    }
  }
  worker.onerror = (event) => {
    const err = new Error(event.message || 'sync worker crashed')
    for (const entry of pending.values()) {
      entry.reject(err)
    }
    pending.clear()
    worker?.terminate()
    worker = null
  }
  return worker
}

const call = <T>(message: Record<string, unknown>, transfer?: Transferable[]): Promise<T> => {
  const w = ensureWorker()
  const id = ++seq
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
    w.postMessage({ id, ...message }, transfer ?? [])
  })
}

/** 启动 Worker 并注入主密钥（CryptoKey 结构化克隆，保持不可导出） */
export const initWorker = (masterKey: CryptoKey): Promise<void> =>
  call<{ ok: boolean }>({ op: 'init', masterKey }).then(() => undefined)

/** 清空 Worker 内的密钥 */
export const resetWorker = (): Promise<void> =>
  worker ? call<{ ok: boolean }>({ op: 'reset' }).then(() => undefined) : Promise.resolve()

export type DiffResult = {
  /** 密文与服务端基线完全一致时 true（只动了 UI 状态），此时应跳过上传 */
  unchanged?: boolean
  off: number
  diffCipher: Uint8Array
  newCipher: Uint8Array
  newCrc: number
  diffCrc: number
}

/** 算完整密文 + 与基线比较得到 diff（每次实算，无快路径） */
export const computeDiff = (
  cid: string,
  plain: string,
  baseCipher?: Uint8Array
): Promise<DiffResult> => {
  // 复制一份再转移：base 是 IndexedDB 里的基线，transfer 会 detach 原 buffer，
  // 导致后续读取 base.cipher.length 变成 0。
  const copy = baseCipher ? baseCipher.slice() : undefined
  return call<DiffResult>(
    { op: 'computeDiff', cid, plain, baseCipher: copy },
    copy ? [copy.buffer as ArrayBuffer] : undefined
  )
}

/** 只加密（首次推送 / 无基线） */
export const encryptPlain = (cid: string, plain: string): Promise<{ cipher: Uint8Array; crc: number }> =>
  call<{ cipher: Uint8Array; crc: number }>({ op: 'encrypt', cid, plain })

/** 解密整段密文 → 明文 JSON 字符串（同时回传密文 crc，供调用方与服务端记录核对） */
export const decryptCipher = (cid: string, cipher: Uint8Array): Promise<{ plain: string; crc: number }> => {
  // 同样复制再转移，避免 detach 调用方的密文（例如 base.cipher）
  const copy = cipher.slice()
  return call<{ plain: string; crc: number }>({ op: 'decrypt', cid, cipher: copy }, [
    copy.buffer as ArrayBuffer,
  ])
}

/** 只算 crc32（Worker 线程里算，主线程不卡） */
export const cipherCrc = (bytes: Uint8Array): Promise<{ crc: number }> => {
  const copy = bytes.slice()
  return call<{ crc: number }>({ op: 'crc', bytes: copy }, [copy.buffer as ArrayBuffer])
}
