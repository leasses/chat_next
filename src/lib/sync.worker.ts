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
        ctx.postMessage({ id: req.id, ok: true, plain })
        return
      }
      case 'computeDiff': {
        const key = await keyFor(req.cid)
        const newCipher = await encryptBytes(key, encode(req.plain))
        const newCrc = crc32(newCipher)
        const base = req.baseCipher && req.baseCipher.length > 0 ? req.baseCipher : null
        const off = base ? diffOffset(base, newCipher) : 0
        // off === -1 表示密文未变（例如只动了 UI 状态），沿用整段作为 diff 以满足 newCrc 校验
        const start = off < 0 ? 0 : off
        const diffCipher = newCipher.slice(start)
        const diffCrc = crc32(diffCipher)
        ctx.postMessage(
          { id: req.id, ok: true, off: start, diffCipher, newCipher, newCrc, diffCrc },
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
