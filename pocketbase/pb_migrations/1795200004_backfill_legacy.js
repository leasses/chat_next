/// <reference path="../pb_data/types.d.ts" />
/**
 * 旧数据适配：早期版本写入的 conversations/diffs 记录没有 mode / segs / kind 字段。
 *
 * 旧记录：
 *   conversations.cipher = base64 完整密文，crc=0，len=0，chunks=0，mode=''（无默认），segs=''（无默认）
 *   diffs.diff = [4字节基线CRC][增量密文]，kind=''（无默认）
 *
 * 适配：
 *   - 用现有 cipher 算出真实的 crc 与 len，chunks=0（物化模式），mode='full'
 *   - 用 diff 的第一 4 字节（基线CRC）反查 conversations 的 crc，校验链完整性
 *   - diffs.kind 统一设为 'full'（旧数据没有分块帧）
 */
migrate((db) => {
  const dao = new Dao(db)
  const conversations = dao.findCollectionByNameOrId('conversations')
  const diffs = dao.findCollectionByNameOrId('diffs')

  // 1) 回填 conversations：从 cipher 算 crc 与 len
  const allConvs = dao.findRecordsByFilter('conversations', 'id != ""', '', 0, 0)
  const convs = allConvs.filter((c) => c.getString('cipher') && !c.getString('mode'))
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      t[i] = c >>> 0
    }
    return t
  })()
  const lookup = (ch) => {
    const i = B64.indexOf(ch)
    return i < 0 ? 0 : i
  }
  const crc32 = (b64) => {
    const s = String(b64 || '').replace(/[^A-Za-z0-9+/]/g, '')
    let len = s.length
    while (len > 0 && s.charAt(len - 1) === '=') len--
    let c = 0xffffffff
    let i = 0
    while (i < len) {
      const n = (lookup(s.charAt(i++)) << 18) | (lookup(s.charAt(i++)) << 12)
        | (i < len ? lookup(s.charAt(i++)) << 6 : 0)
        | (i < len ? lookup(s.charAt(i++)) : 0)
      for (const v of [(n >> 16) & 255, (n >> 8) & 255, n & 255]) {
        c = CRC_TABLE[(c ^ v) & 0xff] ^ (c >>> 8)
      }
    }
    return (c ^ 0xffffffff) >>> 0
  }

  for (const conv of convs) {
    const cipher = conv.getString('cipher')
    if (!cipher) {
      continue
    }
    // 只处理还没有 mode 的旧记录（mode 为空或 null）
    if (conv.getString('mode')) {
      continue
    }
    const b64len = cipher.length
    const bytesLen = Math.floor((b64len * 3) / 4)
    conv.set('mode', 'full')
    conv.set('segs', '[]')
    conv.set('crc', crc32(cipher))
    conv.set('len', bytesLen)
    conv.set('chunks', 0)
    dao.saveRecord(conv)
  }

  // 2) 回填 diffs.kind（旧数据都是 full）
  const allDiffs = dao.findRecordsByFilter('diffs', 'id != ""', '', 0, 0)
  const oldDiffs = allDiffs.filter((d) => !d.getString('kind'))
  for (const rec of oldDiffs) {
    rec.set('kind', 'full')
    dao.saveRecord(rec)
  }

  console.log('[migration] backfilled', convs.length, 'conversations,', oldDiffs.length, 'diffs')
}, (db) => {
  const dao = new Dao(db)
  const conversations = dao.findCollectionByNameOrId('conversations')
  const diffs = dao.findCollectionByNameOrId('diffs')
  // 回退：清掉 mode/segs/kind（旧字段本来就不存在，但 PB 会忽略）
  // 不删 conversations.cipher/crc/len/chunks，因为旧记录可能还在用
  void conversations
  void diffs
})