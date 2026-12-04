/**
 * Chia MCP server — stdio transport.
 *
 * Exposes a running Chia instance to MCP clients (Claude Code, Claude
 * Desktop, any Model Context Protocol host) as newline-delimited JSON-RPC
 * over stdin/stdout. Zero dependencies; the tool registry and dispatcher
 * live in tools.ts and are shared with the in-app HTTP endpoint (POST /mcp).
 *
 *   CHIA_URL   base URL of the running app (default http://127.0.0.1:9100)
 *
 * Run:  npm run mcp
 * Add to Claude Code:  claude mcp add chia -- npm --prefix <repo> run mcp
 * (or point straight at the HTTP endpoint: claude mcp add --transport http chia http://127.0.0.1:9100/mcp)
 */
import { createInterface } from 'node:readline'
import { buildTools, handleRpc, type RpcMessage } from './tools.ts'

const BASE = (process.env['CHIA_URL'] ?? 'http://127.0.0.1:9100').replace(/\/$/, '')

const tools = buildTools(async (method, path, body) => {
  const res = await fetch(BASE + path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json: unknown
  try { json = JSON.parse(text) } catch { json = { raw: text.slice(0, 8000) } }
  if (!res.ok) {
    const msg = (json as { error?: { message?: string } })?.error?.message ?? `HTTP ${res.status}`
    throw new Error(`${msg} (${method} ${path} → ${res.status})`)
  }
  return json
})

const send = (msg: Record<string, unknown>) => process.stdout.write(JSON.stringify(msg) + '\n')

const rl = createInterface({ input: process.stdin, terminal: false })
rl.on('line', (line) => {
  const s = line.trim()
  if (!s) return
  let req: RpcMessage
  try { req = JSON.parse(s) as RpcMessage } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  }
  void handleRpc(req, tools).then((res) => { if (res) send(res) })
})
rl.on('close', () => process.exit(0))
