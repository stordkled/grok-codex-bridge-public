import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { failureEvidence, tapStreamComplete } from '../src/core/known-failures.mjs';
import { normalizeDeploy, runDeploy } from '../src/deploy.mjs';
import { runDetachedCommand } from '../src/restart.mjs';
import { CodexRpc } from '../src/protocol.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { Engine } from '../src/engine.mjs';
import { git } from '../src/core/workspaces.mjs';
import { API_VERSION, EventQueue } from '../src/harness/contracts.mjs';
import { newSpawnToken, ownedProcesses, parseCommandList, processTools, resolveSpawnMarker, spawnArgv0 } from '../src/core/process-recovery.mjs';
import { createAdapter as createClaude } from '../adapters/claude-code/index.mjs';
import { createAdapter as createCodex } from '../adapters/codex-app-server/index.mjs';
import { removeTempDir } from './tmp.mjs';

const T0 = '2026-11-22T00:00:00.000Z', T1 = '2026-11-22T00:00:01.000Z', T2 = '2026-11-22T00:00:02.000Z', T3 = '2026-11-22T00:00:03.000Z';
const ms = value => Date.parse(value);
const failing = 'not ok 1 - known\n  ---\n  location: "tests/a.test.mjs:1:1"\n  ...';
const summary = (tests, pass, fail) => ['# tests ' + tests, '# suites 0', '# pass ' + pass, '# fail ' + fail, '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 5'].join('\n');

test('#1 plan-less output that exits 1 is an incomplete run and is not evidence', () => {
  assert.equal(tapStreamComplete(failing), false);
  assert.equal(failureEvidence({ ok: false, code: 1, output: failing }, ''), null);
});

test('#1 a matching plan or a consistent runner summary proves completion', () => {
  assert.equal(failureEvidence({ ok: false, code: 1, output: failing + '\n1..1' }, '').failures.length, 1);
  assert.equal(tapStreamComplete(failing + '\n' + summary(1, 0, 1)), true);
});

test('#1 a summary that disagrees, is cancelled, or precedes more results proves nothing', () => {
  assert.equal(tapStreamComplete(failing + '\n' + summary(2, 0, 1)), false);
  assert.equal(tapStreamComplete(failing + '\n' + summary(5, 4, 1)), false);
  assert.equal(tapStreamComplete(failing + '\n# tests 1\n# pass 0\n# fail 1\n# cancelled 1'), false);
  assert.equal(tapStreamComplete(summary(1, 0, 1) + '\n' + failing), false);
  assert.equal(tapStreamComplete('    1..1\n    ' + failing + '\n' + summary(1, 0, 1)), false);
});

test('#2 ownership follows a dead intermediate but rejects a reused parent PID', () => {
  const root = { pid: 100, from: ms(T0), until: ms(T2) };
  const during = { at: ms(T1), list: [{ pid: 200, ppid: 100, startedAt: T0 }, { pid: 300, ppid: 200, startedAt: T1 }] };
  const after = { at: ms(T3), list: [{ pid: 300, ppid: 200, startedAt: T1 }, { pid: 400, ppid: 100, startedAt: T3 }, { pid: 500, ppid: 200, startedAt: T3 }] };
  assert.deepEqual(ownedProcesses(root, [during, after]), [{ pid: 300, startedAt: T1 }]);
});

test('#2 a real detached command reports the app it left running', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-remaining-owned-'));
  let appPid = null;
  t.after(() => { if (appPid) { try { process.kill(appPid); } catch { /* already gone */ } } removeTempDir(dir); });
  const pidFile = path.join(dir, 'app.pid');
  const script = 'const {spawn}=require("child_process");const c=spawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{detached:true,stdio:"ignore",windowsHide:true});' +
    'require("fs").writeFileSync(' + JSON.stringify(pidFile) + ',String(c.pid));c.unref();setTimeout(()=>process.exit(0),1500)';
  const result = await runDetachedCommand({ command: '$node', args: ['-e', script] }, dir, { env: process.env, timeoutMs: 30000, logDir: path.join(dir, 'log'), processTools });
  appPid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.equal(result.ok, true, result.output);
  assert.ok(result.owned?.some(item => item.pid === appPid), JSON.stringify(result.owned));
});

async function deployFixture(t, restart = { commands: [{ command: 'start', args: [] }] }, files = ['app.db']) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-remaining-'));
  t.after(() => removeTempDir(home));
  const root = path.join(home, 'app');
  fs.mkdirSync(root);
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(root, '.gitignore'), '*.db\n*.db-wal\n*.db-shm\n*.db-journal\n*.bridge-restore\n');
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'base']);
  const base = (await git(root, ['rev-parse', 'HEAD'])).output.trim();
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 2;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'merged']);
  const target = (await git(root, ['rev-parse', 'HEAD'])).output.trim();
  const dbFile = path.join(root, 'app.db');
  fs.writeFileSync(dbFile, 'backup-db');
  fs.writeFileSync(dbFile + '-wal', 'backup-wal');
  fs.writeFileSync(dbFile + '-shm', 'backup-shm');
  const project = { root, checks: [], publish: { enabled: false }, deploy: normalizeDeploy({
    backup: { files, destination: path.join(home, 'bak') }, branch: 'main', ffOnly: true, preChecks: true,
    restart, verify: { timeoutMs: 500, retries: 1, http: [], sqlite: [] }, rollback: true }, 'demo') };
  const plan = { id: 'plan', status: 'completed', baseHead: base, integration: { commit: target, reviewedCommit: target } };
  return { dbFile, project, plan };
}

const badStart = (dbFile, owned) => {
  let starts = 0;
  return async () => {
    if (++starts > 1) return { ok: true, code: 0 };
    fs.writeFileSync(dbFile, 'bad-db');
    fs.writeFileSync(dbFile + '-wal', 'bad-wal');
    return { ok: false, code: 1, ...(owned ? { owned } : {}) };
  };
};

test('#2 rollback stops the owned app, then restores the DB set with no stop command', async t => {
  const { dbFile, project, plan } = await deployFixture(t);
  let table = [{ pid: 700, ppid: 1, startedAt: T1 }, { pid: 701, ppid: 700, startedAt: T2 }];
  const killed = [];
  const tools = { list: async () => table, kill: async pid => { killed.push(pid); table = table.filter(item => item.pid !== pid); } };
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: true }), processTools: tools,
    databaseInUse: () => table.length > 0, restartCommand: badStart(dbFile, [{ pid: 700, startedAt: T1 }]) });
  assert.deepEqual(new Set(killed), new Set([700, 701]));
  assert.equal(record.rolledBack, true, JSON.stringify(record));
  assert.equal(fs.readFileSync(dbFile, 'utf8'), 'backup-db');
  assert.equal(fs.readFileSync(dbFile + '-wal', 'utf8'), 'backup-wal');
  assert.deepEqual(record.ownedProcesses, [{ pid: 700, startedAt: T1 }]);
});

test('#2 a reused PID is not killed and the database is left alone', async t => {
  const { dbFile, project, plan } = await deployFixture(t);
  const killed = [];
  const tools = { list: async () => [{ pid: 700, ppid: 1, startedAt: T3 }], kill: async pid => { killed.push(pid); } };
  const inUse = () => true;
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: true }), processTools: tools,
    databaseInUse: inUse, restartCommand: badStart(dbFile, [{ pid: 700, startedAt: T1 }]) });
  assert.deepEqual(killed, []);
  assert.equal(record.rolledBack, false);
  assert.match(record.dbRestore.reason, /still in use/);
  assert.equal(fs.readFileSync(dbFile, 'utf8'), 'bad-db');
});

test('#2 a stop whose exit cannot be confirmed blocks the restore', async t => {
  const { dbFile, project, plan } = await deployFixture(t);
  const tools = { list: async () => { throw new Error('process table unavailable'); }, kill: async () => {} };
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: true }), processTools: tools,
    databaseInUse: () => false, restartCommand: badStart(dbFile, [{ pid: 700, startedAt: T1 }]) });
  assert.equal(record.rolledBack, false);
  assert.match(record.dbRestore.reason, /confirm/);
  assert.equal(fs.readFileSync(dbFile, 'utf8'), 'bad-db');
});

test('#2 with no ownership proof the existing refusal stands', async t => {
  const { dbFile, project, plan } = await deployFixture(t);
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: true }), restartCommand: badStart(dbFile) });
  assert.equal(record.rolledBack, false);
  assert.match(record.rollbackError, /could not prove.*stopCommands/);
  assert.equal(fs.readFileSync(dbFile + '-wal', 'utf8'), 'bad-wal');
});

test('#2 stopCommands take precedence and owned processes are not killed', async t => {
  const { dbFile, project, plan } = await deployFixture(t, { stopCommands: [{ command: 'stop', args: [] }], commands: [{ command: 'start', args: [] }] });
  const killed = [];
  const order = [];
  let starts = 0;
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: true }),
    processTools: { list: async () => [{ pid: 700, ppid: 1, startedAt: T1 }], kill: async pid => { killed.push(pid); } },
    restartCommand: async (spec, _root, options) => {
      order.push(spec.command);
      assert.equal(options.processTools, undefined);
      if (spec.command === 'start' && ++starts === 1) { fs.writeFileSync(dbFile, 'bad-db'); return { ok: false, code: 1, owned: [{ pid: 700, startedAt: T1 }] }; }
      return { ok: true, code: 0 };
    } });
  assert.deepEqual(order, ['start', 'stop', 'start']);
  assert.deepEqual(killed, []);
  assert.equal(record.dbRestore.restored, true, JSON.stringify(record));
});

test('#2 listing only the main DB file backs up its WAL and SHM', async t => {
  const { project, plan } = await deployFixture(t);
  const record = await runDeploy({ project, projectId: 'demo', plan, dryRun: true });
  assert.deepEqual(record.backedUp.slice().sort(), ['app.db', 'app.db-shm', 'app.db-wal']);
});

test('#2 a rollback journal at backup time makes the set unrestorable', async t => {
  const { dbFile, project, plan } = await deployFixture(t);
  fs.writeFileSync(dbFile + '-journal', 'open-transaction');
  const tools = { list: async () => [{ pid: 9, ppid: 1, startedAt: T0 }], kill: async () => {} };
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: true }), processTools: tools,
    databaseInUse: () => false, restartCommand: badStart(dbFile, [{ pid: 700, startedAt: T1 }]) });
  assert.equal(record.rolledBack, false);
  assert.match(record.dbRestore.reason, /complete database set/);
  assert.equal(fs.readFileSync(dbFile, 'utf8'), 'bad-db');
});

test('#2 Windows exclusive-open check sees a live SQLite handle', { skip: process.platform !== 'win32' }, async t => {
  const { dbFile, project, plan } = await deployFixture(t);
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbFile + suffix, { force: true });
  const db = new DatabaseSync(dbFile);
  t.after(() => { try { db.close(); } catch { /* closed below */ } });
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (a); INSERT INTO t VALUES (1)');
  const tools = { list: async () => [{ pid: 9, ppid: 1, startedAt: T0 }], kill: async () => {} };
  let starts = 0;
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: true }), processTools: tools,
    restartCommand: async () => ++starts === 1 ? { ok: false, code: 1, owned: [{ pid: 700, startedAt: T1 }] } : { ok: true, code: 0 } });
  assert.equal(record.rolledBack, false);
  assert.match(record.dbRestore.reason, /still in use/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t').get().n, 1);
});

const marker = (token, extra = {}) => ({ status: 'spawning', token, attemptId: 'a', intentAt: ms(T1), daemonPid: 4242, ...extra });
const row = (pid, ppid, startedAt, commandLine) => ({ pid, ppid, startedAt, commandLine });
const tableTools = rows => {
  let table = [...rows];
  const killed = [];
  return { killed, list: async () => table, commands: async () => table,
    kill: async pid => { killed.push(pid); table = table.filter(item => item.pid !== pid); } };
};

test('#7 a process proven by its token is killed and confirmed', async () => {
  const token = newSpawnToken();
  const tools = tableTools([row(800, 4242, T2, spawnArgv0('C:/x/codex.exe', token) + ' app-server'), row(801, 800, T2, 'child'), row(900, 1, T2, 'unrelated')]);
  const result = await resolveSpawnMarker(marker(token), { tools, selfPid: 7, pollMs: 1 });
  assert.equal(result.outcome, 'killed');
  assert.deepEqual(new Set(tools.killed), new Set([800, 801]));
});

test('#7 a process that merely mentions the token is never killed', async () => {
  const token = newSpawnToken();
  const tools = tableTools([row(800, 1, T2, 'grep ' + token + '/../codex.exe')]);
  assert.equal((await resolveSpawnMarker(marker(token), { tools, selfPid: 7 })).outcome, 'gone');
  assert.deepEqual(tools.killed, []);
});

test('#7 an unreadable child of the old daemon, or no table, stays quarantined', async () => {
  const token = newSpawnToken();
  const tools = tableTools([row(800, 4242, T2, null)]);
  assert.equal((await resolveSpawnMarker(marker(token), { tools, selfPid: 7 })).outcome, 'unverified');
  assert.deepEqual(tools.killed, []);
  const broken = { commands: async () => { throw new Error('no table'); } };
  assert.equal((await resolveSpawnMarker(marker(token), { tools: broken })).outcome, 'unconfirmed');
  assert.equal((await resolveSpawnMarker(marker(token), { tools: { list: async () => [] } })).outcome, 'unverified');
});

test('#7 a token on a process older than the launch is not trusted', async () => {
  const token = newSpawnToken();
  const tools = tableTools([row(800, 1, T0, spawnArgv0('codex.exe', token))]);
  assert.equal((await resolveSpawnMarker(marker(token, { intentAt: ms(T3) }), { tools, selfPid: 7 })).outcome, 'unverified');
  assert.deepEqual(tools.killed, []);
});

test('#7 command tables parse for Windows and POSIX, keeping unreadable lines null', () => {
  const list = parseCommandList(['12\t4\t2026-11-22T00:00:00.0000000Z\tcodex app-server', '13\t4\t2026-11-22T00:00:00.0000000Z\t',
    '  14     1 Sun Nov 22 00:00:00 2026 /usr/bin/codex app-server'].join('\n'));
  assert.deepEqual(list.map(item => [item.pid, item.commandLine]), [[12, 'codex app-server'], [13, null], [14, '/usr/bin/codex app-server']]);
});

test('#7 a real child carries the token on its command line and stays runnable', { skip: process.platform !== 'win32' }, async t => {
  const token = newSpawnToken();
  // A bare program name must still resolve through PATH with the token in argv[0].
  const bare = path.basename(process.execPath);
  const child = spawn(bare, ['-e', 'console.log("alive");setTimeout(()=>{},20000)'],
    { argv0: spawnArgv0(bare, token), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      env: { ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH ?? '') } });
  t.after(() => { try { child.kill(); } catch { /* already gone */ } });
  await new Promise(resolve => child.stdout.once('data', resolve));
  const found = (await processTools.commands()).find(item => item.pid === child.pid);
  assert.ok(found?.commandLine.startsWith(token + '/../'), found?.commandLine);
});

test('#7 CodexRpc, Codex, and Claude Code pass the launch token to the spawn', async t => {
  const token = newSpawnToken();
  const rpc = new CodexRpc({ executable: process.execPath, args: ['-e', 'setTimeout(()=>{},200)'], spawnToken: token });
  t.after(() => rpc.close());
  assert.ok(rpc.child.spawnargs[0].startsWith(token + '/../'));

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-remaining-adapter-'));
  t.after(() => removeTempDir(home));
  let codexOptions;
  const fakeRpc = options => {
    codexOptions = options;
    return { on() {}, initialize: async () => {}, close: async () => {}, child: { pid: 1 },
      request: async method => method === 'account/read' ? { account: { type: 'chatgpt' } } : { thread: { id: 't' } } };
  };
  const context = { home, cwd: home, attemptId: 'attempt', jobId: 'job', goalId: 'goal', spawnToken: token, instructions: 'x', profileFingerprint: 'f',
    model: { billing: 'subscription', model: 'm' }, deadline: Date.now() + 60000 };
  await createCodex({ runtime: { executable: 'codex' }, versionPin: '1' }, { rpcFactory: fakeRpc }).open(context);
  assert.equal(codexOptions.spawnToken, token);

  let claudeOptions;
  const spawnFn = (_file, _args, options) => {
    claudeOptions = options;
    return spawn(process.execPath, ['-e', 'process.stdin.resume();process.stdin.on("end",()=>process.exit(0))'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  };
  const session = await createClaude({ runtime: { executable: 'C:/tools/claude.exe' }, versionPin: '1' }, { spawnFn, loginCheck: () => ({}) }).open(context);
  await session.startTurn({ turnId: 'turn', text: 'go' });
  assert.equal(claudeOptions.argv0, token + '/../claude.exe');
  await session.close();
});

async function coordinatorFixture(t, goals) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-remaining-coord-'));
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  const open = [];
  t.after(async () => { for (const item of open) await item.shutdown(); removeTempDir(home); });
  if (goals) {
    fs.mkdirSync(path.join(home, '.bridge'), { recursive: true });
    fs.writeFileSync(path.join(home, '.bridge', 'plans.json'), JSON.stringify({ version: 1, goals }));
  }
  const config = { home, maxConcurrent: 3, limits: { maxFollowups: 10, maxNoProgress: 5, maxMinutes: 60 },
    policy: { autoContinue: { enabled: true, maxPerTask: 4, maxPerPlan: 12, sameFailureLimit: 1 } },
    projects: { project: { root, publish: { enabled: false }, checks: [] } } };
  const registry = { config: { budgetPools: {}, roles: {} }, route: () => 'worker', worker: id => ({ id }), resolve: async () => { throw new Error('unused'); } };
  return { home, root, make: options => { const item = new Coordinator(config, registry, options); item.pump = async () => {}; open.push(item); return item; } };
}

const spawningGoal = (token, { status = 'running', session } = {}) => ({ id: 'g', project: 'project', status, deadline: Date.now() + 60000, followups: 0, publication: [], events: [],
  tasks: [{ id: 'work', status: 'running', phase: 'work', dependsOn: [], failures: 0, noProgress: 0, attempt: 1, session, sessionStopped: Boolean(session),
    spawn: { status: 'spawning', token, attemptId: 'a', intentAt: Date.now() - 500, daemonPid: 4242 } }] });

test('#7 restart with a marker and no such process requeues only after the check', async t => {
  const token = newSpawnToken();
  const { make } = await coordinatorFixture(t, [spawningGoal(token)]);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const tools = { list: async () => [], kill: async () => {}, commands: async () => { await gate; return [row(1, 0, T0, 'init')]; } };
  const coordinator = make({ processTools: tools });
  const task = coordinator.get('g').tasks[0];
  assert.equal(task.status, 'recovering');
  assert.equal(coordinator.capacity.held.size, 1);
  release();
  await coordinator.recovery;
  assert.equal(task.status, 'queued');
  assert.equal(task.spawn, undefined);
  assert.equal(coordinator.capacity.held.size, 0);
});

test('#7 restart kills a worker proven by its token before requeueing', async t => {
  const token = newSpawnToken();
  const { make } = await coordinatorFixture(t, [spawningGoal(token)]);
  const started = new Date(Date.now()).toISOString();
  const tools = tableTools([row(800, 4242, started, spawnArgv0('codex.exe', token) + ' app-server')]);
  const coordinator = make({ processTools: tools });
  await coordinator.recovery;
  assert.deepEqual(tools.killed, [800]);
  assert.equal(coordinator.get('g').tasks[0].status, 'queued');
});

test('#7 an unprovable launch is quarantined and not requeued', async t => {
  const token = newSpawnToken();
  const { make } = await coordinatorFixture(t, [spawningGoal(token)]);
  const tools = tableTools([row(800, 4242, new Date(Date.now()).toISOString(), null)]);
  const coordinator = make({ processTools: tools });
  await coordinator.recovery;
  const goal = coordinator.get('g');
  assert.equal(goal.status, 'needs_attention');
  assert.match(goal.reason, /could not be confirmed/);
  assert.equal(goal.tasks[0].status, 'recovering');
  assert.deepEqual(tools.killed, []);
  assert.equal(coordinator.capacity.held.size, 1);
  assert.equal(goal.tasks[0].spawn.status, 'spawning');
});

test('#7 a stale PID from an earlier attempt is not treated as the new launch', async t => {
  const token = newSpawnToken();
  const { make } = await coordinatorFixture(t, [spawningGoal(token, { session: { processId: process.ppid, processStartedAt: T0 } })]);
  const tools = tableTools([row(process.ppid, 1, T0, 'parent shell')]);
  const coordinator = make({ processTools: tools });
  await coordinator.recovery;
  assert.deepEqual(tools.killed, []);
  assert.equal(coordinator.get('g').tasks[0].status, 'queued');
});

test('#7 the marker is saved before launch, gains the PID, and clears after exit', async t => {
  const { home, root } = await coordinatorFixture(t);
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'base']);
  const plans = path.join(home, '.bridge', 'plans.json');
  let atOpen = null, afterOpen = null, coordinator = null;
  const adapter = { apiVersion: API_VERSION, id: 'test', adapterVersion: '1', async open(context) {
    atOpen = { token: context.spawnToken, saved: JSON.parse(fs.readFileSync(plans, 'utf8')).goals[0].tasks[0].spawn };
    const queue = new EventQueue(context), close = async () => queue.end();
    return { handle: { sessionId: context.attemptId, processId: process.pid }, events: () => queue, close, cancel: close, startTurn(request) {
      afterOpen = structuredClone(coordinator.store.value.goals[0].tasks[0].spawn);
      queue.turnId = request.turnId; queue.push('turn.started');
      fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = 2;\n');
      queue.push('message.final', { text: 'done' }); queue.push('turn.finished', { status: 'completed' });
      return { turnId: request.turnId };
    } };
  } };
  const config = { home, maxConcurrent: 2, limits: { maxFollowups: 10, maxNoProgress: 5, maxMinutes: 60 },
    policy: { autoContinue: { enabled: true, maxPerTask: 4, maxPerPlan: 12, sameFailureLimit: 1 } },
    projects: { project: { root, publish: { enabled: false }, checks: [{ command: '$node', args: ['--check', 'a.mjs'] }] } } };
  const registry = { config: { budgetPools: {}, roles: {} }, route: () => 'worker', worker: id => ({ id }),
    resolve: async id => ({ worker: { id, model: { billing: 'free' } }, adapter, probe: {} }) };
  coordinator = new Coordinator(config, registry, { processTools: { list: async () => [{ pid: process.pid, ppid: 1, startedAt: T0 }], kill: async () => {} } });
  try {
    const goal = coordinator.submit({ project: 'project', requestId: 'marker', goal: 'Update a.mjs' });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline && !(goal.tasks[0].status === 'awaiting_review' && !coordinator.running.size)) await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(atOpen.saved.status, 'spawning');
    assert.equal(atOpen.saved.token, atOpen.token);
    assert.equal(afterOpen.status, 'spawned');
    assert.equal(afterOpen.pid, process.pid);
    assert.equal(goal.tasks[0].spawn, undefined);
  } finally { await coordinator.shutdown(); }
});

test('#7 the legacy engine holds its lock until an unsaved launch is settled', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-remaining-engine-'));
  t.after(() => removeTempDir(home));
  const token = newSpawnToken();
  fs.mkdirSync(path.join(home, '.bridge'), { recursive: true });
  const job = { id: 'j', project: 'project', goal: 'x', status: 'running', events: [], spawn: { status: 'spawning', token, intentAt: Date.now() - 500, daemonPid: 4242 } };
  fs.writeFileSync(path.join(home, '.bridge', 'state.json'), JSON.stringify({ version: 1, jobs: [job] }));
  const config = { home, maxConcurrent: 1, limits: { maxMinutes: 1 }, projects: { project: { root: home, publish: { enabled: false } } } };
  const quarantined = new Engine(config, { processTools: tableTools([row(800, 4242, new Date().toISOString(), null)]) });
  await quarantined.recovery;
  assert.equal(quarantined.unconfirmed.has('j'), true);
  assert.equal(quarantined.hasProjectLock(home), true);
  assert.match(quarantined.get('j').reason, /could not be confirmed/);
  const cleared = new Engine(config, { processTools: tableTools([row(1, 0, T0, 'init')]) });
  await cleared.recovery;
  assert.equal(cleared.unconfirmed.has('j'), false);
  assert.equal(cleared.get('j').spawn, undefined);
});
