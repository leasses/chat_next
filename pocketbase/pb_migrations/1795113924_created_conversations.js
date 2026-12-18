/// <reference path="../pb_data/types.d.ts" />
migrate((db) => {
  const collection = new Collection({
    "id": "zec2sw930sk45cz",
    "created": "2026-11-19 18:45:24.709Z",
    "updated": "2026-11-19 18:45:24.709Z",
    "name": "conversations",
    "type": "base",
    "system": false,
    "schema": [
      {
        "system": false,
        "id": "gkrzqmli",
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
        "id": "zy9jqstm",
        "name": "conversation_id",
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
        "id": "5tcs1y1g",
        "name": "rev",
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
        "id": "0gp1xpfu",
        "name": "cipher",
        "type": "text",
        "required": true,
        "presentable": false,
        "unique": false,
        "options": {
          "min": 0,
          "max": 1000000,
          "pattern": ""
        }
      }
    ],
    "indexes": [
      "CREATE INDEX `idx_conv_user_rev` ON `conversations` (\n  `user`,\n  `rev`\n)",
      "CREATE UNIQUE INDEX `idx_conv_user_cid` ON `conversations` (\n  `user`,\n  `conversation_id`\n)"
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
  const collection = dao.findCollectionByNameOrId("zec2sw930sk45cz");

  return dao.deleteCollection(collection);
})
