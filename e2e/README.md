# 端到端测试（e2e）

用 Playwright 驱动真实浏览器，验证功能、多端同步、忘记密码清空重建、
设置面板、大会话性能与流量、边缘场景、体验模式。默认走本地 mock 网关
（`e2e/mockServer.mjs`），不消耗 DeepSeek 官方额度；可通过 `MOCK_API` 覆盖。

## 前置

1. PocketBase 已启动（默认 8092；端口冲突时可 `PB_URL=http://127.0.0.1:8090`），
   schema 由 `pocketbase/pb_migrations/` 自动应用
2. 前端已构建并部署：`npm run build && npm run deploy:copy`
3. `e2e/fixtures/deepseek_data-2026-12-18.zip`（真实导出归档：332 会话，
   最大 7.7MB / 690 条，用于导入性能与大会话同步测试）。**测试素材不入库**
   （见根 `.gitignore`），首次使用需将真实导出归档解压目录放到该路径

## 运行

```bash
npm run test:e2e          # 全部套件（自动起本地 mock 网关）
npm run test:e2e:chat     # 聊天功能（发送/换行/多会话/开关/附件/防重复）
npm run test:e2e:settings # 设置面板（主题/语言/音色/位置/通道/Key/账号/导入导出）
npm run test:e2e:forgot   # 忘记密码：入口/死代码检查/ResetDialog/清空重建/密文
npm run test:e2e:pwd      # 改密跨端：A 改密 → B 端反应/旧密码拒绝/重新激活/交错推送
npm run test:e2e:sync     # 双端实时/多轮/标题/冲突/大会话增量流量/删除/无明文
npm run test:e2e:edge     # 刷新免解锁/断网重连/轮询降级/自愈/三端冲突/限流
npm run test:e2e:monkey   # 40 轮随机操作风暴：稳定性与一致性
npm run test:e2e:demo     # 体验模式：免登录可用/本地数据/登录对账/退出回体验模式
```

未指定 `MOCK_API` 时自动启动本地 mock 网关（`e2e/mockServer.mjs`，端口 8099），
避免外部 mock 抖动/宕机污染回归结果。单独跑某套件可先 `node e2e/mockServer.mjs &`。

## 套件与用例

| 套件 | 用例 |
| --- | --- |
| chat | C1 首条消息渲染、C2 Enter 换行 vs Ctrl+Enter、C3 多会话切换、C4 思考开关、C5 附件上传、C6 防重复发送、C7 空输入禁用 |
| settings | G1 主题、G2 语言、G3 音色、G4 位置、G5 通道/协议/端点预览、G6 Key 掩码与密文上云、G7 改密/锁定/同步状态、G8 导出/导入 332 会话/删除全部 |
| forgot | F1 重置入口文案、F2 needsWipe 死代码检查、F3 ResetDialog 校验与执行（空码/确认词拦截）、F4 清空后重新登录同步、F5 密文无明文 |
| pwd | P0 共同会话上云、P1 A 改密（UI 路径）留在主界面/本地清空/服务端清空/不自动重推、P2 B **无需任何操作即被登出**（token 失效主动检测）+ 本地清空、P3 旧密码登录被拒（功能性判定）、P4 A 新建激活→B 新密码可见、P4c 打开已有本地会话与服务端对账（P9 回归）、P5 双端新密码交错推送收敛、P6 离线端重连检测登出+清空、P7 双开+B 断网：A 改密同步后 B 联网退出、P8 B 关闭后重开：旧密码登不进/新密码重登见新数据、P9 **同 cid 场景**：A 改密后以新密钥重推同一 cid，B 凭旧密钥打开同 cid 仍确定性登出（cid 一致不误判） |
| sync | S1 实时+懒加载、S2 多轮单记录、S3 标题同步、S4 冲突收敛、S5 大会话增量流量与延迟、S6 删除同步、S7 服务端无明文 |
| edge | E1 刷新免解锁、E2 新标签页需解锁、E3 断网补推、E4 SSE 降级轮询、E5 基线损坏自愈、E6 三端交错推送收敛、E7 长对话一致性、E8 验证码限流、E9 错误密码、E10 删除无残留 |
| monkey | 40 轮随机操作（发消息/开新会话/切换/重命名/设置/主题/刷新/锁屏）→ 无崩溃 + 内存/库/base 三方一致 + 服务端无明文 |
| demo | D1 打开即体验模式（横幅常驻、本地可用、**无需密钥无加密**）、D2 刷新免密码回体验模式、D3 云空登录体验数据原样保留＋首条消息上云、D4 云端同 cid 本地清空后懒加载云端版本、D5 退出回体验模式（本地已清） |

问题与细节见 [REPORT.md](./REPORT.md)。

## 参数（环境变量）

```bash
PB_URL=http://127.0.0.1:8092          # PocketBase 地址
PB_ADMIN_EMAIL=admin@chatnext.test    # 超管
PB_ADMIN_PASSWORD=Admin123456
MOCK_API=https://testai.3344775.xyz/  # 第三方网关 mock
MOCK_MODEL=test  MOCK_KEY=sk-test
```

## 说明

- 每个用例自建邮箱账号（`e2e-<套件>-<时间戳>@e2e.test`），互不影响
- 注册用固定验证码 `000000`（hash 与服务端 hook 算法一致），不依赖真实邮件
- 改密类套件的前提操作统一走 `serverChangePassword`（真实 PB 改密路径：tokenKey
  轮换 + hook 清空 conversations，与 UI 等价但无时序抖动）
- 报告以退出码体现：套件内有失败则非零；`run-all` 汇总各套件
- 大会话导入（332 会话）每次同步套件会执行一遍，耗时约数分钟
- `e2e/out/` 为截图输出目录（失败现场），不入库