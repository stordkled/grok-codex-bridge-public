import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Engine } from '../src/engine.mjs';
import { CodexRpc } from '../src/protocol.mjs';
import { loadConfig, endpoint, rootsOverlap, sanitize } from '../src/config.mjs';
import { serve } from '../src/service.mjs';
import { send } from '../src/control.mjs';
import { checkProject, publishProject, publishPreflight, resolvePublishTarget, fingerprint, runCommand } from '../src/publish.mjs';
import { removeTempDir } from './tmp.mjs';

const fixture = path.resolve('test/fake-app-server.mjs');
const cleanupTasks = new WeakMap();
function cleanup(config, action) { cleanupTasks.get(config).push(action); }
function workspace(t, projects = 1) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-codex-test-'));
  const cleanups = [];
  t.after(async () => {
    for (const action of cleanups.reverse()) await action();
    // Delete only the exact temporary workspace created by this test.
    assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('grok-codex-test-'));
    removeTempDir(home);
  });
  const config = { maxConcurrent: 5, limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 60 },
    codex: { executable: 'auto', model: null }, projects: {} };
  for (let i = 0; i < projects; i++) {
    fs.mkdirSync(path.join(home, 'p' + i));
    config.projects['p' + i] = { root: './p' + i,
      checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false } };
  }
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify(config));
  const loaded = loadConfig(home);
  cleanupTasks.set(loaded, cleanups);
  return { home, config: loaded };
}
async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await new Promise(r => setTimeout(r, 10)); }
  assert.fail('Timed out waiting for expected state');
}
class FakeRpc extends EventEmitter {
  constructor() { super(); this.calls = []; this.turn = 0; this.replies = []; }
  async initialize() {}
  async request(method, params) {
    this.calls.push({ method, params });
    if (method === 'account/read') return { account: { type: 'chatgpt' } };
    if (method === 'thread/start') return { thread: { id: 't' } };
    if (method === 'turn/start') return { turn: { id: 'n' + (++this.turn) } };
    return {};
  }
  reply(id, result) { this.replies.push({ id, result }); }
  write(value) { this.replies.push(value); }
  async close() {}
  finish(status = 'completed') {
    this.emit('notification', { method: 'turn/completed', params: { threadId: 't', turn: { id: 'n' + this.turn, status } } });
  }
}
function makeEngine(t, config, overrides = {}) {
  const rpcs = [];
  const engine = new Engine(config, { rpcFactory: () => { const rpc = new FakeRpc(); rpcs.push(rpc); return rpc; },
    fingerprintFn: async () => 'same', ...overrides });
  cleanup(config, () => engine.shutdown());
  return { engine, rpcs };
}

test('single job: real JSON-RPC subprocess, independent failed checks, continuation, completion', async t => {
  const { home, config } = workspace(t);
  const root = config.projects.p0.root;
  fs.writeFileSync(path.join(root, 'sum.mjs'), 'export const sum = (a,b) => a-b;\n');
  fs.writeFileSync(path.join(root, 'sum.test.mjs'),
    "import {sum} from './sum.mjs'; import assert from 'node:assert/strict'; assert.equal(sum(2,3),5);\n");
  config.projects.p0.checks = [{ command: '$node', args: ['sum.test.mjs'] }];
  const engine = new Engine(config, { rpcFactory: options => new CodexRpc({
    ...options, executable: process.execPath, args: [fixture] }) });
  cleanup(config, () => engine.shutdown());
  const job = engine.submit('p0', 'Fix the addition function, preserving the tests');
  await until(() => job.status === 'awaiting_review');
  await engine.review(job.id, 'complete', 'Worker says done; verify tests');
  await until(() => job.status === 'awaiting_review' && job.checks);
  assert.equal(job.checks.ok, false);
  await engine.review(job.id, 'continue', 'FAKE_FIX: implement addition');
  await until(() => job.status === 'awaiting_review');
  await engine.review(job.id, 'complete', 'Addition corrected; independent checks must pass');
  await until(() => job.status === 'completed' && engine.runtimes.size === 0);
  assert.equal(job.followups, 1);
  assert.equal(job.checks.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.bridge/state.json'))).jobs[0].status, 'completed');
});

test('after single-job validation: at most five active jobs; overlapping roots are serialized', async t => {
  const { config } = workspace(t, 6);
  config.projects.alias = { ...config.projects.p0 };
  const { engine, rpcs } = makeEngine(t, config);
  const first = engine.submit('p0', 'first');
  const same = engine.submit('alias', 'same files');
  const others = Array.from({ length: 5 }, (_, i) => engine.submit('p' + (i + 1), 'independent'));
  await until(() => rpcs.length === 5 && first.status === 'running');
  assert.equal(same.status, 'queued');
  assert.equal(others[4].status, 'queued');
  assert.equal(engine.runtimes.size, 5);
  await engine.cancel(first.id);
  await until(() => same.status === 'running');
  assert.equal(engine.runtimes.size, 5);
  assert.equal(others[4].status, 'queued');
  assert.equal(rootsOverlap(config.projects.p0.root, path.join(config.projects.p0.root, 'nested')), true);
});

test('repeated supervisor calls cannot create duplicate turns', async t => {
  const { config } = workspace(t);
  const { engine, rpcs } = makeEngine(t, config);
  const job = engine.submit('p0', 'one goal');
  await until(() => job.status === 'running');
  rpcs[0].finish();
  await until(() => job.status === 'awaiting_review');
  const result = await Promise.allSettled([
    engine.review(job.id, 'continue', 'next'), engine.review(job.id, 'continue', 'duplicate')
  ]);
  assert.equal(result.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(rpcs[0].turn, 2);
  rpcs[0].finish();
  await until(() => job.status === 'awaiting_review');
  await assert.rejects(engine.review(job.id, 'continue', 'old reply', 'n1'), /Stale supervisor/);
});

test('idempotent submission recovers the same job after a lost reply', async t => {
  const { config } = workspace(t);
  const { engine } = makeEngine(t, config);
  const a = engine.submit('p0', 'same goal', 'request-1');
  const b = engine.submit('p0', 'same goal', 'request-1');
  assert.equal(a.id, b.id);
  assert.equal(engine.state.jobs.length, 1);
  assert.throws(() => engine.submit('p0', 'different goal', 'request-1'), /different project/);
});

test('three no-progress turns stop and no further automatic continuation is accepted', async t => {
  const { config } = workspace(t);
  const { engine, rpcs } = makeEngine(t, config);
  const job = engine.submit('p0', 'one goal');
  for (let i = 0; i < 3; i++) {
    await until(() => job.status === 'running');
    rpcs[0].finish();
    await until(() => job.status !== 'running' && job.status !== 'checking');
    if (i < 2) await engine.review(job.id, 'continue', 'try again within goal');
  }
  assert.equal(job.status, 'needs_attention');
  assert.match(job.reason, /No filesystem progress/);
  await assert.rejects(engine.review(job.id, 'continue', 'bypass limit'), /Only awaiting_review/);
});

test('ten follow-ups are allowed, eleventh stops; completion after tenth remains possible', async t => {
  const { config } = workspace(t);
  let changed = 0;
  const { engine, rpcs } = makeEngine(t, config, { fingerprintFn: async () => String(changed++) });
  const job = engine.submit('p0', 'bounded goal');
  for (let i = 0; i < 11; i++) {
    await until(() => job.status === 'running'); rpcs[0].finish();
    await until(() => job.status === 'awaiting_review');
    await engine.review(job.id, 'continue', 'next within goal');
  }
  assert.equal(job.followups, 10);
  assert.equal(job.status, 'needs_attention');
  assert.match(job.reason, /Follow-up limit/);
});

test('wall clock limit also applies while awaiting supervisor', async t => {
  const { config } = workspace(t);
  let time = 1000;
  const { engine, rpcs } = makeEngine(t, config, { now: () => time });
  const job = engine.submit('p0', 'timed goal');
  await until(() => job.status === 'running'); rpcs[0].finish();
  await until(() => job.status === 'awaiting_review');
  time += 60 * 60000;
  await engine.review(job.id, 'complete', 'done');
  assert.equal(job.status, 'needs_attention');
  assert.match(job.reason, /Time limit/);
});

test('approval requests stop the task; cancelled/failed turns are not successes', async t => {
  const { config } = workspace(t);
  const { engine, rpcs } = makeEngine(t, config);
  const job = engine.submit('p0', 'approval case');
  await until(() => job.status === 'running');
  rpcs[0].emit('request', { id: 91, method: 'item/fileChange/requestApproval', params: { reason: 'Outside workspace' } });
  await until(() => job.status === 'needs_attention');
  assert.deepEqual(rpcs[0].replies[0], { id: 91, result: { decision: 'cancel' } });
  await until(() => engine.runtimes.size === 0);
  const failed = engine.submit('p0', 'failure case');
  await until(() => failed.status === 'running'); rpcs[1].finish('failed');
  await until(() => failed.status === 'needs_attention');
  assert.equal(failed.checks, undefined);
});

test('a paid API-key login is not used as a fallback', async t => {
  const { config } = workspace(t);
  const { engine } = makeEngine(t, config, { rpcFactory: () => {
    const rpc = new FakeRpc();
    rpc.request = async method => method === 'account/read' ? { account: { type: 'apiKey' } } : {};
    return rpc;
  } });
  const job = engine.submit('p0', 'subscription only');
  await until(() => job.status === 'needs_attention');
  assert.match(job.reason, /does not fall back/);
});

test('restart marks in-flight publication for inspection rather than republishing', async t => {
  const { home, config } = workspace(t);
  fs.mkdirSync(path.join(home, '.bridge'));
  fs.writeFileSync(path.join(home, '.bridge/state.json'), JSON.stringify({ version: 1, jobs: [{
    id: 'old', project: 'p0', goal: 'publish once', status: 'publishing', events: [],
    publication: [{ step: 'pushed' }]
  }] }));
  const { engine } = makeEngine(t, config);
  assert.equal(engine.get('old').status, 'needs_attention');
  assert.equal(engine.get('old').publication.length, 1);
  assert.equal(engine.runtimes.size, 0);
});

test('local IPC rejects invalid token and supports real lifecycle/status requests', async t => {
  const { home, config } = workspace(t);
  const service = await serve(home);
  cleanup(config, () => service.stop());
  assert.equal((await send(home, 'ping')).running, true);
  assert.equal((await send(home, 'status')).maxConcurrent, 5);
  const reply = await new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint(home)); let data = '';
    socket.on('connect', () => socket.write(JSON.stringify({ token: 'wrong', op: 'submit', args: {} }) + '\n'));
    socket.on('data', chunk => { data += chunk; }); socket.on('error', reject);
    socket.on('end', () => resolve(JSON.parse(data)));
  });
  assert.equal(reply.ok, false); assert.equal(reply.error, 'Unauthorized');
});

test('configuration boundaries and redaction', t => {
  const { home } = workspace(t);
  const file = path.join(home, 'bridge.config.json');
  const raw = JSON.parse(fs.readFileSync(file));
  raw.maxConcurrent = 13; fs.writeFileSync(file, JSON.stringify(raw));
  assert.throws(() => loadConfig(home), /maxConcurrent/);
  raw.maxConcurrent = 12;
  raw.limits.maxMinutes = 481; fs.writeFileSync(file, JSON.stringify(raw));
  assert.throws(() => loadConfig(home), /maxMinutes/);
  raw.limits.maxMinutes = 240; fs.writeFileSync(file, JSON.stringify(raw));
  assert.equal(loadConfig(home).limits.maxMinutes, 240);
  raw.billing = { mode: 'automatic' }; fs.writeFileSync(file, JSON.stringify(raw));
  assert.throws(() => loadConfig(home), /billing.mode/);
  raw.billing = { mode: 'observe' };
  // Listing publish paths opts a registered project into publishing without
  // repeating enabled:true.
  raw.projects.p0.publish = { paths: ['source.txt'], branch: 'main' };
  fs.writeFileSync(file, JSON.stringify(raw));
  const upgraded = loadConfig(home);
  assert.equal(upgraded.projects.p0.publish.enabled, true);
  assert.equal(upgraded.billing.mode, 'observe');
  raw.projects.p0.publish = { paths: ['source.txt'], enabled: false };
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.equal(loadConfig(home).projects.p0.publish.enabled, false);
  raw.projects.p0.publish = { enabled: true, branch: 'main', remote: 'expected', paths: ['../private'] };
  fs.writeFileSync(file, JSON.stringify(raw)); assert.throws(() => loadConfig(home), /explicit relative/);
  assert.deepEqual(sanitize({ access_token: 123, output: 'Bearer secret-value' }),
    { access_token: '[REDACTED]', output: 'Bearer [REDACTED]' });
});

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
test('auto-publication: registered branch/remote, local commit and real push to an isolated bare repository', async t => {
  const { home, config } = workspace(t);
  const root = config.projects.p0.root, bare = path.join(home, 'remote.git');
  git(home, 'init', '--bare', bare); git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Bridge Test'); git(root, 'config', 'user.email', 'bridge-test@example.invalid');
  fs.writeFileSync(path.join(root, 'source.txt'), 'before');
  git(root, 'add', 'source.txt'); git(root, 'commit', '-m', 'initial');
  git(root, 'remote', 'add', 'origin', bare); git(root, 'push', '-u', 'origin', 'main');
  const project = { ...config.projects.p0, publish: { enabled: true, remote: bare, branch: 'main', paths: ['source.txt'] } };
  const baseHead = await publishPreflight(project);
  fs.writeFileSync(path.join(root, 'source.txt'), 'after');
  const checked = await checkProject(project);
  assert.equal(checked.ok, true);
  const steps = [];
  const result = await publishProject(project, { job: { id: 'test', baseHead }, record: step => steps.push(step) });
  assert.equal(result.published, true);
  assert.deepEqual(steps, ['committed', 'pushed']);
  assert.equal(git(bare, 'show', 'main:source.txt'), 'after');
  await assert.rejects(publishPreflight({ ...project, publish: { ...project.publish, remote: 'different' } }), /push URL/);
  await assert.rejects(publishProject(project, { job: { id: 'again', baseHead }, record: () => {} }), /HEAD changed/);
});

test('publication commits only registered paths and leaves unrelated local changes intact', async t => {
  const { home, config } = workspace(t);
  const root = config.projects.p0.root, bare = path.join(home, 'remote.git');
  git(home, 'init', '--bare', bare); git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Bridge Test'); git(root, 'config', 'user.email', 'bridge-test@example.invalid');
  fs.writeFileSync(path.join(root, 'source.txt'), 'before');
  git(root, 'add', 'source.txt'); git(root, 'commit', '-m', 'initial'); git(root, 'remote', 'add', 'origin', bare);
  const project = { ...config.projects.p0, publish: { enabled: true, remote: bare, branch: 'main', paths: ['source.txt'] } };
  const baseHead = await publishPreflight(project);
  fs.writeFileSync(path.join(root, 'source.txt'), 'after'); fs.writeFileSync(path.join(root, 'other.txt'), 'keep');
  const steps = [];
  const result = await publishProject(project, { job: { id: 'test', baseHead }, record: step => steps.push(step) });
  assert.equal(result.published, true);
  assert.deepEqual(steps, ['committed', 'pushed']);
  assert.equal(git(bare, 'show', 'main:source.txt'), 'after');
  assert.equal(git(root, 'status', '--porcelain'), '?? other.txt');
  assert.equal(fs.readFileSync(path.join(root, 'other.txt'), 'utf8'), 'keep');
});

test('publication resolves an omitted branch and remote from the project repository', async t => {
  const { home, config } = workspace(t);
  const root = config.projects.p0.root, bare = path.join(home, 'remote.git');
  git(home, 'init', '--bare', bare); git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Bridge Test'); git(root, 'config', 'user.email', 'bridge-test@example.invalid');
  fs.writeFileSync(path.join(root, 'source.txt'), 'before');
  git(root, 'add', 'source.txt'); git(root, 'commit', '-m', 'initial'); git(root, 'remote', 'add', 'origin', bare);
  const project = { ...config.projects.p0, publish: { enabled: true, paths: ['source.txt'] } };
  const target = await resolvePublishTarget(project);
  assert.equal(target.branch, 'main'); assert.equal(target.remoteUrl, bare); assert.equal(target.remoteName, 'origin');
  const baseHead = await publishPreflight(project);
  fs.writeFileSync(path.join(root, 'source.txt'), 'after');
  const result = await publishProject(project, { job: { id: 'defaults', baseHead }, record: () => {} });
  assert.equal(result.published, true);
  assert.equal(git(bare, 'show', 'main:source.txt'), 'after');
});

test('publication refuses credential-like files even when they are listed in publish.paths', async t => {
  const { home, config } = workspace(t);
  const root = config.projects.p0.root, bare = path.join(home, 'remote.git');
  git(home, 'init', '--bare', bare); git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Bridge Test'); git(root, 'config', 'user.email', 'bridge-test@example.invalid');
  fs.writeFileSync(path.join(root, 'source.txt'), 'before');
  git(root, 'add', 'source.txt'); git(root, 'commit', '-m', 'initial'); git(root, 'remote', 'add', 'origin', bare);
  const project = { ...config.projects.p0, publish: { enabled: true, remote: bare, branch: 'main', paths: ['source.txt', '.env'] } };
  const baseHead = await publishPreflight(project);
  fs.writeFileSync(path.join(root, 'source.txt'), 'after'); fs.writeFileSync(path.join(root, '.env'), 'TOKEN=never-publish\n');
  await assert.rejects(publishProject(project, { job: { id: 'secret', baseHead }, record: () => {} }), /credentials or key material/);
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '');
  assert.equal(fs.readFileSync(path.join(root, '.env'), 'utf8'), 'TOKEN=never-publish\n');
});

test('preflight sees an unstaged modification whose porcelain line starts with a space', async t => {
  const { home, config } = workspace(t);
  const root = config.projects.p0.root, bare = path.join(home, 'remote.git');
  git(home, 'init', '--bare', bare); git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Bridge Test'); git(root, 'config', 'user.email', 'bridge-test@example.invalid');
  fs.writeFileSync(path.join(root, 'source.txt'), 'before');
  git(root, 'add', 'source.txt'); git(root, 'commit', '-m', 'initial'); git(root, 'remote', 'add', 'origin', bare);
  const project = { ...config.projects.p0, publish: { enabled: true, branch: 'main', paths: ['source.txt'] } };
  fs.writeFileSync(path.join(root, 'source.txt'), 'dirty');
  await assert.rejects(publishPreflight(project), /Uncommitted changes inside publish\.paths/);
});

test('preflight refuses a configured publish branch that is not checked out', async t => {
  const { home, config } = workspace(t);
  const root = config.projects.p0.root, bare = path.join(home, 'remote.git');
  git(home, 'init', '--bare', bare); git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Bridge Test'); git(root, 'config', 'user.email', 'bridge-test@example.invalid');
  fs.writeFileSync(path.join(root, 'source.txt'), 'before');
  git(root, 'add', 'source.txt'); git(root, 'commit', '-m', 'initial'); git(root, 'remote', 'add', 'origin', bare);
  const project = { ...config.projects.p0, publish: { enabled: true, branch: 'release', paths: ['source.txt'] } };
  await assert.rejects(publishPreflight(project), /Publishing branch mismatch/);
});

test('publication refuses credential files inside quoted non-ASCII paths', async t => {
  const { home, config } = workspace(t);
  const root = config.projects.p0.root, bare = path.join(home, 'remote.git');
  git(home, 'init', '--bare', bare); git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Bridge Test'); git(root, 'config', 'user.email', 'bridge-test@example.invalid');
  fs.writeFileSync(path.join(root, 'source.txt'), 'before');
  git(root, 'add', 'source.txt'); git(root, 'commit', '-m', 'initial'); git(root, 'remote', 'add', 'origin', bare);
  const project = { ...config.projects.p0, publish: { enabled: true, branch: 'main', paths: ['source.txt', '日本語'] } };
  const baseHead = await publishPreflight(project);
  fs.writeFileSync(path.join(root, 'source.txt'), 'after');
  fs.mkdirSync(path.join(root, '日本語'));
  fs.writeFileSync(path.join(root, '日本語', '.env'), 'TOKEN=never-publish\n');
  await assert.rejects(publishProject(project, { job: { id: 'quoted-secret', baseHead }, record: () => {} }),
    /credentials or key material/);
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '');
  assert.equal(fs.readFileSync(path.join(root, '日本語', '.env'), 'utf8'), 'TOKEN=never-publish\n');
});

test('tested file fingerprint survives staging and detects modifications', async t => {
  const { config } = workspace(t);
  const root = config.projects.p0.root;
  git(root, 'init', '-b', 'main');
  fs.writeFileSync(path.join(root, 'new.txt'), 'one');
  const first = await fingerprint(root);
  git(root, 'add', 'new.txt');
  assert.equal(await fingerprint(root), first);
  fs.writeFileSync(path.join(root, 'new.txt'), 'two');
  assert.notEqual(await fingerprint(root), first);
});

test('cancelling a command waits for its process to exit', async t => {
  const { config } = workspace(t);
  const abort = new AbortController();
  let spawned;
  const result = runCommand({ command: '$node', args: ['-e', 'setInterval(()=>{},1000)'] },
    config.projects.p0.root, { signal: abort.signal, onChild: child => { spawned = child; } });
  await until(() => Boolean(spawned?.pid));
  abort.abort();
  const stopped = await result;
  assert.equal(stopped.ok, false);
  assert.equal(stopped.aborted, true);
  assert.notEqual(spawned.exitCode ?? spawned.signalCode, null);
});

test('a project lock stays held while the old worker is shutting down', async t => {
  const { config } = workspace(t);
  let release;
  const { engine, rpcs } = makeEngine(t, config);
  const first = engine.submit('p0', 'first');
  const second = engine.submit('p0', 'second');
  await until(() => first.status === 'running');
  rpcs[0].close = () => new Promise(resolve => { release = resolve; });
  const cancelling = engine.cancel(first.id);
  await until(() => Boolean(release));
  await engine.pump();
  assert.equal(second.status, 'queued');
  release(); await cancelling;
  await until(() => second.status === 'running');
});

test('real CLI status and errors preserve Japanese and emoji through legacy Windows decoding', async t => {
  const { home, config } = workspace(t);
  fs.mkdirSync(path.join(home, '.bridge'));
  const text = '日本語の接続テスト 😀';
  fs.writeFileSync(path.join(home, '.bridge/state.json'), JSON.stringify({ version: 1, jobs: [{
    id: 'encoding-test', project: 'p0', goal: text, status: 'completed', events: [],
    followups: 0, noProgress: 0, publication: []
  }] }));
  const service = await serve(home);
  cleanup(config, () => service.stop());
  const cli = (...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('bin/bridge.mjs'), '--home', home, ...args],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', chunk => out.push(chunk)); child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
  });
  const captured = await cli('status');
  assert.equal(captured.code, 0);
  assert.ok([...captured.stdout].every(byte => byte < 128));
  assert.equal(JSON.parse(new TextDecoder('shift_jis').decode(captured.stdout)).jobs[0].goal, text);
  assert.equal(JSON.parse(captured.stdout.toString('utf8')).jobs[0].goal, text);
  const utf8 = await cli('status', '--utf8');
  assert.equal(JSON.parse(utf8.stdout.toString('utf8')).jobs[0].goal, text);
  assert.ok(utf8.stdout.includes(Buffer.from(text)));
  const failure = await cli('status', '存在しない案件');
  assert.equal(failure.code, 1);
  assert.match(JSON.parse(new TextDecoder('shift_jis').decode(failure.stderr)).error, /存在しない案件/);
});

test('publication refuses the credential check when the staged list is truncated', async t => {
  const { home, config } = workspace(t);
  const root = config.projects.p0.root, bare = path.join(home, 'remote.git');
  git(home, 'init', '--bare', bare); git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Bridge Test'); git(root, 'config', 'user.email', 'bridge-test@example.invalid');
  fs.mkdirSync(path.join(root, 'many'));
  fs.writeFileSync(path.join(root, 'many', 'base.txt'), 'base');
  git(root, 'add', 'many'); git(root, 'commit', '-m', 'initial'); git(root, 'remote', 'add', 'origin', bare);
  const project = { ...config.projects.p0, publish: { enabled: true, remote: bare, branch: 'main', paths: ['many'] } };
  const baseHead = await publishPreflight(project);
  // runCommand keeps only the last 16000 characters. A long staged list must
  // not hide an early .env from the credential filter behind later entries.
  const output = await runCommand({ command: '$node', args: ['-e', "process.stdout.write('x'.repeat(20000))"] }, root);
  assert.equal(output.truncated, true);
  for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(root, 'many', 'f' + String(i).padStart(4, '0') + '-'.repeat(50) + '.txt'), 'x');
  await assert.rejects(publishProject(project, { job: { id: 'truncated', baseHead }, record: () => {} }), /truncated/);
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '');
});

test('legacy publication rejects a remote repointed after the job started', async t => {
  const { home, config } = workspace(t);
  const root = config.projects.p0.root;
  const bare = path.join(home, 'remote.git'), elsewhere = path.join(home, 'elsewhere.git');
  git(home, 'init', '--bare', bare); git(home, 'init', '--bare', elsewhere); git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Bridge Test'); git(root, 'config', 'user.email', 'bridge-test@example.invalid');
  fs.writeFileSync(path.join(root, 'source.txt'), 'before');
  git(root, 'add', 'source.txt'); git(root, 'commit', '-m', 'initial'); git(root, 'remote', 'add', 'origin', bare);
  config.projects.p0.publish = { enabled: true, paths: ['source.txt'] };
  const { engine, rpcs } = makeEngine(t, config);
  const job = engine.submit('p0', 'publish only to the registered remote');
  await until(() => job.status === 'running');
  assert.equal(job.publishTarget.branch, 'main');
  assert.match(job.publishTarget.remoteUrlHash, /^[0-9a-f]{64}$/);
  fs.writeFileSync(path.join(root, 'source.txt'), 'after');
  git(root, 'remote', 'set-url', 'origin', elsewhere);
  rpcs[0].finish(); await until(() => job.status === 'awaiting_review');
  await engine.review(job.id, 'complete', 'Checks pass; publish to the registered remote');
  await until(() => job.status === 'needs_attention');
  assert.match(job.reason, /destination changed/);
  assert.equal(git(elsewhere, 'for-each-ref', '--format=%(refname)'), '');
  assert.equal(git(bare, 'for-each-ref', '--format=%(refname)'), '');
});
