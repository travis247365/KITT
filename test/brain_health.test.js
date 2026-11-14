import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Found by an engineering and AI review. `/v1/state` used to await brain.health(), which ran
// a real `claude -p` completion (cached 10 minutes). Any client polling state (the web client does, every 20 s while open) therefore
// spent model tokens about every 10 minutes, with nothing else going on. Health is now PASSIVE: it reports the outcome of the last
// real brain call, and only an explicit probe (`health(true)`) spends a completion.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kitt-brainhealth-'));
const spawnLog = path.join(tmp, 'spawns.log');
const stub = path.join(tmp, 'claude-stub.sh');
// A stand-in for the claude binary that records every spawn and answers like `claude -p --output-format json`.
fs.writeFileSync(stub, `#!/bin/sh\necho spawn >> '${spawnLog}'\ncat >/dev/null\necho '{"result":"OK","duration_api_ms":1}'\n`, { mode: 0o755 });
process.env.KITT_CLAUDE_BIN = stub;   // read when the claude-cli module is first imported: set before any import below
process.env.KITT_CONFIG_DIR = path.join(tmp, 'cfg'); process.env.KITT_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.KITT_CONFIG_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.KITT_CONFIG_DIR, 'kitt.env'), 'KITT_TOKEN=testtoken-testtoken-testtoken-0002\nKITT_FEED_TOKEN=feedtoken-feedtoken-feedtoken-0002\n');
fs.writeFileSync(path.join(process.env.KITT_CONFIG_DIR, 'kitt.json'), JSON.stringify({ server: { port: 2994 }, skills: { enabled: ['money'] }, brain: { provider: 'cli' } }));

const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, 'utf8').split('\n').filter(Boolean).length : 0);

test('brain.health() is passive: unknown until a real call, then that call\'s outcome; only health(true) probes', async () => {
  const { createBrain } = await import('../src/brain/index.js');
  const brain = createBrain({ secrets: {}, config: { brain: { provider: 'cli' } }, paths: { brainDir: tmp } });
  let calls = 0;
  brain.raw.complete = async () => { calls += 1; return { text: 'OK', ms: 7 }; };

  const idle = await brain.health();
  assert.equal(idle.ok, null, 'no real call yet: unknown, not "ok" and not "down"');
  assert.match(idle.detail, /no call/i);
  assert.equal(idle.provider, 'claude-cli');
  await brain.health(); await brain.health();
  assert.equal(calls, 0, 'asking for health never spends a completion');

  await brain.speak('say hello');                    // a real call
  assert.equal(calls, 1);
  const after = await brain.health();
  assert.equal(after.ok, true);
  assert.match(after.detail, /claude-cli/);
  assert.ok(after.at > 0);
  assert.equal(calls, 1, 'reading health after a real call is still free');

  brain.raw.complete = async () => { throw Object.assign(new Error('network down'), { kind: 'network' }); };
  await assert.rejects(brain.speak('say hello again'));
  const failed = await brain.health();
  assert.equal(failed.ok, false, 'the last real call failed');
  assert.match(failed.detail, /network/);

  brain.raw.complete = async () => { calls += 1; return { text: 'OK', ms: 3 }; };
  const before = calls;
  const probed = await brain.health(true);           // the explicit probe is the only path that spends a completion
  assert.equal(calls, before + 1);
  assert.equal(probed.ok, true);
  assert.equal((await brain.health()).ok, true, 'and passive health now reports the probe');
});

test('a probe that answers something other than OK reports not ok', async () => {
  const { createBrain } = await import('../src/brain/index.js');
  const brain = createBrain({ secrets: {}, config: { brain: { provider: 'cli' } }, paths: { brainDir: tmp } });
  brain.raw.complete = async () => ({ text: 'nope', ms: 1 });
  assert.equal((await brain.health(true)).ok, false);
});

test('GET /v1/state spawns no model process (the hub\'s own status fetch costs zero tokens)', async () => {
  const { startServer } = await import('../src/server.js');
  const srv = await startServer({ port: 2994 });
  const H = { Authorization: 'Bearer testtoken-testtoken-testtoken-0002' };
  const base = 'http://127.0.0.1:2994';
  try {
    assert.equal(spawns(), 0, 'nothing spawned while the hub started');
    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${base}/v1/state`, { headers: H });
      assert.equal(res.status, 200);
      const state = await res.json();
      assert.equal(state.brain.ok, null, 'unknown until a real brain call has happened');
      assert.equal(state.brain.provider, 'claude-cli');
    }
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal(spawns(), 0, 'three state fetches and a health check spawned no claude process');
  } finally {
    srv.app.scheduler.stop(); await new Promise((r) => srv.server.close(r));
  }
});
