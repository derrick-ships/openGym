// Gateway behaviour against a fake openGym API: introspect caching, revoked token -> HTTP 401,
// and one retry of idempotent API calls. The gateway runs as a real child process (http.js
// starts listening on import).
import { describe, beforeAll, afterAll, test, expect } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const MCP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => r(p)) }) })

const fake = { introspects: 0, revoked: false, stateFailures: 0, postFailures: 0, stateCalls: 0, postCalls: 0 }
let apiServer, child, base, apiPort

beforeAll(async () => {
  apiServer = http.createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    const url = new URL(req.url, 'http://x')
    if (fake.revoked && url.pathname.startsWith('/api/mcp/')) return send(401, { error: 'invalid_token' })
    if (url.pathname === '/api/mcp/introspect') {
      fake.introspects++
      return send(200, { user: { id: 'u1', name: 'U' }, grant: { scopes: ['workout:read', 'workout:write'], expires: Date.now() + 3600e3 } })
    }
    if (url.pathname === '/api/mcp/state') {
      fake.stateCalls++
      if (fake.stateFailures > 0) { fake.stateFailures--; return send(503, { error: 'storage_unavailable' }) }
      return send(200, { state: { unit: 'kg', workouts: [] }, revision: '"r1"' })
    }
    if (url.pathname === '/api/mcp/revision') return send(200, { revision: '"r1"' })
    if (url.pathname === '/api/mcp/workouts') {
      fake.postCalls++
      if (fake.postFailures > 0) { fake.postFailures--; return send(503, { error: 'storage_unavailable' }) }
      return send(201, { workout: { id: 'w1' }, revision: '"r2"' })
    }
    send(404, { error: 'nope' })
  })
  await new Promise(r => apiServer.listen(0, '127.0.0.1', r))
  apiPort = apiServer.address().port
  const port = await freePort()
  base = `http://127.0.0.1:${port}/mcp`
  child = spawn(process.execPath, ['src/http.js'], {
    cwd: MCP_DIR, stdio: 'ignore',
    env: { ...process.env, MCP_PORT: String(port), OPENGYM_API: `http://127.0.0.1:${apiPort}`, MCP_PUBLIC_URL: base, OPENGYM_API_RETRY_DELAY_MS: '5' }
  })
  for (let i = 0; i < 100; i++) { try { await fetch(base); break } catch { await new Promise(r => setTimeout(r, 50)) } }
})
afterAll(() => { child?.kill('SIGKILL'); apiServer?.close() })

describe('remote MCP gateway', () => {
  test('introspect is cached; transient 503 on a read is retried once; a keyed write is retried', async () => {
    const client = new Client({ name: 't', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(base), { requestInit: { headers: { Authorization: 'Bearer good' } } }))
    const before = fake.introspects
    for (let i = 0; i < 5; i++) {
      const r = await client.callTool({ name: 'list_workouts', arguments: {} })
      expect(r.isError).toBeFalsy()
    }
    // initialize + notifications + tools/list + 5 calls would be 8+ introspects before caching.
    expect(fake.introspects - before).toBeLessThanOrEqual(1)

    fake.stateFailures = 1
    const retried = await client.callTool({ name: 'list_workouts', arguments: {} })
    expect(retried.isError).toBeFalsy()

    fake.postFailures = 1
    fake.postCalls = 0
    const written = await client.callTool({ name: 'create_workout', arguments: { request_id: 'k1', workout: { d: '2026-01-01', backfill: true, entries: [{ id: '0001', sets: [{ done: true, w: 1, r: 1 }] }] } } })
    expect(written.isError).toBeFalsy()
    expect(fake.postCalls).toBe(2)

    // A persistent 503 fails after exactly one retry.
    fake.stateFailures = 5
    fake.stateCalls = 0
    const failed = await client.callTool({ name: 'list_workouts', arguments: {} })
    expect(failed.isError).toBe(true)
    expect(fake.stateCalls).toBe(2)
    fake.stateFailures = 0
    await client.close()
  })

  test('a token revoked after introspection surfaces as HTTP 401 on the next request', async () => {
    const client = new Client({ name: 't', version: '1' })
    const transport = new StreamableHTTPClientTransport(new URL(base), { requestInit: { headers: { Authorization: 'Bearer revokable' } } })
    await client.connect(transport)
    expect((await client.callTool({ name: 'list_workouts', arguments: {} })).isError).toBeFalsy()

    fake.revoked = true
    try {
      // Cached introspection lets the request in, but the API re-checks the grant: tool error.
      const r = await client.callTool({ name: 'list_workouts', arguments: {} })
      expect(r.isError).toBe(true)
      expect(r.content[0].text).toMatch(/invalid_token/)
      // The 401 dropped the cached verdict, so the next HTTP request is re-introspected -> 401.
      const res = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer revokable', 'mcp-session-id': transport.sessionId },
        body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' })
      })
      expect(res.status).toBe(401)
      expect(res.headers.get('www-authenticate')).toMatch(/invalid_token/)
    } finally { fake.revoked = false }
  })
})
