# ChatNext

自托管的多端同步 AI 对话前端。聊天记录与 API Key 在浏览器内加密后同步，服务器只保存密文。

基于 [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo) 改造，保留原有的流式对话、Markdown 渲染、分支对话、附件等能力，替换了存储层并加入了账号体系。

## 特性

- **客户端加密**：PBKDF2-SHA256（10 万次迭代，每用户独立 salt）派生密钥，AES-256-GCM 加密；加解密与 diff 全部在 Web Worker 内完成
- **流式增量同步**：确定性流式密文，只上传变化的字节；服务端按 offset 拼接并做 CRC 校验，追加一轮对话约 **2%** 的全量大小
- **实时多端**：PocketBase Realtime 推送，断线自动降级为 5s 轮询
- **只同步激活会话**：导入的历史包永久留在本地，只有聊过的会话才上云；启动只拉摘要，正文懒加载
- **邮箱验证码注册**：一次性码 + 多维度限流，防批量注册
- **模型通道**：DeepSeek 官方（浏览器直连）/ 第三方网关（支持 Anthropic 与 OpenAI 两种协议）
- **服务端一致性**：导入覆盖、删除全部、重置后自动清空云端，避免拉回已删除数据

## 架构

```
浏览器                              服务器
┌────────────────────┐             ┌────────────────────────────┐
│ IndexedDB 明文      │             │ PocketBase (单二进制)       │
│ base: 密文基线      │  diff 上行   │  conversations（file 密文） │
│   ↓ Worker 加密     │ ──────────► │   hook: CRC 校验 + 拼接     │
│   ↑ Range 拉取      │ ◄────────── │  secrets （配置）           │
│ sessionStorage: 密钥│  实时推送    │  users（tokenKey 轮换）     │
└────────────────────┘             └────────────────────────────┘
```

服务器数据：`user` 关系、业务 `cid`、`cipher` 密文**文件**、`crc`/`size`/`title`。**无正文、无 Key、无明文**。
record 标识一律用 PocketBase 内置 id；`cid` 只做 filter，不建唯一索引。

## 快速开始

### 1. 后端

```bash
mkdir -p pocketbase && cd pocketbase
curl -L -o pb.zip https://github.com/pocketbase/pocketbase/releases/download/v0.22.10/pocketbase_0.22.10_linux_amd64.zip
unzip pb.zip pocketbase && rm pb.zip && chmod +x pocketbase
cd ..
```

> Windows 开发：把 `pocketbase.exe` 放到 `pocketbase/` 目录，双击根目录 `start.bat`。

```bash
cd pocketbase
./pocketbase serve --http=127.0.0.1:8090 \
  --dir=./pb_data --publicDir=./pb_public --hooksDir=./pb_hooks
```

### 2. 初始化

```bash
cd pocketbase
chmod +x init.sh
./init.sh http://127.0.0.1:8090 admin@example.com '你的强密码'
```

创建超管账号。集合与 schema 由 `pb_migrations/` 在 `serve` 时自动应用
（`conversations` / `secrets` / `verifications`、`users.crypto_salt`、API 规则与 hook 所需的一切），
幂等，可重复执行。

### 3. 前端

```bash
npm install
npm run build && npm run deploy:copy   # 产物复制到 pocketbase/pb_public
```

浏览器打开 `http://127.0.0.1:8090`，注册 → 解锁 → 在设置里填 API Key。

开发模式：`npm run dev`（8090，`/api` 已代理到 PocketBase）。

## 加密与同步

### 密钥派生

```
AES-256 密钥 = PBKDF2-SHA256(密码, per-user salt, 100000 次)
密钥流 = HMAC-SHA256(会话密钥, blockIndex)   # 32 字节/块
密文[i] = 明文[i] XOR 密钥流[i]
```

同一会话、同一 offset 的密文恒等，因此**尾部追加不改变前缀**，可以只传增量。
密钥原始字节暂存 sessionStorage（仅当前标签页，刷新免重新解锁，关标签页即清），
锁定/退出即从内存与 sessionStorage 一并丢弃。

> 没有用 `key[i % len]` 的循环 XOR：等长循环密钥对已知明文攻击零防护，
> 而对话 JSON 结构完全可预测，攻击者拿到任意明文片段即可还原密钥流。

### 增量上传（pushOne）

字段顺序决定 diff 大小，序列化时按「稳定 → 易变」排列：

```
id / createdAt / rootMessageId  →  messages  →  title / updatedAt
```

密文按 32 字节块派生密钥流，**同一会话同一 offset 的密文恒等**，所以「尾部追加一条消息」
只会让明文末尾附近分叉，前面的密文完全不变。客户端实算公共前缀（向下对齐到块边界）
得到 `off`，只上传 `off` 之后的增量：

- 首次上传：`POST`，`off=0`，diff 即整段密文
- 后续更新：`PATCH`，携带 `base_crc` + `off` + diff；服务端校验 `base_crc` 对齐基线、
  读取旧密文文件、`concat(prefix, diff)` 后落库，并把本次的 `off` 写进记录的 `prevoff`
- `200` 更新本地基线；`409` 以服务端为准（pullOne）；`400` 重试一次；`401` 登出

> `base_crc` 必须等于服务端当前 crc，所以服务端旧密文与客户端基线逐字节相同，
> `concat` 的结果恒等于客户端算出的新密文——多设备各自推送也不会错位。

### 拉取（pullOne）

启动只拉摘要（`fields=id,cid,title,updated,crc,size,prevoff`）。打开会话时才拉正文：

- 本地基线与服务端是同一条记录时，用 `Range: bytes={prevoff}-` 只取尾部，
  与本地基线的前缀拼回完整密文；拼完用服务端 `crc` 校验，对不上就整段重下
- 没有基线（首次同步）时整段下载
- 文件名固定不变而服务端带 30 天 `max-age`，下载 URL 带上 `?v={crc}` 让缓存失效
- 解密失败按可恢复处理：丢掉基线，下次以服务端为准重来，不退出登录

> 8MB 大会话里发一条消息：上行约 0.7KB、下行约 0.7KB（不是 16MB）。

### 认证与改密

认证完全使用 PocketBase 内置 token（签名密钥 = 集合 secret + 记录级 tokenKey）。
**改密码时 tokenKey 自动轮换，所有旧 token 全链路立即失效**；服务端 users update hook
检测到轮换即删除该用户全部 conversations（含密文文件），客户端清空 base、sessions 明文保留，
首次编辑时重新上传。

### 冲突处理

服务器权威，冲突不合并：`409` 后直接 pullOne 以服务端为准，本地未推送的修改被覆盖。

## 模型通道

| 通道 | 连接方式 | Key 位置 |
|---|---|---|
| DeepSeek 官方 | 浏览器直连 `api.deepseek.com` | 只在本机 |
| 第三方网关 | 经本站 `/api/llm/forward` 转发 | **经过服务器内存** |

第三方网关支持 **Anthropic Messages** 与 **OpenAI Chat Completions** 两种协议。

之所以需要服务端转发：多数网关的 `OPTIONS` 预检被 WAF 拦截、不返回 CORS 头，
浏览器直连必然失败。转发时 Key 只在内存中流转，不落库、不写日志；
界面在切换时明确提示这一点。

## 安全边界

| 位置 | 内容 |
| --- | --- |
| 浏览器内存 | 聊天明文、API Key |
| Web Worker | 密钥、加解密、diff 计算（主线程不碰密钥流） |
| sessionStorage | 主密钥原始字节（仅当前标签页，关闭即清，**无**密码） |
| localStorage | 鉴权 token、主题偏好（**无**密码、密钥、Key） |
| IndexedDB | 聊天明文 + 密文基线（本地优先） |
| 服务器 | 仅密文文件 + 索引字段 |

- 全站 HTTPS（`crypto.subtle` 要求安全上下文）
- 日志写入前统一脱敏：Bearer token、`sk-`、长十六进制串都会替换为 `[redacted]`
- 锁定/退出清空内存与 sessionStorage 中的密钥与 Key
- **忘记密码无法恢复**：服务器无法解密，只能在登录页「清空加密数据并重建」

## 项目结构

```
src/
├── lib/
│   ├── crypto.ts        PBKDF2 + AES-GCM 主密钥
│   ├── streamcipher.ts  确定性流式密钥流、CRC32、增量友好序列化
│   ├── sync.worker.ts   Worker：加解密 + diff（不阻塞主线程）
│   ├── syncWorker.ts    Worker 的主线程 RPC 封装
│   ├── syncEngine.ts    pushOne/pullOne/init/realtime+轮询/冲突处理
│   ├── secretSync.ts    Key 与通道配置的密文同步
│   ├── logger.ts        环形日志缓冲（带脱敏）
│   ├── gateway.ts       第三方网关转发客户端
│   └── pb.ts            PocketBase 客户端（摘要/Range 下载/推送）
├── services/
│   ├── chat/            会话状态、IndexedDB（sessions + base）、导入导出
│   ├── api/             DeepSeek Anthropic 兼容接口
│   └── provider.ts      通道配置
├── components/          UI（沿用原版结构）
└── i18n/                中英文
e2e/
├── full.mjs             完整回归（双端实时同步 / 改密 / 导入大会话 / 流量断言）
├── smoke.mjs multi.mjs pwd.mjs
└── README.md            用例说明与参数
pocketbase/
├── pb_hooks/main.pb.js  邮箱验证码 + 网关转发 + 同步引擎 hook（CRC 校验/拼接/改密清空）
├── pb_migrations/       schema 演进（serve 时自动应用）
├── init.sh              超管初始化
├── DEPLOY.md            Ubuntu + Nginx 部署
└── README.md            后端说明
```

## 部署

见 [pocketbase/DEPLOY.md](pocketbase/DEPLOY.md)：systemd 服务、Nginx 反代、HTTPS、邮件配置。

## 测试

```bash
npm run test:full     # 完整回归：双端实时同步 + 多轮 + 改密 + 导入大会话（约 4~6 分钟）
npm run test:sync     # 同上但跳过导入段（约 2 分钟）
npm run test:smoke   # 首发 POST 全量 + 第二条消息 PATCH 增量拼接 + 服务端无明文
npm run test:multi   # 双端：B 拉摘要、打开会话看到 A 的消息
npm run test:pwd     # 改密：服务端清空、旧 token 失效、本机明文保留
```

`test:full` 用两个独立 Playwright context（= 两个浏览器 profile）登录同一账号，
覆盖新会话同步、多轮交替对话、改密后双端行为、以及导入 261 个会话后激活 7.7MB
大会话的实时同步；并断言大会话里发一条消息的上下行流量都是 KB 级（增量生效）。
细节见 [e2e/README.md](e2e/README.md)。

需要本地 PocketBase（8090）与已构建的前端（`npm run build && npm run deploy:copy`）。
超管密码默认 `admin123456`（可用 `PB_ADMIN_PASSWORD` 覆盖），仅限本地开发。

## 版本

- **v14** — UI 与操作逻辑优化：桌面 Enter 发送 / Shift+Enter 换行（移动端回车换行、
  点按钮发送）、输入框上方留白、对话消息 FLIP 平滑位移（新消息出现/消失时历史平滑
  过渡）、侧边栏收起平移动画、设置面板开合上下平移动画（关闭先播放退场再卸载）
- **v13** — 新增**体验模式**：打开网站即用（无需登录），数据与设置只落本地 IndexedDB，
  不派生密钥、不走加密；顶部常驻一条弱化横幅「当前未登录，无法同步会话 · 点击前往登录」。
  登录后对账：云端 0 会话 → 体验模式数据原样保留；云端有同 cid 会话 → 本地副本清空、
  懒加载自动拉云端版本（新增只删本地的 deleteSessionLocal，避免误删云端记录）。
  安全加固：全站 CSP（资源全自托管，无外部 CDN，script-src 'self'）、设置面板底部
  常驻「本应用不存储任何数据」提示；LLM 网关转发允许本机回环 http（ollama 等本地部署）
- **v12** — 测试基建：C1 增加网关限流重试；全量回归 115/115
- **v11** — 测试判定口径：mock 网关（`/api/llm/forward`）4xx 判定为外部噪声而非产品错误；
  网关全挂时跳过密文基线断言；P8 条件断言改为无条件上报（修复压测下静默漏检）
- **v10** — 上线前整理：清理 e2e 调试噪音与死代码（4 个未用 helper）、lint/tsc 清零；
  secret 推送串行化（并发保存竞态）；测试素材（26MB 归档）与调试截图
  移出版本库并写入 `.gitignore`；全量回归 115/115 通过
- **v9** — 改密后所有 token 立即失效（用户方案落地）：异地改密检测升级为确定性判定
  「本机会话本地数据 + 服务端摘要为空 + token 作废（auth 记录 404）」→ 登出并清空，
  其他端不论做什么都会被检出（打开会话/发消息/重连；同 cid 重推场景不再误判）；
  修复断网超过重试上限后消息丢失（P3：失败退避持续重试 + 网络恢复/回到前台即补推）
- **v8** — 异地清空检测改为按会话维度：本机持基线的会话在服务端摘要中缺失即判定
  异地改密/清空 → 登出并清空本地（不受服务端别处新记录影响）；补全改密跨端场景测试
  （P7 双开断网、P8 B 关闭后重开：旧密码登不进、新密码解锁即检出并清空、重登见新数据）
- **v7** — 改密跨端：`push` 遇 404（记录被异地改密清空）与 401 同等登出并清空本地；
  改密端自己也清空本地数据，保证登录后从服务器重新拉取；打开已有本地会话时
  与服务端对账（crc/size 不一致则增量拉取），修复长期离线/被动设备的陈旧视图；
  第三方网关通道附件：图片以内联 base64 随请求发送（Anthropic source.base64 /
  OpenAI image_url），文档类自动剔除并提示，不再卡死发送
- **v6** — 同步回到真正的增量：客户端实算公共前缀、只上传尾部增量，
  服务端记录 `prevoff` 让对端只下载尾部（8MB 大会话发一条消息：上下行各约 0.7KB）；
  服务端 hook 改用 Uint8Array 处理字节并跳过大会话的全量 CRC（单次更新 16s → 0.07s）；
  改密后用新密钥重推 API Key 密文（其它设备才能继续用）；补齐对端标题同步
- **v5.0.0** — 同步引擎完全重构：密文改为服务端 file 字段，服务端 hook 按 offset
  拼接增量并做 CRC 校验（409 以服务端为准）；删除独立 diffs 集合；
  加解密与 diff 移入 Web Worker；密钥暂存 sessionStorage（刷新免解锁）；
  认证改用 PB 内置 token，改密即 tokenKey 轮换 + 服务端清空该用户会话；
  启动只拉摘要、正文懒加载；Range 增量拉取
- **v4.0.0** — 输入框支持换行（Ctrl/Cmd+Enter 发送）、侧栏与弹层动画、
  移动端图标与键盘遮挡优化；移除链接导入（导出包的 OBS 下载不返回 CORS 头，
  浏览器无法直接拉取，服务端转发同样被签名校验拒绝）
- **v3.0.0** — 全量 i18n 覆盖（认证页、错误提示、重置流程）、
  模型设置里新增「申请 API Key」外链
- **v2.0.0** — 链接导入、服务端一致性清理、登录页重置（邮箱验证码）、
  全局动效、键盘适配、错误密码防护修复
- v1.0.0 — 初版：客户端加密、流式增量同步、实时多端、模型通道

## 许可

MIT，见 [LICENSE](LICENSE)。