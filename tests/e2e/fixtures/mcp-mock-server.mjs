#!/usr/bin/env node
/**
 * 零依赖 mock MCP server（stdio + 换行分隔 JSON-RPC）。
 *
 * 供 `tests/e2e/mcp-connector.test.ts` 与本地联调使用：不依赖网络与第三方包，
 * 覆盖 tools/list、tools/call、超时与错误结果，以及标准 initialize 握手。
 *
 * 可用环境变量：
 * - `MCP_MOCK_TOKEN`：`whoami` 工具回显的令牌（验证凭证明文不出端侧/审计）
 * - `MCP_MOCK_STARTUP_FAIL`：非空时进程立即以非零码退出（验证连接失败路径）
 */
import { createInterface } from 'node:readline'

if ((process.env.MCP_MOCK_STARTUP_FAIL ?? '') !== '') {
  process.stderr.write('mock mcp server: startup failure requested\n')
  process.exit(3)
}

const TOKEN = process.env.MCP_MOCK_TOKEN ?? ''

const TOOLS = [
  {
    name: 'echo',
    description: '回显输入文本（只读，用于链路验证）',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: '要回显的文本' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'slow',
    description: '延迟返回，用于验证调用超时',
    inputSchema: {
      type: 'object',
      properties: { ms: { type: 'number', description: '延迟毫秒数' } },
      required: ['ms'],
      additionalProperties: false,
    },
  },
  {
    name: 'fail',
    description: '总是返回 isError 结果',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'whoami',
    description: '回显服务端凭证是否存在（不返回明文）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

async function callTool(name, args) {
  if (name === 'echo') return textResult(`echo:${String(args?.text ?? '')}`)
  if (name === 'fail') return textResult('mock tool failed on purpose', true)
  if (name === 'whoami') return textResult(`credential:${TOKEN.length > 0 ? 'present' : 'absent'}`)
  if (name === 'slow') {
    const ms = Number(args?.ms ?? 0)
    await new Promise((resolve) => setTimeout(resolve, Number.isFinite(ms) ? ms : 0))
    return textResult(`slept:${ms}`)
  }
  return textResult(`unknown tool ${name}`, true)
}

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (trimmed.length === 0) return
  let message
  try {
    message = JSON.parse(trimmed)
  } catch {
    return
  }
  const { id, method, params } = message
  if (typeof method !== 'string') return

  // 通知没有 id，不需要响应。
  if (id === undefined || id === null) return

  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18'
    reply(id, {
      protocolVersion: requested,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'pobuddy-mock-mcp', version: '1.0.0' },
      instructions: 'mock MCP server for connector acceptance tests',
    })
    return
  }
  if (method === 'ping') {
    reply(id, {})
    return
  }
  if (method === 'tools/list') {
    reply(id, { tools: TOOLS })
    return
  }
  if (method === 'tools/call') {
    const name = String(params?.name ?? '')
    const args = params?.arguments ?? {}
    void callTool(name, args).then((result) => reply(id, result))
    return
  }
  replyError(id, -32601, `method not found: ${method}`)
})

process.stdin.on('end', () => process.exit(0))
