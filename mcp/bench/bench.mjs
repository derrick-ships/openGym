// Per-tool latency benchmark for the remote MCP gateway.
//   node mcp/bench/bench.mjs [--calls 200] [--writes 30] [--label before]
// Spawns api/server.js (temp DATA_DIR, realistic ~220 KB fixture, a minted MCP grant) and
// mcp/src/http.js, opens one MCP session with the SDK client and times each tool call.
// No dependencies beyond what mcp/ already has. Run on Node 22.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d }
const CALLS = Number(arg('calls', 200)), WRITES = Number(arg('writes', 30)), LABEL = arg('label', 'run')
const UID = 'u_bench'
const SCOPES = ['exercise:read', 'routine:read', 'workout:read', 'workout:write', 'bodyweight:read', 'progress:read']

const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => r(p)) }) })
const rnd = (() => { let s = 42; return () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296 })()

// Fixture mimicking production: 34 workouts, 8 routines, 72 custom exercises, ~220 KB.
function fixtureState(builtinIds) {
  const customEx = Array.from({ length: 72 }, (_, i) => ({
    id: 'cx' + i, name: 'Custom exercise ' + i, bp: 'chest', eq: 'barbell', tg: 'pectorals', mg: 'pectorals',
    sm: ['triceps', 'delts'], st: Array.from({ length: 6 }, (_, k) => 'Step ' + k + ' of a long custom instruction text that pads the profile like real data does.')
  }))
  const pool = builtinIds.slice(0, 40)
  const routines = Array.from({ length: 8 }, (_, i) => ({
    id: 'r' + i, name: 'Routine ' + i, emoji: 'x', kind: 'workout',
    ex: Array.from({ length: 7 }, (_, k) => ({ id: pool[(i * 5 + k) % pool.length], sets: 3, reps: 8, weight: 60 + k * 5, restSec: 90 }))
  }))
  const workouts = Array.from({ length: 34 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 9, 1) - i * 86400000 * 2).toISOString().slice(0, 10)
    return {
      id: 'w' + i, d, start: Date.parse(d + 'T10:00:00Z'), end: Date.parse(d + 'T11:00:00Z'), routineId: 'r' + (i % 8), routineIds: ['r' + (i % 8)],
      note: 'Felt ok. ' + 'x'.repeat(200), bw: 80,
      entries: Array.from({ length: 8 }, (_, k) => ({
        id: pool[(i + k) % pool.length], rid: 'r' + (i % 8), topW: 60 + k * 5,
        sets: Array.from({ length: 5 }, (_, s) => ({ w: 60 + k * 5 + s, r: 8 - (s % 3), done: true, rir: 2, ts: 1e12 + s })),
        note: 'entry note ' + 'y'.repeat(120)
      })), prs: []
    }
  })
  const bodyweight = Array.from({ length: 400 }, (_, i) => ({ d: new Date(Date.UTC(2025, 9, 1) + i * 86400000).toISOString().slice(0, 10), w: 80 + rnd() }))
  const exWeights = Object.fromEntries(pool.map(id => [id, { w: 70, d: '2026-10-01' }]))
  return { unit: 'kg', lang: 'en', routines, week: { 1: ['r0'], 3: ['r1'], 5: ['r2'] }, dayPlan: {}, workouts, customEx, bodyweight, exWeights, equipProfiles: [], targetW: 78, athlete: { sex: 'male', age: 30 }, _rev: 1, _ts: Date.now() }
}

async function waitUp(url) {
  for (let i = 0; i < 150; i++) { try { if ((await fetch(url)).ok) return } catch {} await new Promise(r => setTimeout(r, 100)) }
  throw new Error('not up: ' + url)
}
const pct = (a, p) => a[Math.min(a.length - 1, Math.floor(a.length * p))]

const { EXDB } = await import(pathToFileURL(path.join(ROOT, 'frontend/src/lib/exercises-data.js')).href)
const builtin = EXDB.map(e => e.id)
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-bench-'))
const token = crypto.randomBytes(32).toString('base64url')
const state = fixtureState(builtin)
fs.writeFileSync(path.join(dataDir, 'secret'), 'bench-secret', { mode: 0o600 })
fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users: [{ id: UID, name: 'Bench', created: new Date().toISOString() }], creds: [], subs: [], invites: [] }))
fs.writeFileSync(path.join(dataDir, `state-${UID}.json`), JSON.stringify(state))
fs.writeFileSync(path.join(dataDir, 'mcp-grants.json'), JSON.stringify({ grants: [{ id: 'g1', name: 'bench', uid: UID, scopes: SCOPES, tokenHash: crypto.createHash('sha256').update(token).digest('hex'), created: new Date().toISOString(), expires: Date.now() + 86400000 }] }))
console.error(`state file: ${(fs.statSync(path.join(dataDir, `state-${UID}.json`)).size / 1024).toFixed(0)} KB`)

const apiPort = await freePort(), mcpPort = await freePort()
const kids = []
const spawnNode = (file, cwd, env) => { const c = spawn(process.execPath, [file], { cwd, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, ...env } }); kids.push(c); return c }
const cleanup = () => { for (const k of kids) k.kill('SIGKILL'); fs.rmSync(dataDir, { recursive: true, force: true }) }
process.on('exit', cleanup)
try {
  spawnNode('server.js', path.join(ROOT, 'api'), { PORT: String(apiPort), DATA_DIR: dataDir, MCP_ENABLED: '1', ORIGIN: 'http://localhost:8080', RP_ID: 'localhost' })
  await waitUp(`http://127.0.0.1:${apiPort}/api/health`)
  const publicUrl = `http://127.0.0.1:${mcpPort}/mcp`
  spawnNode('src/http.js', path.join(ROOT, 'mcp'), { MCP_PORT: String(mcpPort), OPENGYM_API: `http://127.0.0.1:${apiPort}`, MCP_PUBLIC_URL: publicUrl })
  await new Promise(r => setTimeout(r, 800))

  const client = new Client({ name: 'bench', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(publicUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  const call = async (name, args) => {
    const t = performance.now()
    const r = await client.callTool({ name, arguments: args })
    const ms = performance.now() - t
    if (r.isError) throw new Error(`${name}: ${r.content?.[0]?.text}`)
    return ms
  }
  const exId = state.routines[0].ex[0].id
  const cases = [
    ['list_workouts', () => ({ limit: 25 }), CALLS],
    ['get_routine', () => ({ routine_id: 'r1' }), CALLS],
    ['estimate_1rm', () => ({}), CALLS],
    ['preview_session', () => ({ routine_id: 'r2' }), CALLS],
    ['create_workout', i => ({ request_id: `bench-${LABEL}-${i}-${Date.now()}`, workout: { d: `2025-0${1 + (i % 9)}-${String(1 + (i % 27)).padStart(2, '0')}`, backfill: true, entries: [{ id: exId, sets: [{ done: true, w: 50, r: 8 }, { done: true, w: 50, r: 8 }] }] } }), WRITES]
  ]
  for (let i = 0; i < 10; i++) await call('list_workouts', { limit: 5 })   // warm-up
  const out = {}
  for (const [name, mk, n] of cases) {
    const times = []
    for (let i = 0; i < n; i++) times.push(await call(name, mk(i)))
    times.sort((a, b) => a - b)
    out[name] = { n, p50: +pct(times, 0.5).toFixed(2), p95: +pct(times, 0.95).toFixed(2) }
  }
  await client.close()
  console.log(JSON.stringify({ label: LABEL, results: out }, null, 2))
} finally { cleanup() }
process.exit(0)
