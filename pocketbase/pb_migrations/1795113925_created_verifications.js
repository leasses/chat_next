/// <reference path="../pb_data/types.d.ts" />
migrate((db) => {
  const collection = new Collection({
    "id": "a5u3btb1pnynw4o",
    "created": "2026-11-19 18:45:25.251Z",
    "updated": "2026-11-19 18:45:25.251Z",
    "name": "verifications",
    "type": "base",
    "system": false,
    "schema": [
      {
        "system": false,
        "id": "2bmzyxnp",
        "name": "email",
        "type": "text",
        "required": true,
        "presentable": false,
        "unique": false,
        "options": {
          "min": 0,
          "max": 255,
          "pattern": ""
        }
      },
      {
        "system": false,
        "id": "fepxjz3r",
        "name": "code_hash",
        "type": "text",
        "required": true,
        "presentable": false,
        "unique": false,
        "options": {
          "min": 0,
          "max": 128,
          "pattern": ""
        }
      },
      {
        "system": false,
        "id": "h0qidlso",
        "name": "expires",
        "type": "date",
        "required": true,
        "presentable": false,
        "unique": false,
        "options": {
          "min": "",
          "max": ""
        }
      },
      {
        "system": false,
        "id": "hxi58fte",
        "name": "used",
        "type": "bool",
        "required": false,
        "presentable": false,
        "unique": false,
        "options": {}
      },
      {
        "system": false,
        "id": "xegzvfnw",
        "name": "ip",
        "type": "text",
        "required": false,
        "presentable": false,
        "unique": false,
        "options": {
          "min": 0,
          "max": 64,
          "pattern": ""
        }
      }
    ],
    "indexes": [
      "CREATE INDEX `idx_verifications_email` ON `verifications` (\n  `email`,\n  `created`\n)",
      "CREATE INDEX `idx_verifications_ip` ON `verifications` (\n  `ip`,\n  `created`\n)"
    ],
    "listRule": null,
    "viewRule": null,
    "createRule": null,
    "updateRule": null,
    "deleteRule": null,
    "options": {}
  });

  return Dao(db).saveCollection(collection);
}, (db) => {
  const dao = new Dao(db);
  const collection = dao.findCollectionByNameOrId("a5u3btb1pnynw4o");

  return dao.deleteCollection(collection);
})
