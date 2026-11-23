# 端到端测试

用 Playwright 驱动真实浏览器，验证多端同步、增量上传、改密清空等流程。

## 前置

1. PocketBase 已启动并完成集合初始化（`start.bat` 或 `pocketbase serve`）
2. 前端已构建并复制到 `pb_public`（`npm run build && npm run deploy:copy`）
3. 安装浏览器：`npx playwright install chromium`
4. 超管密码默认为脚本里写死的 `admin123456`（仅本地开发用；生产请改）

## 当前用例（新的 file-cipher + diff 拼接模型）

| 脚本 | 命令 | 验证 |
| --- | --- | --- |
| `smoke.mjs` | `npm run test:smoke` | 注册即进主界面；首发 POST（off=0 全量密文）；第二条消息 PATCH 增量拼接（size 变大、同一记录）；服务端 cipher 为文件字段且不含明文 |
| `multi.mjs` | `npm run test:multi` | A 发消息 → B 登录同账号能看到会话标题与消息正文（摘要合并 + pullOne 懒加载） |
| `pwd.mjs` | `npm run test:pwd` | 改密 → 服务端清空该用户 conversations；旧 token auth-refresh 401；本机明文保留 |

```bash
npm run test:smoke
npm run test:multi
npm run test:pwd
```

## legacy/ 目录

`legacy/` 下是**旧同步模型**（独立 `diffs` 集合 + text cipher + `crypto_salt` 探针）时代的用例，
已不适用于当前实现，仅作历史参考保留，请勿运行。

## 说明

- 每个用例自建账号（通过 `verifications` 集合直接插入验证码），互不影响
- 会向数据库写入测试数据，请勿在正式环境运行
- 用例内 mock 了 `api.deepseek.com` 的响应，不产生真实 API 调用
