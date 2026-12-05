import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { CodexRpc } from '../src/protocol.mjs';
import { removeTempDir } from './tmp.mjs';
import { LineRpc } from '../src/harness/process.mjs';
import { createAdapter as codex } from '../adapters/codex-app-server/index.mjs';
import { createAdapter as opencode } from '../adapters/opencode-v2/index.mjs';
import { createAdapter as dsh } from '../adapters/dsh/index.mjs';

test('replying to a peer request after the worker exited is dropped, never thrown', async () => {
  const rpc = new LineRpc({ executable: process.execPath, args: ['-e', 'process.exit(0)'] });
  rpc.on('fault', () => {});
  await once(rpc, 'closed');
  assert.equal(rpc.reply(7, { outcome: { outcome: 'cancelled' } }), false);
  assert.equal(rpc.respond({ id: 8, error: { code: -32601, message: 'x' } }), false);
  assert.throws(() => rpc.write({ method: 'x' }), /closed/); // own requests still fail loudly
  await assert.rejects(rpc.request('x'), /closed/);
});

test('a throwing request listener becomes a connection fault, not an uncaught exception', async () => {
  const rpc = new CodexRpc({ executable: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'] });
  const faults = [];
  rpc.on('fault', error => faults.push(error.message));
  rpc.on('request', () => { throw new Error('listener bug'); });
  assert.doesNotThrow(() => rpc.consume(JSON.stringify({ id: 1, method: 'anything' }) + '\n'));
  assert.ok(faults.includes('listener bug'));
  await rpc.close();
});

for (const [kind, factory, Rpc, method] of [
  ['codex', codex, CodexRpc, 'item/commandExecution/requestApproval'],
  ['opencode', opencode, LineRpc, 'session/request_permission'],
  ['opencode-other', opencode, LineRpc, 'fs/read_text_file'],
  ['dsh', dsh, LineRpc, 'session/request_input']]) {
  test(kind + ' adapter survives an approval request that arrives after its connection closed', async t => {
    const fixture = kind.split('-')[0];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-closed-'));
    let session;
    t.after(async () => {
      await session?.close(); // stop the fixture before removing its working directory
      assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir())); assert.ok(path.basename(home).startsWith('bridge-closed-'));
      removeTempDir(home);
    });
    const crashes = [];
    const onCrash = error => crashes.push(error);
    process.on('uncaughtException', onCrash); process.on('unhandledRejection', onCrash);
    t.after(() => { process.off('uncaughtException', onCrash); process.off('unhandledRejection', onCrash); });
    let rpc;
    const config = { runtime: { executable: process.execPath, prefixArgs: [path.resolve('test/fake-harness-rpc.mjs'), fixture] },
      versionPin: 'fixture-' + fixture, options: { policyVerified: true } };
    const adapter = factory(config, { rpcFactory: options => (rpc = new Rpc(options)) });
    session = await adapter.open({ home, cwd: home, jobId: 'closed', attemptId: 'attempt-closed', instructions: 'Fixture only.',
      model: { billing: fixture === 'codex' ? 'subscription' : 'api', model: fixture === 'codex' ? null : 'deepseek-flash' },
      gateway: { url: 'http://127.0.0.1:1/v1', token: 'sk-local-fixture' }, deadline: Date.now() + 20000 });
    // Simulate the race seen in production: the worker is gone but buffered stdout still delivers a permission request.
    rpc.closed = true;
    assert.doesNotThrow(() => rpc.consume(JSON.stringify({ jsonrpc: '2.0', id: 99, method,
      params: { toolCall: { title: 'webfetch', kind: 'fetch' } } }) + '\n'));
    const first = await session.events().next();
    assert.equal(first.value.type, 'approval.required'); // permission semantics unchanged: the goal still stops for a human
    assert.equal(first.value.payload.method, method);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(crashes, []);
  });
}