import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareVersions, expandPattern, findOnPath, resolveArgument, resolveHarnessRuntime, clearVersionCache } from '../src/harness/runtime-resolve.mjs';
import { probeBinary } from '../src/harness/process.mjs';
import { Registry } from '../src/harness/registry.mjs';
import { workerSnapshot } from '../src/core/context.mjs';
import { installedDshVersion } from '../adapters/dsh/account.mjs';

const exe = process.platform === 'win32' ? '.exe' : '';
function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-resolve-'));
  const put = (relative, text = 'x') => { const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  return { root, put };
}

test('version comparison orders releases, prereleases and unparseable text', () => {
  assert.ok(compareVersions('2.1.327 (Claude Code)', '2.1.322 (Claude Code)') > 0);
  assert.ok(compareVersions('codex-cli 0.168.0', 'codex-cli 0.167.0-alpha.3.2') > 0);
  assert.ok(compareVersions('0.167.0', '0.167.0-alpha.3.2') > 0);
  assert.ok(compareVersions('0.167.0-alpha.10', '0.167.0-alpha.9') > 0);
  assert.ok(compareVersions('opencode v2.0.40', 'opencode v2.0.32') > 0);
  assert.equal(compareVersions('f71a721e0e6193a9', '346c3d32ef2aec22'), 0);
});

test('wildcard expansion finds files under hash and version directories', () => {
  const { root, put } = tree();
  put('bin/aaa/codex' + exe); put('bin/bbb/codex' + exe); fs.mkdirSync(path.join(root, 'bin', 'empty'));
  const found = expandPattern(path.join(root, 'bin', '*', 'codex' + exe)).map(item => item.matched).sort();
  assert.deepEqual(found, ['aaa', 'bbb']);
  assert.deepEqual(expandPattern(path.join(root, 'missing', '*', 'x')), []);
  assert.equal(expandPattern('%BRIDGE_TEST_ROOT%/bin/aaa/codex' + exe, { BRIDGE_TEST_ROOT: root }).length, 1);
});

test('prefix argument wildcard picks the newest package version', () => {
  const { root, put } = tree();
  put('.pnpm/@deepseek-ai+dsh@0.2.1-rc.2_aaa/node_modules/@deepseek-ai/dsh/lib/bin.js');
  const newer = put('.pnpm/@deepseek-ai+dsh@0.2.2_bbb/node_modules/@deepseek-ai/dsh/lib/bin.js');
  put('.pnpm/@deepseek-ai+dsh@0.2.2_bbb/node_modules/@deepseek-ai/dsh/package.json', JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2' }));
  const pattern = path.join(root, '.pnpm', '@deepseek-ai+dsh@*', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  assert.equal(resolveArgument(pattern), newer);
  assert.equal(resolveArgument('--profile'), '--profile');
  assert.equal(installedDshVersion({ runtime: { prefixArgs: [pattern] }, versionPin: '0.2.1-rc.2' }), '0.2.2');
  assert.equal(installedDshVersion({ runtime: { prefixArgs: [path.join(root, 'none', 'bin.js')] } }), null);
});

test('PATH lookup only accepts real executables', () => {
  const { root, put } = tree();
  put('one/tool' + exe);
  if (process.platform === 'win32') put('two/other.cmd');
  const env = { PATH: [path.join(root, 'none'), path.join(root, 'one')].join(path.delimiter) };
  assert.equal(findOnPath('tool', env), path.join(root, 'one', 'tool' + exe));
  assert.equal(findOnPath('other', { PATH: path.join(root, 'two') }), null);
});

test('resolution follows an update to a new hash directory and survives a deleted configured path', () => {
  const { root, put } = tree();
  const old = put('bin/old/codex' + exe), fresh = put('bin/new/codex' + exe);
  const versions = new Map([[old, 'codex-cli 0.167.0'], [fresh, 'codex-cli 0.170.1']]);
  const config = { runtime: { executable: old, candidates: [path.join(root, 'bin', '*', 'codex' + exe)] } };
  let resolved = resolveHarnessRuntime(config, { versionOf: file => versions.get(file) ?? null });
  assert.equal(resolved.ok, true); assert.equal(resolved.executable, fresh); assert.equal(resolved.version, 'codex-cli 0.170.1'); assert.equal(resolved.changed, true);
  fs.rmSync(path.dirname(old), { recursive: true });
  resolved = resolveHarnessRuntime({ runtime: { executable: old, candidates: config.runtime.candidates } }, { versionOf: file => versions.get(file) ?? null });
  assert.equal(resolved.executable, fresh);
  // A broken newer candidate is skipped in favour of one that still runs.
  versions.set(fresh, null); put('bin/third/codex' + exe); versions.set(path.join(root, 'bin', 'third', 'codex' + exe), 'codex-cli 0.169.0');
  resolved = resolveHarnessRuntime(config, { versionOf: file => versions.get(file) ?? null });
  assert.equal(resolved.executable, path.join(root, 'bin', 'third', 'codex' + exe));
});

test('without working candidates the configured path is returned for the probe to report', () => {
  const resolved = resolveHarnessRuntime({ runtime: { executable: 'C:/nowhere/tool.exe', candidates: ['C:/nowhere/*/tool.exe', 'PATH:no-such-tool-xyz'] } }, { versionOf: () => null });
  assert.equal(resolved.ok, false); assert.equal(resolved.executable, 'C:/nowhere/tool.exe');
});

test('equal versions prefer the earlier candidate', () => {
  const { put } = tree();
  const first = put('a/tool' + exe), second = put('b/tool' + exe);
  const resolved = resolveHarnessRuntime({ runtime: { executable: second, candidates: [first] } }, { versionOf: () => '1.0.0' });
  assert.equal(resolved.executable, first);
});

test('real executable resolution reads --version from the binary', () => {
  clearVersionCache();
  const { put } = tree();
  const script = put('fake-cli.mjs', "console.log('fake-cli 3.4.5')");
  const resolved = resolveHarnessRuntime({ runtime: { executable: process.execPath, prefixArgs: [script] } });
  assert.equal(resolved.ok, true); assert.equal(resolved.version, 'fake-cli 3.4.5');
});

test('a version different from versionPin warns instead of blocking; strictVersion keeps the refusal', () => {
  clearVersionCache();
  const { put } = tree();
  const script = put('fake-cli.mjs', "console.log('fake-cli 9.9.9')");
  const runtime = { executable: process.execPath, prefixArgs: [script] };
  const loose = probeBinary({ runtime, versionPin: 'fake-cli 1.0.0' }, { turnCompletion: 'supported' });
  assert.equal(loose.ok, true); assert.equal(loose.version, 'fake-cli 9.9.9'); assert.equal(loose.pinnedVersion, 'fake-cli 1.0.0'); assert.ok(loose.versionWarning);
  assert.equal(probeBinary({ runtime: { ...runtime, strictVersion: true }, versionPin: 'fake-cli 1.0.0' }, {}).ok, false);
  assert.equal(probeBinary({ runtime }, {}).ok, true);
  assert.equal(probeBinary({ runtime: { executable: path.join(os.tmpdir(), 'missing-cli' + exe) }, versionPin: '1' }, {}).ok, false);
});

test('registry resolves the runtime at every job start and records it in the worker snapshot', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-registry-resolve-'));
  fs.mkdirSync(path.join(home, 'adapters'));
  fs.writeFileSync(path.join(home, 'adapters', 'fixture.mjs'), `export async function createAdapter(config) {
    const caps = { turnCompletion: 'supported', stopOwnedJob: 'supported', modelSelection: 'supported', usageReporting: 'supported', policyEnforcement: 'supported' };
    return { apiVersion: 'bridge.harness/v1', id: 'fixture', adapterVersion: '1', capabilities: caps,
      probe: () => ({ ok: true, version: config.installedVersion, executable: config.runtime.executable, capabilities: caps }), open: async () => ({}) };
  }`);
  const config = { schemaVersion: 'bridge.registry/v1',
    harnesses: { tool: { enabled: true, module: './adapters/fixture.mjs', apiVersion: 'bridge.harness/v1', versionPin: 'tool 1.0.0', runtime: { executable: 'C:/configured/tool.exe' } } },
    models: { m: { provider: 'p', model: 'x', billing: 'subscription' } }, workers: { w: { harness: 'tool', modelProfile: 'm' } },
    roles: { complex: { default: 'w' }, review: { default: 'w' }, integrate: { default: 'w' } }, budgetPools: {} };
  const registry = new Registry(home, config);
  let current = { ok: true, executable: 'C:/v1/tool.exe', prefixArgs: [], version: 'tool 1.0.0', source: 'C:/*/tool.exe', changed: true };
  registry.resolveRuntime = () => current;
  const first = await registry.resolve('w');
  assert.equal(first.probe.executable, 'C:/v1/tool.exe');
  assert.equal(first.worker.harness.runtime.executable, 'C:/configured/tool.exe');
  current = { ...current, executable: 'C:/v2/tool.exe', version: 'tool 2.0.0' };
  const second = await registry.resolve('w');
  assert.equal(second.probe.executable, 'C:/v2/tool.exe');
  assert.equal(second.worker.runtimeResolution.version, 'tool 2.0.0');
  const snapshotA = workerSnapshot(first.worker, first.adapter, first.probe, false, home);
  const snapshotB = workerSnapshot(second.worker, second.adapter, second.probe, false, home);
  assert.equal(snapshotB.runtime.executable, 'C:/v2/tool.exe');
  assert.equal(snapshotA.profileFingerprint, snapshotB.profileFingerprint);
});
