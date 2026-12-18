/// <reference path="../pb_data/types.d.ts" />
/**
 * 大会话分块同步：conversations.cipher 必须是可选的。
 *
 * 原来的设计里 cipher 是 required 且上限 1000000 字符 —— 5.7MB 的导对话
 * base64 之后 7.5MB，一次装不下，服务端直接拒收，客户端也永远推不上去。
 *
 * 分块方案里「首块」也可能为空（刚建占位、或整段还没拼完），
 * 所以这里把 required 去掉，内容只由 sync.pb.js / commit.pb.js 校验。
 */
migrate((db) => {
  const dao = new Dao(db)
  const conv = dao.findCollectionByNameOrId('zec2sw930sk45cz')
  const field = conv.schema.getFieldByName('cipher')
  if (field) {
    field.required = false
  }
  return dao.saveCollection(conv)
}, (db) => {
  const dao = new Dao(db)
  const conv = dao.findCollectionByNameOrId('zec2sw930sk45cz')
  const field = conv.schema.getFieldByName('cipher')
  if (field) {
    field.required = true
  }
  return dao.saveCollection(conv)
})
