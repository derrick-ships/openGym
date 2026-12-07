// Black-box tests for the Streamable HTTP gateway: spawn src/http.js against a fake openGym API.
import { describe, beforeAll, afterAll, test, expect } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HTTP_JS = fileURLToPath(new URL('../src/http.js', import.meta.url))
const PUBLIC = 'https://example.test/mcp'
const USERS = { tokA: 'a', tokB: 'b' }
const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) })
})

let api, child, base
beforeAll(async () => {
  api = http.createServer((req, res) => {
    const token = String(req.headers.authorization || '').slice(7)
    res.setHeader('Content-Type', 'application/json')
    if (token === 'tok5xx') { res.writeHead(503); return res.end('{"error":"storage_unavailable"}') }
    const id = USERS[token]
    if (!id) { res.writeHead(401); return res.end('{"error":"invalid_token"}') }
    res.end(JSON.stringify({ user: { id }, grant: { audience: PUBLIC, scopes: ['exercise:read'] } }))
  })
  await new Promise(r => api.listen(0, '127.0.0.1', r))
  const port = await freePort()
  child = spawn(process.execPath, [HTTP_JS], {
    stdio: 'ignore',
    env: { ...process.env, MCP_PORT: String(port), MCP_PUBLIC_URL: PUBLIC, OPENGYM_API: `http://127.0.0.1:${api.address().port}` }
  })
  base = `http://127.0.0.1:${port}/mcp`
  for (let i = 0; i < 100; i++) {
    try { await fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource`); break } catch { await new Promise(r => setTimeout(r, 50)) }
  }
})
afterAll(async () => { child?.kill('SIGKILL'); await new Promise(r => api.close(r)) })

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }
const post = (token, body, sid) => fetch(base, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sid ? { 'Mcp-Session-Id': sid } : {}) },
  body: JSON.stringify(body)
})

describe('MCP HTTP sessions', () => {
  test('unknown Mcp-Session-Id is 404 session_not_found; initialize without one still works', async () => {
    const stale = await post('tokA', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'does-not-exist')
    expect(stale.status).toBe(404)
    expect(await stale.json()).toEqual({ error: 'session_not_found' })
    const init = await post('tokA', INIT)
    expect(init.status).toBe(200)
    expect(init.headers.get('mcp-session-id')).toBeTruthy()
  })

  test('an API 5xx during introspect reaches the client as 503, not 401', async () => {
    const res = await post('tok5xx', INIT)
    expect(res.status).toBe(503)
  })

  test('one looping user cannot lock another out: oldest of own sessions is evicted', async () => {
    const ids = []
    for (let i = 0; i < 25; i++) {
      const r = await post('tokA', INIT)
      expect(r.status).toBe(200)
      ids.push(r.headers.get('mcp-session-id'))
    }
    expect((await post('tokB', INIT)).status).toBe(200)
    const list = { jsonrpc: '2.0', id: 3, method: 'tools/list' }
    expect((await post('tokA', list, ids[0])).status).toBe(404)
    expect((await post('tokA', list, ids[24])).status).toBe(200)
  })
})
