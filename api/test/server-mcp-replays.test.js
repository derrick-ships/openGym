import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const API = fileURLToPath(new URL('..', import.meta.url));
const TOKEN = 'test-token-' + crypto.randomBytes(8).toString('hex');
const bearer = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function start(t, state) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-mcp-replay-'));
  fs.writeFileSync(path.join(dataDir, 'secret'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users: [{ id: 'u1', name: 'U' }], creds: [], subs: [], invites: [] }));
  fs.writeFileSync(path.join(dataDir, 'state-u1.json'), JSON.stringify(state));
  fs.writeFileSync(path.join(dataDir, 'mcp-grants.json'), JSON.stringify({ grants: [{
    id: 'g1', uid: 'u1', tokenHash: crypto.createHash('sha256').update(TOKEN).digest('hex'),
    scopes: ['routine:read', 'routine:propose', 'workout:write', 'image:write'], revoked: false, created: Date.now(), expires: Date.now() + 86400000
  }] }));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(r => probe.close(r));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, ORIGIN: 'http://localhost:8080', RP_ID: 'localhost', MCP_ENABLED: '1', MCP_PROPOSALS_ENABLED: '1', CUSTOM_IMAGES_ENABLED: '1' }
  });
  let log = '';
  child.stdout.on('data', d => log += d);
  child.stderr.on('data', d => log += d);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const e = once(child, 'exit'); child.kill('SIGKILL'); await e; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 100 && !up && child.exitCode === null; i++) {
    try { await fetch(`${base}/api/health`); up = true; } catch { /* not yet */ }
    if (!up) await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(up, `server never came up:\n${log}`);
  const revision = async () => (await (await fetch(`${base}/api/mcp/revision?scope=routine:read`, { headers: bearer })).json()).revision;
  return { base, dataDir, revision };
}

test('a proposal request id reused with a different draft is a 409, the same draft replays', async t => {
  const { base, revision } = await start(t, { unit: 'kg', routines: [], workouts: [] });
  const send = async routine => fetch(`${base}/api/mcp/proposals`, {
    method: 'POST', headers: { ...bearer, 'If-Match': await revision(), 'Idempotency-Key': 'p1' }, body: JSON.stringify({ request_id: 'p1', routine })
  });
  const a = { name: 'Push', ex: [{ id: '0001', sets: 3, reps: 8 }] };
  assert.equal((await send(a)).status, 201);
  assert.equal((await send(a)).status, 200);
  const changed = await send({ ...a, ex: [{ id: '0001', sets: 5, reps: 5 }] });
  assert.equal(changed.status, 409);
});

test('replaying a workout the user since deleted is a clear 409, not a 503', async t => {
  const { base, dataDir, revision } = await start(t, { unit: 'kg', routines: [], workouts: [] });
  const body = JSON.stringify({ request_id: 'w1', workout: { d: '2025-12-01', backfill: true, entries: [{ id: '0001', sets: [{ done: true, w: 10, r: 5 }] }] } });
  const first = await fetch(`${base}/api/mcp/workouts`, { method: 'POST', headers: { ...bearer, 'If-Match': await revision(), 'Idempotency-Key': 'w1' }, body });
  assert.equal(first.status, 201, await first.clone().text());
  const file = path.join(dataDir, 'state-u1.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), workouts: [] }));
  const replay = await fetch(`${base}/api/mcp/workouts`, { method: 'POST', headers: { ...bearer, 'If-Match': await revision(), 'Idempotency-Key': 'w1' }, body });
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).code, 'workout_deleted');
});

test('routine:read state carries the user timezone', async t => {
  const { base } = await start(t, { unit: 'kg', routines: [], reminder: { on: false, time: '08:00', tz: 'America/Bogota' } });
  const res = await (await fetch(`${base}/api/mcp/state?scope=routine:read`, { headers: bearer })).json();
  assert.equal(res.state.tz, 'America/Bogota');
});

test('an image upload sweeps unreferenced files older than a day and keeps fresh ones', async t => {
  const { base, dataDir, revision } = await start(t, { unit: 'kg', routines: [], customEx: [{ id: 'c1', name: 'Mine', media: { id: 'keepme' } }] });
  const dir = path.join(dataDir, 'uploads', 'u1');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['keepme', 'oldorphan', 'freshorphan']) fs.writeFileSync(path.join(dir, name), 'x');
  const old = new Date(Date.now() - 2 * 86400000);
  fs.utimesSync(path.join(dir, 'oldorphan'), old, old);
  fs.utimesSync(path.join(dir, 'keepme'), old, old);
  const res = await fetch(`${base}/api/mcp/exercises/c1/image`, {
    method: 'POST', headers: { ...bearer, 'If-Match': await revision(), 'Idempotency-Key': 'i1' }, body: JSON.stringify({ mime: 'image/png', data: PNG })
  });
  assert.equal(res.status, 201, await res.clone().text());
  const left = fs.readdirSync(dir);
  assert.ok(!left.includes('oldorphan'));
  assert.ok(left.includes('freshorphan'));
  assert.ok(left.includes('keepme')); // still referenced at sweep time; swept on a later upload
});
