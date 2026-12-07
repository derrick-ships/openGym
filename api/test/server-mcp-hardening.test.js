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
const hash = crypto.createHash('sha256').update(TOKEN).digest('hex');

async function start(t, { badGrants = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-mcp-hard-'));
  fs.writeFileSync(path.join(dataDir, 'secret'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users: [{ id: 'u1', name: 'U' }], creds: [], subs: [], invites: [] }));
  fs.writeFileSync(path.join(dataDir, 'mcp-grants.json'), badGrants ? '{"nope":1}' : JSON.stringify({ grants: [{
    id: 'g1', uid: 'u1', tokenHash: hash, scopes: ['routine:write'], revoked: false, created: Date.now()
  }] }));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(r => probe.close(r));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, ORIGIN: 'http://localhost:8080', RP_ID: 'localhost', MCP_ENABLED: '1' }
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
  return { base, child };
}

const put = (base, body) => fetch(`${base}/api/mcp/routines/r1`, {
  method: 'PUT',
  headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', 'If-Match': '"x"', 'Idempotency-Key': 'k1' },
  body
});

test('deeply nested MCP write body is a 400 and the process survives', async t => {
  const { base, child } = await start(t);
  const depth = 200000;
  const res = await put(base, `{"changes":${'['.repeat(depth)}${']'.repeat(depth)}}`);
  assert.equal(res.status, 400);
  assert.equal(child.exitCode, null);
  assert.equal((await fetch(`${base}/api/health`)).status < 500, true);
});

test('unreadable grant storage answers 503 storage_unavailable, not 401 invalid_token', async t => {
  const { base } = await start(t, { badGrants: true });
  const res = await put(base, '{"changes":{}}');
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'storage_unavailable' });
});
