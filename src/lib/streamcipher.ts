/**
 * 流式加密内核：密文可按 byte offset 增量传输。
 *
 * 性质：
 *   同一对话、同一 offset 的明文字节，加密后密文恒等；
 *   尾部追加消息时前面密文不变，因此服务端只需 concat(prefix, diff) 就能重建完整密文。
 *
 * 实现：keystream = HMAC-SHA256(K, blockIndex)，K 为本对话派生密钥。
 *   - 纯函数：字节 i 的密钥流只由 (K, i / 32) 决定 → 同 offset 同密文性质成立；
 *   - 已知明文只能泄露「那一段位置」的密钥流，推不出 K；
 *   - 确定性流式（等价于固定 nonce 的 ChaCha20 / AES-CTR），满足服务端拼接前提。
 */

const BLOCK = 32
/** 一个 HMAC 块展开 32 字节；批处理一次算 64 块（2KB），减少 await 次数 */
const BATCH = 64

/** 每个对话的派生密钥：从主密钥材料 HMAC 派生，做到对话间域分离 */
export async function deriveConversationKey(
  master: CryptoKey,
  cid: string
): Promise<CryptoKey> {
  const nonce = new Uint8Array(12)
  new TextEncoder().encodeInto('chat-demo-key-v1:' + cid.slice(0, 8), nonce)
  const material = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce },
    master,
    new TextEncoder().encode(cid)
  )
  return crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
}

/** 生成 [offset, offset + length) 区间的密钥流 */
async function keystream(key: CryptoKey, offset: number, length: number): Promise<Uint8Array> {
  const startBlock = Math.floor(offset / BLOCK)
  const endBlock = Math.ceil((offset + length) / BLOCK)
  const blocks = endBlock - startBlock
  const out = new Uint8Array(blocks * BLOCK)
  const counter = new Uint8Array(8)

  for (let base = 0; base < blocks; base += BATCH) {
    const count = Math.min(BATCH, blocks - base)
    const parts: Promise<ArrayBuffer>[] = []
    for (let i = 0; i < count; i++) {
      const view = new DataView(counter.buffer)
      view.setUint32(0, Math.floor((startBlock + base + i) / 0x100000000))
      view.setUint32(4, (startBlock + base + i) >>> 0)
      parts.push(crypto.subtle.sign('HMAC', key, counter))
    }
    const results = await Promise.all(parts)
    for (let i = 0; i < count; i++) {
      out.set(new Uint8Array(results[i]), (base + i) * BLOCK)
    }
  }
  const shift = offset - startBlock * BLOCK
  return out.slice(shift, shift + length)
}

/** XOR 加密全文（= 解密，对称） */
export async function encryptBytes(key: CryptoKey, plain: Uint8Array): Promise<Uint8Array> {
  const ks = await keystream(key, 0, plain.length)
  const out = new Uint8Array(plain.length)
  for (let i = 0; i < plain.length; i++) {
    out[i] = plain[i] ^ ks[i]
  }
  return out
}

export async function decryptBytes(key: CryptoKey, cipher: Uint8Array): Promise<Uint8Array> {
  return encryptBytes(key, cipher)
}

// ---------- 编解码 ----------

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export const encode = (text: string): Uint8Array => encoder.encode(text)
export const decode = (bytes: Uint8Array): string => decoder.decode(bytes)

/** 二进制 → base64（分块处理，避免大数组触发参数长度上限） */
export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + step)))
  }
  return btoa(binary)
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

// ---------- CRC32 ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

/** 标准 CRC32（IEEE）；用于检测同步/传输错误，不承担抗篡改职责 */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/**
 * 比较新旧密文，返回增量起点 offset（一定落在 BLOCK 边界）。完全相同时返回 -1。
 *
 * 必须向下对齐到 BLOCK：密文按 32 字节块派生密钥流，而其它设备本地 base 的长度
 * 未必等于本次差异点（例如多拉过一段）。若 off 落在块中间，服务端
 * concat(old[0,off), diff) 就切在别人的块中间，对端拿到的前缀与新增段
 * 密钥流错位，解密出乱码。向下对齐总是安全的：多发的字节重新加密后与旧密文完全相同。
 */
export function diffOffset(previous: Uint8Array, next: Uint8Array): number {
  const limit = Math.min(previous.length, next.length)
  let i = 0
  while (i + 8 <= limit) {
    if (
      previous[i] !== next[i] ||
      previous[i + 1] !== next[i + 1] ||
      previous[i + 2] !== next[i + 2] ||
      previous[i + 3] !== next[i + 3] ||
      previous[i + 4] !== next[i + 4] ||
      previous[i + 5] !== next[i + 5] ||
      previous[i + 6] !== next[i + 6] ||
      previous[i + 7] !== next[i + 7]
    ) {
      break
    }
    i += 8
  }
  while (i < limit && previous[i] === next[i]) {
    i += 1
  }
  if (i === previous.length && previous.length === next.length) {
    return -1
  }
  // 向下对齐到块边界：多发的整块重新加密后与旧密文完全一致
  return i - (i % BLOCK)
}

// ---------- 增量友好的序列化 ----------

/**
 * 会话对象里 messages 通常在中段，追加一条消息会让其后字段整体位移，diff 从中间开始。
 * 这里把 messages 挪到序列化结果的最末尾，使「尾部追加消息」= 前缀完全不变。
 * 字段按「稳定 → 易变」排：rest（id/createdAt…）、messages、title+updatedAt。
 */
export function serializeForSync(value: Record<string, unknown>): string {
  const { messages, updatedAt, title, ...rest } = value as {
    messages?: unknown[]
    updatedAt?: number
    title?: string
  } & Record<string, unknown>
  if (!Array.isArray(messages)) {
    return JSON.stringify(value)
  }
  // latestReminder 是本轮请求的临时快照（含发起设备的时间与地区），
  // 每轮都会被改写。它若参与同步，密文每轮全长变化，增量形同全量，
  // 且对端会因 base 前缀与实际内容错位而解密失败，因此同步时剔除。
  const normalized = messages.map((message) => {
    if (!message || typeof message !== 'object') {
      return message
    }
    const keep = { ...(message as Record<string, unknown>) }
    delete keep.latestReminder
    return keep
  })
  const head = JSON.stringify(rest)
  const body = head.slice(0, -1)
  const separator = body.length > 1 ? ',' : ''
  const tailParts: string[] = []
  if (typeof title === 'string') {
    tailParts.push('"title":' + JSON.stringify(title))
  }
  if (typeof updatedAt === 'number') {
    tailParts.push('"updatedAt":' + updatedAt)
  }
  const tail = tailParts.length > 0 ? ',' + tailParts.join(',') : ''
  return body + separator + '"messages":' + JSON.stringify(normalized) + tail + '}'
}

export const deserializeForSync = <T>(text: string): T => JSON.parse(text) as T
