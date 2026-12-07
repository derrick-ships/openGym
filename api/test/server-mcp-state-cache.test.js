// readStateRecord() caches the parsed state + etag keyed by file identity. Pin that every write
// path (PUT /api/data, MCP create_workout) and an out-of-band file replacement are visible on the
// very next /api/mcp/state and /api/mcp/revision call, and that a revoked grant is a 401.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const API = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SECRET = 'test-secret-mcp-cache';
const uid = 'u_cache_1';
const TOKEN = 'cache-test-token-0123456789';
const cookie = () => { const p = `${uid}:${Date.now() + 86400000}:0`; return `gymsid=${p}.${crypto.createHmac('sha256', SECRET).update(p).digest('base64url')}`; };
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

test('MCP state/revision reads track writes and revocation', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-mcpcache-'));
  fs.writeFileSync(path.join(dataDir, 'secret'), SECRET, { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users: [{ id: uid, name: 'C', created: new Date().toISOString() }], creds: [], subs: [], invites: [] }));
  fs.writeFileSync(path.join(dataDir, `state-${uid}.json`), JSON.stringify({ unit: 'kg', routines: [], workouts: [{ id: 'w0', d: '2026-01-01', entries: [] }] }));
  fs.writeFileSync(path.join(dataDir, 'mcp-grants.json'), JSON.stringify({ grants: [{ id: 'g1', name: 't', uid, scopes: ['workout:read', 'workout:write'], tokenHash: crypto.createHash('sha256').update(TOKEN).digest('hex'), created: new Date().toISOString(), expires: Date.now() + 86400000 }] }));
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], { cwd: API, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, MCP_ENABLED: '1', ORIGIN: 'http://localhost:8080', RP_ID: 'localhost' } });
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { try { up = (await fetch(`${base}/api/health`)).ok; } catch {} if (!up) await new Promise(r => setTimeout(r, 100)); }
  assert.ok(up);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const read = async () => (await fetch(`${base}/api/mcp/state?scope=workout:read`, { headers: bearer })).json();
  const rev = async () => (await fetch(`${base}/api/mcp/revision?scope=workout:read`, { headers: bearer })).json();

  const first = await read();
  assert.equal(first.state.workouts.length, 1);
  assert.deepEqual(await read(), first, 'a repeated read is stable');

  // 1. PUT /api/data (browser session) is visible immediately.
  const put = await fetch(`${base}/api/data`, {
    method: 'PUT',
    headers: { cookie: cookie(), origin: 'http://localhost:8080', 'content-type': 'application/json', 'If-Match': first.revision, 'Idempotency-Key': 'cache-put-1' },
    body: JSON.stringify({ state: { unit: 'kg', routines: [], workouts: [{ id: 'w0', d: '2026-01-01', entries: [] }, { id: 'w1', d: '2026-01-02', entries: [] }] } })
  });
  assert.equal(put.status, 200);
  const afterPut = await read();
  assert.equal(afterPut.state.workouts.length, 2);
  assert.notEqual(afterPut.revision, first.revision);
  assert.equal((await rev()).revision, afterPut.revision);

  // 2. An MCP writer (POST /api/mcp/workouts) is visible immediately, with a matching etag.
  const post = await fetch(`${base}/api/mcp/workouts`, {
    method: 'POST',
    headers: { ...bearer, 'content-type': 'application/json', 'If-Match': afterPut.revision, 'Idempotency-Key': 'cache-mcp-1' },
    body: JSON.stringify({ request_id: 'cache-mcp-1', workout: { d: '2025-12-01', backfill: true, entries: [{ id: '0001', sets: [{ done: true, w: 10, r: 5 }] }] } })
  });
  assert.equal(post.status, 201, await post.clone().text());
  const afterPost = await read();
  assert.equal(afterPost.state.workouts.length, 3);
  assert.equal(afterPost.revision, (await post.json()).revision);

  // 3. A stale If-Match is still rejected after the cache has been warmed (etag is not stale).
  const stale = await fetch(`${base}/api/mcp/workouts`, {
    method: 'POST',
    headers: { ...bearer, 'content-type': 'application/json', 'If-Match': afterPut.revision, 'Idempotency-Key': 'cache-mcp-2' },
    body: JSON.stringify({ request_id: 'cache-mcp-2', workout: { d: '2025-11-01', backfill: true, entries: [{ id: '0001', sets: [{ done: true, w: 10, r: 5 }] }] } })
  });
  assert.equal(stale.status, 412);

  // 4. A file replaced behind the server's back (restore from backup) is noticed via stat.
  const file = path.join(dataDir, `state-${uid}.json`);
  const tmp = file + '.swap';
  fs.writeFileSync(tmp, JSON.stringify({ unit: 'lb', routines: [], workouts: [] }));
  fs.renameSync(tmp, file);
  const swapped = await read();
  assert.equal(swapped.state.unit, 'lb');
  assert.equal(swapped.state.workouts.length, 0);

  // 5. A revoked grant is a 401 (the gateway maps this to HTTP 401 for the client).
  const grantsFile = path.join(dataDir, 'mcp-grants.json');
  assert.equal((await fetch(`${base}/api/mcp/introspect`, { headers: bearer })).status, 200);
  const g = JSON.parse(fs.readFileSync(grantsFile, 'utf8'));
  assert.ok(g.grants[0]);
  // Revocation goes through the real endpoint (browser session), not a file edit.
  const revoke = await fetch(`${base}/api/mcp/grants/revoke`, {
    method: 'POST', headers: { cookie: cookie(), origin: 'http://localhost:8080', 'content-type': 'application/json' }, body: JSON.stringify({ id: 'g1' })
  });
  assert.equal(revoke.status, 200);
  assert.equal((await fetch(`${base}/api/mcp/introspect`, { headers: bearer })).status, 401);
  assert.equal((await fetch(`${base}/api/mcp/state?scope=workout:read`, { headers: bearer })).status, 401);
});
