/// <reference path="../pb_data/types.d.ts" />
/**
 * 大会话分块同步所需的字段。
 *
 * conversations.cipher 是文本字段，上限 1000000 字符（base64 后约 750KB 密文）。
 * 与其把上限放大到几十 MB（单次请求体巨大、首屏也变慢），
 * 不如让服务端只物化「首块」，其余部分留在 diffs 链上：
 *   crc    —— 当前物化密文的 CRC32（客户端据此判断能否直接接增量）
 *   len    —— 当前物化密文的字节长度
 *   chunks —— 物化密文被切成几块（>1 表示首块存 cipher，其余在 diffs 链上）
 *
 * diffs.off 的上限也从 999999999 提到 9 位不够用的量级（保持不变即可，
 * 3MB 一块、7.5MB 的密文也不会超过），但 diff 字段容量足够装下 3MB 的块。
 */
migrate((db) => {
  const dao = new Dao(db)
  const conv = dao.findCollectionByNameOrId('zec2sw930sk45cz')

  conv.schema.addField(new SchemaField({
    system: false,
    id: 'cvcrct01',
    name: 'crc',
    type: 'number',
    required: false,
    presentable: false,
    options: { min: 0, max: 4294967295, noDecimal: false },
  }))
  conv.schema.addField(new SchemaField({
    system: false,
    id: 'cvlen001',
    name: 'len',
    type: 'number',
    required: false,
    presentable: false,
    options: { min: 0, max: 999999999, noDecimal: false },
  }))
  conv.schema.addField(new SchemaField({
    system: false,
    id: 'cvchnk01',
    name: 'chunks',
    type: 'number',
    required: false,
    presentable: false,
    options: { min: 0, max: 100000, noDecimal: false },
  }))

  // 分块按 (user, cid) 串成一条链，需要一个联合索引
  const diffs = dao.findCollectionByNameOrId('qazpc2c8ihshbq4')
  const index = 'CREATE INDEX `idx_diffs_user_cid_off` ON `diffs` (\n  `user`,\n  `cid`,\n  `off`\n)'
  const existing = diffs.indexes || []
  if (existing.indexOf(index) < 0) {
    diffs.indexes = existing.concat([index])
  }

  dao.saveCollection(conv)
  return dao.saveCollection(diffs)
}, (db) => {
  const dao = new Dao(db)
  const conv = dao.findCollectionByNameOrId('zec2sw930sk45cz')
  conv.schema.removeField('crc')
  conv.schema.removeField('len')
  conv.schema.removeField('chunks')
  return dao.saveCollection(conv)
})