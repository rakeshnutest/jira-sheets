/**
 * MCP over HTTP — Streamable HTTP transport, stateless flavor.
 *
 * POST /mcp accepts a JSON-RPC 2.0 message (or batch) and answers with
 * application/json. No sessions, no server-initiated streams (GET → 405),
 * so any MCP host can connect with just:
 *
 *   claude mcp add --transport http chia http://127.0.0.1:<port>/mcp
 *
 * Tools are the shared registry in src/mcp/tools.ts; here they call the
 * app's own routes in-process via Fastify inject — no network hop, and the
 * surface is exactly the public HTTP API (admin stays behind its session).
 */
import type { FastifyInstance } from 'fastify'
import { buildTools, handleRpc, type RpcMessage, type Tool } from '../../mcp/tools.ts'

export function registerMcp(app: FastifyInstance) {
  let tools: Record<string, Tool> | null = null
  const getTools = () => (tools ??= buildTools(async (method, path, body) => {
    const res = await app.inject({
      method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      url: path,
      ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
    })
    let json: unknown
    try { json = JSON.parse(res.body) } catch { json = { raw: res.body.slice(0, 8000) } }
    if (res.statusCode >= 400) {
      const msg = (json as { error?: { message?: string } })?.error?.message ?? `HTTP ${res.statusCode}`
      throw new Error(`${msg} (${method} ${path} → ${res.statusCode})`)
    }
    return json
  }))

  app.post('/mcp', async (req, reply) => {
    const payload = req.body as RpcMessage | RpcMessage[] | null
    if (!payload || typeof payload !== 'object') {
      return reply.code(400).send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }
    const messages = Array.isArray(payload) ? payload : [payload]
    const responses = (await Promise.all(messages.map((m) => handleRpc(m, getTools()))))
      .filter((r): r is Record<string, unknown> => r !== null)
    if (!responses.length) return reply.code(202).send()           // notifications only
    return Array.isArray(payload) ? responses : responses[0]
  })

  // No server-initiated stream and no session state to delete.
  app.get('/mcp', async (_req, reply) =>
    reply.code(405).header('allow', 'POST').send({ error: { code: 'post_only', message: 'MCP endpoint: POST JSON-RPC messages here' } }))
  app.delete('/mcp', async (_req, reply) =>
    reply.code(405).header('allow', 'POST').send({ error: { code: 'stateless', message: 'No MCP sessions to terminate' } }))
}
