/// <reference path="../pb_data/types.d.ts" />
/**
 * 修正 conversations 字段约束：
 *   - title：text max:0 被当成「最多 0 字符」，改为 200
 *   - crc/size/cipher：去掉 required。客户端只发 diff_cipher 等自定义字段，
 *     真正的必填由 create/update hook 校验并落值；schema 层 required 会让
 *     请求在 hook 之前就被校验拒绝。
 *
 * 用新字段 id（relax 后缀）删旧加新，避免 PB 按 id 去重忽略 required 变更。
 */
migrate((db) => {
  const dao = new Dao(db)
  const conv = dao.findCollectionByNameOrId('conversations')

  conv.schema.removeField('cvtitle01')
  conv.schema.addField(new SchemaField({
    system: false, id: 'cvtitle01', name: 'title', type: 'text',
    required: false, presentable: false, unique: false,
    options: { min: 0, max: 200, pattern: '' },
  }))

  conv.schema.removeField('cvcrc001')
  conv.schema.addField(new SchemaField({
    system: false, id: 'cvcrc001r', name: 'crc', type: 'number',
    required: false, presentable: false, unique: false,
    options: { min: 0, max: 4294967295, noDecimal: true },
  }))

  conv.schema.removeField('cvsize001')
  conv.schema.addField(new SchemaField({
    system: false, id: 'cvsize001r', name: 'size', type: 'number',
    required: false, presentable: false, unique: false,
    options: { min: 0, max: 999999999, noDecimal: true },
  }))

  conv.schema.removeField('cvcipher1')
  conv.schema.addField(new SchemaField({
    system: false, id: 'cvcipher1r', name: 'cipher', type: 'file',
    required: false, presentable: false, unique: false,
    options: { maxSelect: 1, maxSize: 0, mimeTypes: [], thumbs: [], protected: false },
  }))

  return dao.saveCollection(conv)
}, (db) => {
  const dao = new Dao(db)
  const conv = dao.findCollectionByNameOrId('conversations')

  conv.schema.removeField('cvtitle01')
  conv.schema.addField(new SchemaField({
    system: false, id: 'cvtitle01', name: 'title', type: 'text',
    required: false, presentable: false, unique: false,
    options: { min: 0, max: 0, pattern: '' },
  }))

  conv.schema.removeField('cvcrc001r')
  conv.schema.addField(new SchemaField({
    system: false, id: 'cvcrc001', name: 'crc', type: 'number',
    required: true, presentable: false, unique: false,
    options: { min: 0, max: 4294967295, noDecimal: true },
  }))

  conv.schema.removeField('cvsize001r')
  conv.schema.addField(new SchemaField({
    system: false, id: 'cvsize001', name: 'size', type: 'number',
    required: true, presentable: false, unique: false,
    options: { min: 0, max: 999999999, noDecimal: true },
  }))

  conv.schema.removeField('cvcipher1r')
  conv.schema.addField(new SchemaField({
    system: false, id: 'cvcipher1', name: 'cipher', type: 'file',
    required: true, presentable: false, unique: false,
    options: { maxSelect: 1, maxSize: 0, mimeTypes: [], thumbs: [], protected: false },
  }))

  return dao.saveCollection(conv)
})
