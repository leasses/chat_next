/// <reference path="../pb_data/types.d.ts" />
/**
 * 大会话的分块同步。
 *
 * conversations.cipher 是文本字段，上限一百万字符（base64 之后约 750KB 密文）。
 * 5.7MB 的导对话 base64 之后 7.5MB，一次装不下 —— 服务端直接拒收，
 * 客户端也永远推不上去。
 *
 * 分块模式（mode='chunk'）下服务端**不保存密文**：
 *   mode   'full'（默认，物化模式）/ 'chunk'（分块模式）
 *   len    整段密文的字节长度
 *   crc    整段密文的 CRC32
 *   chunks 分块数量
 *   segs   JSON 数组 [[off, 前缀CRC32], ...]：每个分块起点的偏移与该处的前缀 CRC32
 *
 * segs 让服务端能校验「客户端声称的基线」：
 * 客户端上传某一块时带上「该块起点处整段密文的 CRC32」，
 * 服务端在 segs 里找到同偏移的条目核对 —— 对不上就是过期基线，409。
 *
 * diffs 表新增 kind 字段区分两种载荷：
 *   'full'  [4 字节 基线 CRC32] + [增量密文]：在服务端物化的整段密文上做替换
 *   'chunk' [4 字节 起点前缀 CRC32] + [该块的密文]：只追加，不物化
 */
migrate((db) => {
  const dao = new Dao(db)

  const conv = dao.findCollectionByNameOrId('zec2sw930sk45cz')
  conv.schema.addField(new SchemaField({
    system: false,
    id: 'cvmode01',
    name: 'mode',
    type: 'text',
    required: false,
    presentable: false,
    options: { min: 0, max: 16, pattern: '' },
  }))
  conv.schema.addField(new SchemaField({
    system: false,
    id: 'cvsegs01',
    name: 'segs',
    type: 'text',
    required: false,
    presentable: false,
    options: { min: 0, max: 2000000, pattern: '' },
  }))
  dao.saveCollection(conv)

  const diffs = dao.findCollectionByNameOrId('qazpc2c8ihshbq4')
  diffs.schema.addField(new SchemaField({
    system: false,
    id: 'dfkind01',
    name: 'kind',
    type: 'text',
    required: false,
    presentable: false,
    options: { min: 0, max: 16, pattern: '' },
  }))
  return dao.saveCollection(diffs)
}, (db) => {
  const dao = new Dao(db)
  const conv = dao.findCollectionByNameOrId('zec2sw930sk45cz')
  conv.schema.removeField('mode')
  conv.schema.removeField('segs')
  dao.saveCollection(conv)
  const diffs = dao.findCollectionByNameOrId('qazpc2c8ihshbq4')
  diffs.schema.removeField('kind')
  return dao.saveCollection(diffs)
})
