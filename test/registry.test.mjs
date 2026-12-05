import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/harness/registry.mjs';
import { removeTempDir } from './tmp.mjs';

test('an unknown product registers through one module and config without changing the scheduler', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-registry-'));
  t.after(() => { assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('bridge-registry-')); removeTempDir(home); });
  fs.mkdirSync(path.join(home, 'adapters'));
  fs.writeFileSync(path.join(home, 'adapters', 'new-product.mjs'), `export function createAdapter(config){return {
    apiVersion:'bridge.harness/v1',id:config.options?.adapterId ?? 'future-product',adapterVersion:'1.0.0',
    async probe(){return {ok:true,version:'future-1',capabilities:{turnCompletion:'supported',stopOwnedJob:'supported',modelSelection:'supported'}}},
    async open(){return {handle:{sessionId:'new-product-session'}}}
  }}\n`);
  const config = { schemaVersion: 'bridge.registry/v1', harnesses: { future: { enabled: true, module: './adapters/new-product.mjs', versionPin: 'future-1' } },
    models: { local: { billing: 'free', provider: 'local', model: 'test' } }, workers: { 'future-worker': { harness: 'future', modelProfile: 'local' } },
    roles: { complex: { default: 'future-worker' }, review: { default: 'future-worker' }, integrate: { default: 'future-worker' } }, budgetPools: {} };
  const registry = new Registry(home, config);
  const { adapter, probe } = await registry.resolve(registry.route('complex'));
  assert.equal(adapter.id, 'future-product'); assert.equal(probe.version, 'future-1');
  assert.equal((await adapter.open({})).handle.sessionId, 'new-product-session');
  const escaping = structuredClone(config); escaping.harnesses.future.module = '../outside.mjs';
  const outside = new Registry(home, escaping); await assert.rejects(outside.resolve('future-worker'));
  const unknown = structuredClone(config); unknown.workers['future-worker'].modelProfile = 'absent';
  assert.throws(() => new Registry(home, unknown), /references/);
  const profiles = structuredClone(config);
  profiles.harnesses.other = { ...profiles.harnesses.future, options: { adapterId: 'same-product-other-profile' } };
  profiles.workers.other = { harness: 'other', modelProfile: 'local' };
  const registryProfiles = new Registry(home, profiles);
  assert.equal((await registryProfiles.resolve('future-worker')).adapter.id, 'future-product');
  assert.equal((await registryProfiles.resolve('other')).adapter.id, 'same-product-other-profile');
});
