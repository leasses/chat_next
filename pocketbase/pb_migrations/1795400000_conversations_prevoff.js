/// <reference path="../pb_data/types.d.ts" />
/**
 * conversations 增加 prevoff 字段：服务端上一次更新时用的拼接偏移。
 *
 * 为什么需要它：
 *   服务端更新密文的方式是「旧密文[0,off) + 增量」，off 是新旧密文的分叉点。
 *   客户端下载时若只有本地基线，就得知道这个 off 才能把服务端文件还原出来：
 *     完整密文 = 本地基线[0,off) + 服务端[off,end)
 *   少了它，客户端只能整段下载（大会话 8MB/次）。
 *
 * 客户端拿到后会用记录里的 crc 校验拼接结果，对不上就整段重下，
 * 因此这个字段只是「让增量下载可行」的提示，填错也不会导致数据损坏。
 *
 * PB 的 Schema 在 goja 里不可直接迭代，按字段 id 删旧加新。
 */
migrate((db) => {
  const dao = new Dao(db)
  const conv = dao.findCollectionByNameOrId('conversations')

  conv.schema.removeField('cvprevoff')
  conv.schema.addField(new SchemaField({
    system: false, id: 'cvprevoff', name: 'prevoff', type: 'number',
    required: false, presentable: false, unique: false,
    options: { min: 0, max: 999999999, noDecimal: true },
  }))

  return dao.saveCollection(conv)
}, (db) => {
  const dao = new Dao(db)
  const conv = dao.findCollectionByNameOrId('conversations')

  conv.schema.removeField('cvprevoff')

  return dao.saveCollection(conv)
})
