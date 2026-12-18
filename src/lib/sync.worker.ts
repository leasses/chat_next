/// <reference lib="webworker" />
/**
 * 同步引擎的加解密与 diff Worker。
 *
 * 主线程只持有明文会话与 IndexedDB；加密、CRC、diff 全部在这里算，避免大会话卡 UI。
 * 主密钥（CryptoKey）由主线程 PBKDF2 派生后 postMessage 进来；CryptoKey 是结构化可克隆的，
 * 且保持不可导出 —— Worker 只能用它做派生/加解密，拿不到原始字节。
 *
 * 协议（request/response，靠 id 配对）：
 *   { id, op:'init',     masterKey }
 *   { id, op:'reset' }
 *   { id, op:'computeDiff', cid, plain (string, 已 serializeForSync), baseCipher? (Uint8Array) }
 *       -> { off, diffCipher: Uint8Array, newCipher: Uint8Array, newCrc, diffCrc }
 *   { id, op:'encrypt', cid, plain } -> { cipher, crc }
 *   { id, op:'decrypt', cid, cipher } -> { plain }
 */
import {
  crc32,
  decryptBytes,
  diffOffset,
  deriveConversationKey,
  encode,
  encryptBytes,
} from './streamcipher.js'

type Request =
  | { id: number; op: 'init'; masterKey: CryptoKey }
  | { id: number; op: 'reset' }
  | { id: number; op: 'computeDiff'; cid: string; plain: string; baseCipher?: Uint8Array }
  | { id: number; op: 'encrypt'; cid: string; plain: string }
  | { id: number; op: 'decrypt'; cid: string; cipher: Uint8Array }
  | { id: number; op: 'crc'; bytes: Uint8Array }

let masterKey: CryptoKey | null = null
const convKeys = new Map<string, CryptoKey>()

async function keyFor(cid: string): Promise<CryptoKey> {
  if (!masterKey) {
    throw new Error('worker: master key not set')
  }
  const cached = convKeys.get(cid)
  if (cached) {
    return cached
  }
  const key = await deriveConversationKey(masterKey, cid)
  convKeys.set(cid, key)
  return key
}

const ctx = self as unknown as DedicatedWorkerGlobalScope

ctx.onmessage = async (event: MessageEvent<Request>) => {
  const req = event.data
  try {
    switch (req.op) {
      case 'init': {
        masterKey = req.masterKey
        convKeys.clear()
        ctx.postMessage({ id: req.id, ok: true })
        return
      }
      case 'reset': {
        masterKey = null
        convKeys.clear()
        ctx.postMessage({ id: req.id, ok: true })
        return
      }
      case 'encrypt': {
        const key = await keyFor(req.cid)
        const cipher = await encryptBytes(key, encode(req.plain))
        ctx.postMessage({ id: req.id, ok: true, cipher, crc: crc32(cipher) }, [
          cipher.buffer as ArrayBuffer,
        ])
        return
      }
      case 'decrypt': {
        const key = await keyFor(req.cid)
        const plainBytes = await decryptBytes(key, req.cipher)
        const plain = new TextDecoder().decode(plainBytes)
        ctx.postMessage({ id: req.id, ok: true, plain, crc: crc32(req.cipher) })
        return
      }
      case 'crc': {
        // 校验下载到的密文与服务端记录 crc 是否一致（放在 Worker 里算，主线程不卡）
        ctx.postMessage({ id: req.id, ok: true, crc: crc32(req.bytes) })
        return
      }
      case 'computeDiff': {
        const key = await keyFor(req.cid)
        const newCipher = await encryptBytes(key, encode(req.plain))
        const newCrc = crc32(newCipher)
        const base = req.baseCipher && req.baseCipher.length > 0 ? req.baseCipher : null
        // 没有基线：首次上传整段密文（服务端 create 要求 off=0）
        if (!base) {
          ctx.postMessage(
            { id: req.id, ok: true, off: 0, diffCipher: newCipher, newCipher, newCrc, diffCrc: newCrc },
            [newCipher.buffer as ArrayBuffer]
          )
          return
        }
        const off = diffOffset(base, newCipher)
        // 密文与基线完全一致：只动了纯本地字段，不必上传
        if (off < 0) {
          ctx.postMessage({ id: req.id, ok: true, unchanged: true })
          return
        }
        // 增量上传：只发公共前缀之后的尾巴。
        // 服务端先校验 base_crc 与服务端当前密文一致（否则 409），
        // 再 concat(旧密文[0,off), diff)，结果恒等于新密文，
        // 因此多设备各自推送也不会错位——错位只可能发生在客户端本地拼接，
        // 而拉取一律整段下载，不做本地拼接。
        if (off === 0) {
          // 公共前缀为空：只能整段上传（diffCipher 与 newCipher 同一 buffer，只转移一次）
          ctx.postMessage(
            { id: req.id, ok: true, off: 0, diffCipher: newCipher, newCipher, newCrc, diffCrc: newCrc },
            [newCipher.buffer as ArrayBuffer]
          )
          return
        }
        const diffCipher = newCipher.slice(off)
        const diffCrc = crc32(diffCipher)
        ctx.postMessage(
          { id: req.id, ok: true, off, diffCipher, newCipher, newCrc, diffCrc },
          [diffCipher.buffer as ArrayBuffer, newCipher.buffer as ArrayBuffer]
        )
        return
      }
      default: {
        ctx.postMessage({ id: (req as { id: number }).id, ok: false, error: 'unknown op' })
      }
    }
  } catch (error) {
    ctx.postMessage({
      id: req.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
