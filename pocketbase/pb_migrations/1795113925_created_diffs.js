/// <reference path="../pb_data/types.d.ts" />
migrate((db) => {
  const collection = new Collection({
    "id": "qazpc2c8ihshbq4",
    "created": "2026-11-19 18:45:25.051Z",
    "updated": "2026-11-19 18:45:25.051Z",
    "name": "diffs",
    "type": "base",
    "system": false,
    "schema": [
      {
        "system": false,
        "id": "mnnzr9fl",
        "name": "user",
        "type": "relation",
        "required": true,
        "presentable": false,
        "unique": false,
        "options": {
          "collectionId": "_pb_users_auth_",
          "cascadeDelete": true,
          "minSelect": null,
          "maxSelect": 1,
          "displayFields": null
        }
      },
      {
        "system": false,
        "id": "gddih7au",
        "name": "cid",
        "type": "text",
        "required": true,
        "presentable": false,
        "unique": false,
        "options": {
          "min": 0,
          "max": 64,
          "pattern": ""
        }
      },
      {
        "system": false,
        "id": "l3su4sdd",
        "name": "ts",
        "type": "number",
        "required": true,
        "presentable": false,
        "unique": false,
        "options": {
          "min": 0,
          "max": 9999999999999,
          "noDecimal": false
        }
      },
      {
        "system": false,
        "id": "qrepq6td",
        "name": "off",
        "type": "number",
        "required": true,
        "presentable": false,
        "unique": false,
        "options": {
          "min": 0,
          "max": 999999999,
          "noDecimal": false
        }
      },
      {
        "system": false,
        "id": "7f4mgmc0",
        "name": "diff",
        "type": "text",
        "required": true,
        "presentable": false,
        "unique": false,
        "options": {
          "min": 0,
          "max": 5000000,
          "pattern": ""
        }
      },
      {
        "system": false,
        "id": "zwyspgms",
        "name": "crc",
        "type": "number",
        "required": true,
        "presentable": false,
        "unique": false,
        "options": {
          "min": 0,
          "max": 4294967295,
          "noDecimal": false
        }
      },
      {
        "system": false,
        "id": "fgikqxtq",
        "name": "len",
        "type": "number",
        "required": true,
        "presentable": false,
        "unique": false,
        "options": {
          "min": 0,
          "max": 999999999,
          "noDecimal": false
        }
      }
    ],
    "indexes": [
      "CREATE INDEX `idx_diffs_user_ts` ON `diffs` (\n  `user`,\n  `ts`\n)",
      "CREATE INDEX `idx_diffs_user_cid_ts` ON `diffs` (\n  `user`,\n  `cid`,\n  `ts`\n)"
    ],
    "listRule": "user = @request.auth.id",
    "viewRule": "user = @request.auth.id",
    "createRule": "user = @request.auth.id",
    "updateRule": "user = @request.auth.id",
    "deleteRule": "user = @request.auth.id",
    "options": {}
  });

  return Dao(db).saveCollection(collection);
}, (db) => {
  const dao = new Dao(db);
  const collection = dao.findCollectionByNameOrId("qazpc2c8ihshbq4");

  return dao.deleteCollection(collection);
})
