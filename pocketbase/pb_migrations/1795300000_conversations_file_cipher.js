/// <reference path="../pb_data/types.d.ts" />
/**
 * 同步引擎重构：conversations 从「整段 base64 密文 + rev + 独立 diffs 表」改为
 * 「cipher 文件字段 + crc/size/title/updated + 服务端按 diff 增量拼接」。
 *
 * 为什么 drop + recreate 而不是原地改字段：
 *   - 旧表已有 chunk_sync 时代加的 crc/len/chunks/mode/segs 列，原地删字段再
 *     新增同名 crc 会撞 "duplicate column name"；cipher 从 text 改 file 又要重建表。
 *   - 这是开发环境、且是破坏式 schema 变更，直接重建最干净。
 *
 * 新表字段：
 *   user    relation → users（所有者，cascadeDelete）
 *   cid     text     业务标识，仅 filter，不建唯一索引
 *   cipher  file     完整密文（二进制存 pb_data/storage）
 *   crc     number   完整密文 CRC32
 *   size    number   完整密文字节数
 *   title   text     会话标题（从 diff 同步）
 *   updated autodate（PB base 集合自带，无需显式建）
 *
 * API 规则统一：@request.auth.id != "" && user = @request.auth.id
 *
 * diffs 集合在新模型里不再使用（增量由 conversations create/update hook 直接拼接），
 * 但保留集合不删，避免影响历史备份脚本；客户端不再写入。
 */
migrate((db) => {
  const dao = new Dao(db)

  // 删旧表（含所有旧记录与密文文件）。开发环境、破坏式变更，刻意重建。
  const old = dao.findCollectionByNameOrId('conversations')
  dao.deleteCollection(old)

  const collection = new Collection({
    id: 'c0nvrmy4s3nc0n1',
    created: '2026-11-23 12:00:00.000Z',
    updated: '2026-11-23 12:00:00.000Z',
    name: 'conversations',
    type: 'base',
    system: false,
    schema: [
      {
        system: false,
        id: 'cvusr0001',
        name: 'user',
        type: 'relation',
        required: true,
        presentable: false,
        unique: false,
        options: {
          collectionId: '_pb_users_auth_',
          cascadeDelete: true,
          minSelect: null,
          maxSelect: 1,
          displayFields: null,
        },
      },
      {
        system: false,
        id: 'cvcid001',
        name: 'cid',
        type: 'text',
        required: true,
        presentable: false,
        unique: false,
        options: { min: 0, max: 64, pattern: '' },
      },
      {
        system: false,
        id: 'cvcrc001',
        name: 'crc',
        type: 'number',
        required: false,
        presentable: false,
        unique: false,
        options: { min: 0, max: 4294967295, noDecimal: true },
      },
      {
        system: false,
        id: 'cvsize001',
        name: 'size',
        type: 'number',
        required: false,
        presentable: false,
        unique: false,
        options: { min: 0, max: 999999999, noDecimal: true },
      },
      {
        system: false,
        id: 'cvtitle01',
        name: 'title',
        type: 'text',
        required: false,
        presentable: false,
        unique: false,
        options: { min: 0, max: 200, pattern: '' },
      },
      {
        system: false,
        id: 'cvcipher1',
        name: 'cipher',
        type: 'file',
        required: false,
        presentable: false,
        unique: false,
        options: { maxSelect: 1, maxSize: 0, mimeTypes: [], thumbs: [], protected: false },
      },
    ],
    indexes: [
      'CREATE INDEX `idx_conv_user_cid` ON `conversations` (`user`, `cid`)',
    ],
    listRule: '@request.auth.id != "" && user = @request.auth.id',
    viewRule: '@request.auth.id != "" && user = @request.auth.id',
    createRule: '@request.auth.id != "" && user = @request.auth.id',
    updateRule: '@request.auth.id != "" && user = @request.auth.id',
    deleteRule: '@request.auth.id != "" && user = @request.auth.id',
    options: {},
  })

  return dao.saveCollection(collection)
}, (db) => {
  const dao = new Dao(db)
  const old = dao.findCollectionByNameOrId('conversations')
  dao.deleteCollection(old)

  // 回退到旧 schema（conversation_id + rev + text cipher + 唯一索引）
  const collection = new Collection({
    id: 'zec2sw930sk45cz',
    created: '2026-11-19 18:45:24.709Z',
    updated: '2026-11-19 18:45:24.709Z',
    name: 'conversations',
    type: 'base',
    system: false,
    schema: [
      {
        system: false, id: 'gkrzqmli', name: 'user', type: 'relation',
        required: true, presentable: false, unique: false,
        options: { collectionId: '_pb_users_auth_', cascadeDelete: true, minSelect: null, maxSelect: 1, displayFields: null },
      },
      {
        system: false, id: 'zy9jqstm', name: 'conversation_id', type: 'text',
        required: true, presentable: false, unique: false,
        options: { min: 0, max: 64, pattern: '' },
      },
      {
        system: false, id: '5tcs1y1g', name: 'rev', type: 'number',
        required: true, presentable: false, unique: false,
        options: { min: 0, max: 9999999999999, noDecimal: false },
      },
      {
        system: false, id: '0gp1xpfu', name: 'cipher', type: 'text',
        required: true, presentable: false, unique: false,
        options: { min: 0, max: 1000000, pattern: '' },
      },
    ],
    indexes: [
      'CREATE INDEX `idx_conv_user_rev` ON `conversations` (`user`, `rev`)',
      'CREATE UNIQUE INDEX `idx_conv_user_cid` ON `conversations` (`user`, `conversation_id`)',
    ],
    listRule: 'user = @request.auth.id',
    viewRule: 'user = @request.auth.id',
    createRule: 'user = @request.auth.id',
    updateRule: 'user = @request.auth.id',
    deleteRule: 'user = @request.auth.id',
    options: {},
  })

  return dao.saveCollection(collection)
})
