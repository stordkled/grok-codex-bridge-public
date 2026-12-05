import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAdapter as codex } from '../adapters/codex-app-server/index.mjs';
import { createAdapter as opencode } from '../adapters/opencode-v2/index.mjs';
import { createAdapter as dsh } from '../adapters/dsh/index.mjs';
import { checkAdapter, checkProbe } from '../src/harness/contracts.mjs';
import { removeTempDir } from './tmp.mjs';

for (const [kind, factory] of [['codex', codex], ['opencode', opencode], ['dsh', dsh]]) {
  test(kind + ' normalizes real subprocess protocol, completion and owned shutdown', async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-adapter-'));
    t.after(() => {
      assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir())); assert.ok(path.basename(home).startsWith('bridge-adapter-'));
      removeTempDir(home);
    });
    const config = { runtime: { executable: process.execPath, prefixArgs: [path.resolve('test/fake-harness-rpc.mjs'), kind] },
      versionPin: 'fixture-' + kind, options: { policyVerified: true } };
    const adapter = checkAdapter(factory(config));
    checkProbe(await adapter.probe(), kind !== 'codex');
    const session = await adapter.open({ home, cwd: home, jobId: 'one', attemptId: 'attempt-1', instructions: 'Only inspect the fixture.',
      model: { billing: kind === 'codex' ? 'subscription' : 'api', model: kind === 'codex' ? null : 'deepseek-flash' },
      gateway: { url: 'http://127.0.0.1:1/v1', token: 'sk-local-fixture' }, deadline: Date.now() + 20000 });
    t.after(() => session.close());
    const events = [];
    const consume = (async () => {
      for await (const event of session.events()) {
        events.push(event); if (event.type === 'turn.finished') return;
      }
    })();
    await session.startTurn({ turnId: 'turn-1', text: 'Inspect fixture' }); await consume;
    assert.equal(events.at(-1).payload.status, 'completed');
    assert.ok(events.some(event => event.type.startsWith('message.')));
    assert.ok(events.every(event => event.jobId === 'one' && event.attemptId === 'attempt-1' && event.turnId === 'turn-1'));
    assert.equal((await session.cancel({ reason: 'Contract test', deadlineMs: 2000 })).stopped, true);
  });
}
test('unknown capabilities cannot be used as successful paid adapter admission', () => {
  assert.throws(() => checkProbe({ ok: true, capabilities: { turnCompletion: 'supported', stopOwnedJob: 'unknown' } }), /stopOwnedJob/);
  assert.throws(() => checkProbe({ ok: true, capabilities: { turnCompletion: 'supported', stopOwnedJob: 'supported', modelSelection: 'supported',
    meteredGateway: 'unknown' } }, true), /gateway/);
});
