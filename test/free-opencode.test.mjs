import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAdapter } from '../adapters/opencode-v2/index.mjs';
import { removeTempDir } from './tmp.mjs';

test('free OpenCode uses only its keyless built-in model and private configuration, including background agents', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-free-'));
  t.after(() => { assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir())); assert.ok(path.basename(home).startsWith('bridge-free-')); removeTempDir(home); });
  let checked = false;
  const adapter = createAdapter({ runtime: { executable: process.execPath, prefixArgs: [path.resolve('test/fake-harness-rpc.mjs'), 'opencode'] }, versionPin: 'fixture-opencode' }, {
    freeModelCheck: async (_config, { env }) => {
      checked = true;
      assert.equal(env.OPENCODE_API_KEY, undefined); assert.equal(env.DEEPSEEK_API_KEY, undefined);
      const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
      assert.equal(config.model, 'opencode/deepseek-v4.1-flash-free');
      assert.deepEqual(config.providers, {}); assert.equal(config.share, 'disabled');
      for (const agent of ['title', 'summary', 'compaction']) assert.equal(config.agents[agent].model, config.model);
      assert.ok(config.policies.some(rule => rule.action === 'provider.use' && rule.resource === 'opencode' && rule.effect === 'allow'));
      assert.ok(env.XDG_DATA_HOME.startsWith(home));
    }
  });
  const session = await adapter.open({ home, cwd: home, jobId: 'child', attemptId: 'free-test',
    model: { billing: 'free', provider: 'opencode', model: 'deepseek-v4.1-flash-free' }, instructions: 'Fixture only.', deadline: Date.now() + 10000 });
  t.after(() => session.close());
  assert.equal(checked, true);
  await session.cancel();
});
test('unavailable free pricing stops before any ACP process; another model cannot masquerade as free', async () => {
  let spawned = false;
  const adapter = createAdapter({ runtime: { executable: 'unused' } }, {
    rpcFactory: () => { spawned = true; throw new Error('Must not spawn'); },
    freeModelCheck: async () => { throw new Error('Free offer ended'); }
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-free-'));
  try {
    const context = { home, cwd: home, attemptId: 'ended', model: { billing: 'free', provider: 'opencode', model: 'deepseek-v4.1-flash-free' } };
    await assert.rejects(adapter.open(context), /Free offer ended/);
    await assert.rejects(adapter.open({ ...context, model: { ...context.model, model: 'paid-model' } }), /registered/);
    assert.equal(spawned, false);
  } finally { assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir())); assert.ok(path.basename(home).startsWith('bridge-free-')); removeTempDir(home); }
});
test('OpenCode profile allows public web fetch outside reviews; shell and web search stay denied', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-free-'));
  try {
    const capture = async readOnly => {
      let captured;
      const adapter = createAdapter({ runtime: { executable: 'unused' } }, {
        rpcFactory: () => { throw new Error('Must not spawn'); },
        freeModelCheck: async (_config, { env }) => { captured = JSON.parse(env.OPENCODE_CONFIG_CONTENT); throw new Error('captured'); }
      });
      await assert.rejects(adapter.open({ home, cwd: home, attemptId: 'web-' + readOnly, readOnly,
        model: { billing: 'free', provider: 'opencode', model: 'deepseek-v4.1-flash-free' } }), /captured/);
      return captured;
    };
    // OpenCode applies the last matching permission rule.
    const effect = (config, action, resource = '*') => config.permissions.filter(rule => rule.action === action && rule.resource === resource).at(-1)?.effect;
    const toolDenied = (config, resource) => config.policies.some(rule => rule.action === 'tool.use' && rule.resource === resource && rule.effect === 'deny');
    const write = await capture(false), review = await capture(true);
    assert.equal(effect(write, 'webfetch'), 'allow');
    assert.equal(effect(review, 'webfetch'), 'deny');
    assert.equal(toolDenied(write, 'webfetch:*'), false);
    assert.equal(toolDenied(review, 'webfetch:*'), true);
    assert.equal(effect(write, 'webfetch', '*://localhost*'), 'deny');
    assert.equal(effect(write, 'webfetch', 'file:*'), 'deny');
    for (const config of [write, review]) {
      assert.equal(effect(config, 'shell'), 'deny'); assert.equal(effect(config, 'websearch'), 'deny');
      for (const resource of ['shell:*', 'websearch:*', 'external_directory:*', 'subagent:*']) assert.equal(toolDenied(config, resource), true, resource);
    }
  } finally { assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir())); assert.ok(path.basename(home).startsWith('bridge-free-')); removeTempDir(home); }
});
