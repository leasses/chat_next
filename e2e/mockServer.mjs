/**
 * 本地 mock LLM 网关（e2e 自足用）：模拟 OpenAI / Anthropic 协议的非流式回复。
 * 避免外部 mock（testai.3344775.xyz）抖动/宕机污染回归结果。
 *
 * 用法：run-all.mjs 自动启动（端口 8099，可用 E2E_MOCK_PORT 覆盖），
 * 或手动 node e2e/mockServer.mjs &  MOCK_API=http://127.0.0.1:8099 npm run test:e2e
 */
import { createServer } from 'node:http'

const PORT = Number(process.env.E2E_MOCK_PORT || 8099)

const replyText = () => `请求成功！现在是${new Date().toLocaleString('zh-CN')}`

const server = createServer((req, res) => {
  const url = req.url ?? ''
  if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
    return
  }
  if (!req.headers.authorization?.startsWith('Bearer ')) {
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'missing key' } }))
    return
  }
  let body = ''
  req.on('data', (chunk) => {
    body += chunk
    if (body.length > 1_000_000) req.destroy()
  })
  req.on('end', () => {
    if (url.includes('/v1/messages') || url.includes('/messages')) {
      // Anthropic 协议
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: replyText() }],
          stop_reason: 'end_turn',
        })
      )
      return
    }
    if (url.includes('/v1/chat/completions') || url.includes('/chat/completions')) {
      // OpenAI 协议（应用的 openaiUrl 可能拼 /chat/completions 或 /v1/chat/completions）
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: replyText() }, finish_reason: 'stop' }],
        })
      )
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'not found' } }))
  })
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[e2e-mock] listening on http://127.0.0.1:${PORT}`)
})