import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createPathGuard } from '../adapters/dsh/path-guard.mjs';
import { createAdapter } from '../adapters/dsh/index.mjs';
import { normalizeRuntimeAccess, resolveRuntimeAccess } from '../src/core/runtime-access.mjs';
import { removeTempDir } from './tmp.mjs';
test('DSH file profile confines reads and edits, protects credentials and denies shells and escalations', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dsh-policy-')), root = path.join(base, 'workspace'); fs.mkdirSync(root);
  t.after(() => { assert.equal(path.dirname(base), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(base).startsWith('bridge-dsh-policy-')); removeTempDir(base); });
  const guard = createPathGuard(root), run = (name, file, extra = {}) => guard({ name, arguments: { file_path: file, ...extra } });
  assert.equal(run('read', 'source.mjs'), undefined); assert.equal(run('write', 'subdir/new.mjs'), undefined);
  assert.match(run('read', '../outside'), /outside/); assert.match(run('read', '.env'), /Protected/);
  assert.match(run('write', '.git'), /Protected/); assert.match(run('bash', 'source.mjs'), /only/);
  assert.match(run('edit', 'source.mjs', { sandbox_permissions: 'require_escalated' }), /escalation/);
  assert.match(createPathGuard(root, true)({ name: 'write', arguments: { file_path: 'source.mjs' } }), /read-only/);
  const outside = path.join(base, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(run('write', 'linked/new.txt'), /Symlink/);
});
test('DSH web_fetch is opt-in, public http(s) only, and never in read-only sessions', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dsh-policy-')), root = path.join(base, 'workspace'); fs.mkdirSync(root);
  t.after(() => { assert.equal(path.dirname(base), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(base).startsWith('bridge-dsh-policy-')); removeTempDir(base); });
  const web = createPathGuard(root, false, true), fetchWith = (guard, url, extra = {}) => guard({ name: 'web_fetch', arguments: { url, ...extra } });
  assert.equal(fetchWith(web, 'https://example.com/docs?q=1'), undefined);
  assert.equal(fetchWith(web, 'http://example.com/'), undefined);
  assert.match(fetchWith(createPathGuard(root), 'https://example.com/'), /not permitted/);
  assert.match(fetchWith(createPathGuard(root, true, true), 'https://example.com/'), /not permitted/);
  assert.match(fetchWith(web, 'file:///C:/Windows/win.ini'), /http/);
  assert.match(fetchWith(web, 'ftp://example.com/x'), /http/);
  assert.match(fetchWith(web, 'https://user:secret@example.com/'), /credentials/);
  assert.match(fetchWith(web, 'not a url'), /Invalid URL/);
  assert.match(web({ name: 'web_fetch', arguments: {} }), /URL/);
  assert.match(fetchWith(web, 'https://example.com/', { sandbox_permissions: 'require_escalated' }), /escalation/);
  assert.match(web({ name: 'bash', arguments: { command: 'dir' } }), /only/);
  assert.match(web({ name: 'pwsh', arguments: { command: 'dir' } }), /only/);
  assert.match(web({ name: 'web_search', arguments: { query: 'x' } }), /only/);
  assert.equal(web({ name: 'read', arguments: { file_path: 'a.txt' } }), undefined);
  assert.match(web({ name: 'read', arguments: { file_path: '.env' } }), /Protected/);
});
test('DSH patch adds web fetch rows only for writable sessions and keeps shells disabled', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dsh-policy-'));
  try {
    const patchFor = async readOnly => {
      let patch;
      const adapter = createAdapter({ runtime: { executable: 'unused' }, options: { policyVerified: true } }, {
        rpcFactory: ({ args }) => { patch = JSON.parse(fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8')); throw new Error('captured'); }
      });
      await assert.rejects(adapter.open({ home: base, cwd: base, attemptId: 'patch-' + readOnly, readOnly,
        gateway: { url: 'http://127.0.0.1:9/v1', token: 'fixture' }, model: { model: 'fixture-model' } }), /captured/);
      return patch;
    };
    const inserted = patch => patch.filter(row => row.insert).flatMap(row => row.insert);
    const write = await patchFor(false), review = await patchFor(true);
    assert.deepEqual(inserted(write).map(row => row.id), ['web', 'web-fetch-http', 'tool-web', 'bridge-path-guard']);
    assert.deepEqual(inserted(write).find(row => row.id === 'tool-web').config, { search: false, fetch: true });
    assert.equal(inserted(write).find(row => row.id === 'web').config.fetchProvider, 'http');
    assert.equal(inserted(write).at(-1).config.allowWebFetch, true);
    assert.deepEqual(inserted(review).map(row => row.id), ['bridge-path-guard']);
    assert.equal(inserted(review)[0].config.allowWebFetch, false);
    for (const patch of [write, review]) for (const id of ['persistent-bash', 'persistent-pwsh']) assert.equal(patch.find(row => row.id === id)?.disabled, true);
  } finally { assert.equal(path.dirname(base), fs.realpathSync(os.tmpdir())); assert.ok(path.basename(base).startsWith('bridge-dsh-policy-')); removeTempDir(base); }
});

test('standard policyVerified registration admits host runtime and passes raw grants to its guard', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dsh-policy-'));
  t.after(() => { assert.equal(path.dirname(base), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(base).startsWith('bridge-dsh-policy-')); removeTempDir(base); });
  const config = { runtime: { executable: process.execPath, prefixArgs: [path.resolve('test/fake-harness-rpc.mjs'), 'dsh'] },
    versionPin: 'fixture-dsh', options: { privateRuntimePerJob: true, profileRef: 'sdk-minimal', policyVerified: true } };
  let patch;
  const adapter = createAdapter(config, { rpcFactory: ({ args }) => {
    patch = JSON.parse(fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8'));
    throw new Error('captured');
  } });
  assert.equal((await adapter.probe()).capabilities.hostRuntimeAccess, 'supported');
  const unverified = createAdapter({ ...config, options: {} });
  assert.equal((await unverified.probe()).capabilities.hostRuntimeAccess, 'unknown');
  const grant = resolveRuntimeAccess({ root: base, runtimeAccess: normalizeRuntimeAccess({ enabled: true,
    commands: ['npm run dev'], allowLocalhost: true, localhostPorts: [3000] }) });
  const context = { home: base, cwd: base, attemptId: 'host-runtime', runtimeAccess: grant,
    gateway: { url: 'http://127.0.0.1:9/v1', token: 'fixture' }, model: { model: 'fixture-model' } };
  await assert.rejects(adapter.open(context), /captured/);
  for (const id of ['persistent-bash', 'persistent-pwsh']) assert.equal(patch.find(row => row.id === id).disabled, false);
  const guardConfig = patch.flatMap(row => row.insert ?? []).find(row => row.id === 'bridge-path-guard').config;
  assert.equal(guardConfig.hostRuntime.root, grant.root);
  assert.deepEqual(guardConfig.hostRuntime.commands, ['npm run dev']);
  const guard = createPathGuard(base, false, true, guardConfig.hostRuntime);
  assert.equal(guard({ name: 'bash', arguments: { command: grant.localhostCommandLines[0] } }), undefined);
  await assert.rejects(adapter.open({ ...context, readOnly: true }), /read-only/);
  await assert.rejects(unverified.open(context), /not been verified/);
});
