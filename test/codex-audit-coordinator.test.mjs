import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Coordinator } from '../src/core/coordinator.mjs';
import { baselineCheck } from '../src/core/known-failures.mjs';
import { parsePlanResume } from '../src/core/plan-resume.mjs';
import { git, gitText } from '../src/core/workspaces.mjs';
import { DeployLog, parseDeployAcknowledge } from '../src/deploy-log.mjs';
import { EXIT_DEPLOY_INTERRUPTED, serve } from '../src/service.mjs';
import { send } from '../src/control.mjs';
import { removeTempDir } from './tmp.mjs';

const STOP = 'The same failure repeated';
const deployConfig = { backup: { files: ['state.db'], destination: 'bak/{project}-{date}' }, branch: 'main', ffOnly: true,
  restart: { commands: [], unsetEnv: [] }, rollback: true };
const registry = { config: { budgetPools: {}, roles: {} }, route: () => 'worker', worker: id => ({ id }), resolve: async () => ({}) };

async function until(check, ms = 10000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail('Timed out');
}

function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-audit-coord-')), root = path.join(home, 'repo'), nested = path.join(root, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  const config = { home, maxConcurrent: 3, limits: { maxFollowups: 10, maxNoProgress: 5, maxMinutes: 60 },
    policy: { autoContinue: { enabled: true, maxPerTask: 4, maxPerPlan: 12, sameFailureLimit: 2 } },
    projects: {
      project: { root, publish: { enabled: false }, checks: [{ command: '$node', args: ['check-tap.mjs'] }], deploy: deployConfig },
      nested: { root: nested, publish: { enabled: false }, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }] }
    } };
  const cleanups = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); removeTempDir(home); });
  const open = (extra = {}) => {
    const coordinator = new Coordinator(config, registry, { ...options, ...extra });
    coordinator.pump = async () => {};
    cleanups.push(() => coordinator.shutdown({ deployTimeoutMs: 1 }));
    return coordinator;
  };
  return { home, root, config, open };
}

let serial = 0;
function stoppedGoal(coordinator, project = 'project', deadline = Date.now() + 60000) {
  const goal = coordinator.submit({ project, requestId: 'stopped-' + ++serial, goal: 'Update a.mjs' });
  Object.assign(goal, { status: 'needs_attention', reason: STOP, deadline, policyContinues: 12 });
  Object.assign(goal.tasks[0], { status: 'awaiting_review', phase: 'review', reason: 'Changes requested by reviewer' });
  return goal;
}

function activeGoal(coordinator, project = 'project') {
  const goal = coordinator.submit({ project, requestId: 'active-' + ++serial, goal: 'Other work' });
  Object.assign(goal, { status: 'running', deadline: Date.now() + 60000 });
  return goal;
}

function assertNotResumed(goal) {
  assert.equal(goal.status, 'needs_attention');
  assert.equal(goal.policyContinues, 12);
  assert.equal(goal.tasks[0].status, 'awaiting_review');
  assert.equal(goal.resumeCount, undefined);
}

test('#13 resume is refused while another plan runs on the same root, then works', async t => {
  const { open } = fixture(t);
  const coordinator = open();
  const stopped = stoppedGoal(coordinator), other = activeGoal(coordinator);
  await assert.rejects(coordinator.resumePlan({ id: stopped.id, reason: 'go' }), new RegExp('in use by plan ' + other.id));
  assertNotResumed(stopped);
  other.status = 'completed';
  await coordinator.resumePlan({ id: stopped.id, reason: 'go' });
  assert.equal(stopped.status, 'running');
});

test('#13 resume is refused for an overlapping project root', async t => {
  const { open } = fixture(t);
  const coordinator = open();
  const stopped = stoppedGoal(coordinator);
  activeGoal(coordinator, 'nested');
  await assert.rejects(coordinator.resumePlan({ id: stopped.id, reason: 'go' }), /in use by plan/);
  assertNotResumed(stopped);
});

test('#13 resume is refused during a deploy, a legacy job, or an unconfirmed worker', async t => {
  const { open } = fixture(t);
  const coordinator = open();
  const stopped = stoppedGoal(coordinator);
  coordinator.deployLog.start({ deployId: 'd1', project: 'project', at: 1 });
  await assert.rejects(coordinator.resumePlan({ id: stopped.id, reason: 'go' }), /deploy/);
  coordinator.deployLog.update('d1', { status: 'succeeded', ok: true });
  coordinator.externalProjectLock = () => true;
  await assert.rejects(coordinator.resumePlan({ id: stopped.id, reason: 'go' }), /legacy job/);
  coordinator.externalProjectLock = () => false;
  coordinator.orphans.set('orphan/other/task', { pid: undefined, project: 'nested' });
  await assert.rejects(coordinator.resumePlan({ id: stopped.id, reason: 'go' }), /unconfirmed worker/);
  coordinator.orphans.clear();
  assertNotResumed(stopped);
  await coordinator.resumePlan({ id: stopped.id, reason: 'go' });
  assert.equal(stopped.status, 'running');
});

test('#13 a queued plan is not admitted while a resumed plan holds the root', async t => {
  const { open } = fixture(t);
  const coordinator = open();
  const stopped = stoppedGoal(coordinator);
  const queued = coordinator.submit({ project: 'project', requestId: 'queued-' + ++serial, goal: 'Wait' });
  await coordinator.resumePlan({ id: stopped.id, reason: 'go' });
  assert.match(coordinator.projectBusy(queued), new RegExp('plan ' + stopped.id));
});

test('#20 resume keeps a deadline that has not passed', async t => {
  const { open } = fixture(t);
  const coordinator = open();
  const deadline = Date.now() + 5 * 60000;
  const goal = stoppedGoal(coordinator, 'project', deadline);
  await coordinator.resumePlan({ id: goal.id, reason: 'go' });
  assert.equal(goal.deadline, deadline);
});

test('#20 an expired plan needs an explicit bounded extension', async t => {
  const { open } = fixture(t);
  let clock = 1_000_000;
  const coordinator = open({ now: () => clock });
  const expired = clock - 1;
  const goal = stoppedGoal(coordinator, 'project', expired);
  await assert.rejects(coordinator.resumePlan({ id: goal.id, reason: 'go' }), /--extend-minutes/);
  assert.equal(goal.deadline, expired);
  assertNotResumed(goal);
  for (const extendMinutes of [0, -1, 1.5, '5', 61]) {
    await assert.rejects(coordinator.resumePlan({ id: goal.id, reason: 'go', extendMinutes }), /--extend-minutes must be/);
    assert.equal(goal.deadline, expired);
  }
  await coordinator.resumePlan({ id: goal.id, reason: 'go', extendMinutes: 7 });
  assert.equal(goal.deadline, clock + 7 * 60000);
  const audit = goal.humanActions.at(-1);
  assert.deepEqual([audit.extendMinutes, audit.previousDeadline, audit.deadline], [7, expired, clock + 7 * 60000]);
});

test('#20 an extension is refused while the deadline is still open', async t => {
  const { open } = fixture(t);
  const coordinator = open();
  const deadline = Date.now() + 60000;
  const goal = stoppedGoal(coordinator, 'project', deadline);
  await assert.rejects(coordinator.resumePlan({ id: goal.id, reason: 'go', extendMinutes: 5 }), /has not passed/);
  assert.equal(goal.deadline, deadline);
  assertNotResumed(goal);
});

test('#20 the CLI parser accepts only a positive whole --extend-minutes', () => {
  assert.deepEqual(parsePlanResume(['p', '--reason', 'r', '--extend-minutes', '30']), { id: 'p', reason: 'r', extendMinutes: 30 });
  assert.deepEqual(parsePlanResume(['p', '--reason', 'r']), { id: 'p', reason: 'r' });
  for (const bad of ['0', '-5', '1.5', 'soon']) assert.throws(() => parsePlanResume(['p', '--reason', 'r', '--extend-minutes', bad]));
});

const TAP_SCRIPT = [
  "import fs from 'node:fs';",
  "const names = fs.readFileSync('status.txt', 'utf8').split(/\\r?\\n/).filter(Boolean);",
  "names.forEach((name, index) => {",
  "  console.log('not ok ' + (index + 1) + ' - ' + name);",
  "  console.log('  ---');",
  "  console.log(\"  location: 'tests/a.test.mjs:1:1'\");",
  "  console.log('  ...');",
  "});",
  "console.log('1..' + names.length);",
  "process.exit(names.length ? 1 : 0);"
].join('\n');

async function greenBase(t) {
  const context = fixture(t);
  const { root, config } = context;
  fs.writeFileSync(path.join(root, 'check-tap.mjs'), TAP_SCRIPT);
  fs.writeFileSync(path.join(root, 'status.txt'), '');
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await git(root, ['add', 'check-tap.mjs', 'status.txt']);
  await git(root, ['commit', '-m', 'base']);
  const baseHead = (await gitText(root, ['rev-parse', 'HEAD'])).trim();
  const coordinator = context.open();
  const project = { ...config.projects.project };
  const task = { id: 'work', phase: 'work', status: 'awaiting_review', dependsOn: [] };
  const goal = { id: 'green', project: 'project', baseHead, knownFailures: [], status: 'needs_attention', reason: STOP, deadline: Date.now() + 60000, events: [], tasks: [task] };
  coordinator.store.value.goals.push(goal);
  const judge = async names => {
    fs.writeFileSync(path.join(root, 'status.txt'), names.join('\n') + '\n');
    const checked = await coordinator.check(project);
    assert.equal(checked.ok, false);
    const absorbed = await coordinator.absorbKnownFailures(goal, task, project, checked, { abort: new AbortController() });
    task.checks = absorbed;
    return absorbed;
  };
  return { ...context, coordinator, goal, task, project, judge };
}

test('#17 a green baseline is complete evidence with no failures', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-green-base-'));
  t.after(() => removeTempDir(home));
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  const baseline = await baselineCheck({ home, projectId: 'p', project: { root }, baseSha: 'abcdef1', check: { command: 'x', args: [] },
    gitImpl: async () => ({ ok: true }), run: async () => ({ ok: true, code: 0, output: '' }) });
  assert.deepEqual([baseline.parsed, baseline.failures], [true, []]);
});

test('#17 a failure on a green baseline can be accepted and then passes', async t => {
  const { coordinator, goal, judge } = await greenBase(t);
  const id = 'tests/a.test.mjs :: alpha';
  const failed = await judge(['alpha']);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.results[0].novelFailures, [id]);
  await coordinator.acceptKnownFailure({ id: goal.id, failure: id, reason: 'Tracked upstream' });
  assert.deepEqual(goal.acceptedFailureIds, [id]);
  const passed = await judge(['alpha']);
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.results[0].knownFailures, [id]);
});

test('#17 accepting one test does not waive another test in the file', async t => {
  const { coordinator, goal, judge } = await greenBase(t);
  await judge(['alpha']);
  await coordinator.acceptKnownFailure({ id: goal.id, failure: 'tests/a.test.mjs :: alpha', reason: 'Tracked' });
  const mixed = await judge(['alpha', 'beta']);
  assert.equal(mixed.ok, false);
  assert.deepEqual(mixed.results[0].novelFailures, ['tests/a.test.mjs :: beta']);
});

test('#17 accepting a file-level ID does not waive named tests in that file', async t => {
  const { coordinator, goal, judge } = await greenBase(t);
  const fileId = 'tests/a.test.mjs';
  assert.deepEqual((await judge([fileId])).results[0].novelFailures, [fileId]);
  await coordinator.acceptKnownFailure({ id: goal.id, failure: fileId, reason: 'Tracked' });
  assert.equal((await judge([fileId])).ok, true);
  const mixed = await judge([fileId, 'gamma']);
  assert.equal(mixed.ok, false);
  assert.deepEqual(mixed.results[0].novelFailures, ['tests/a.test.mjs :: gamma']);
});

test('#17 a file path given at plan submission keeps its file-wide meaning', async t => {
  const { goal, judge } = await greenBase(t);
  goal.knownFailures = ['tests/a.test.mjs'];
  assert.equal((await judge(['alpha', 'beta'])).ok, true);
});

test('#17 the worker still receives check output for a novel failure', async t => {
  const { coordinator, goal, task, project, root } = await greenBase(t);
  fs.writeFileSync(path.join(root, 'status.txt'), 'alpha\n');
  const checked = await coordinator.check(project);
  await assert.rejects(coordinator.noteFailedChecks(goal, task, { abort: new AbortController() }, checked, project), error => {
    assert.equal(error.policyCheck.raw, 'tests/a.test.mjs :: alpha');
    assert.match(error.policyCheck.tail, /tests\/a\.test\.mjs :: alpha/);
    assert.match(error.policyCheck.tail, /not ok 1/);
    return true;
  });
});

function gatedDeploy(coordinator) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  coordinator.deployRunner = () => gate;
  return release;
}
const okDeploy = { ok: true, dryRun: false, rolledBack: false, verify: [] };

test('#1 shutdown waits for an in-flight deploy before resolving', async t => {
  const { open } = fixture(t);
  const coordinator = open();
  const release = gatedDeploy(coordinator);
  const { deployId } = await coordinator.deploy({ project: 'project', ref: 'abc1234' });
  let finished = false;
  const stopping = coordinator.shutdown({ deployTimeoutMs: 30000 }).then(result => { finished = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(finished, false);
  assert.equal(coordinator.deployLog.get(deployId).status, 'running');
  release(okDeploy);
  assert.deepEqual(await stopping, { settled: true, interrupted: [] });
  assert.equal(coordinator.deployLog.get(deployId).status, 'succeeded');
  assert.equal(coordinator.deployLog.held.size, 0);
});

test('#1 no new deploy can start once shutdown begins', async t => {
  const { open } = fixture(t);
  const coordinator = open();
  await coordinator.shutdown();
  await assert.rejects(coordinator.deploy({ project: 'project', ref: 'abc1234' }), /stopping/);
});

test('#1 a timed-out deploy stays locked across restart until acknowledged', async t => {
  const { open, root } = fixture(t);
  const first = open();
  const release = gatedDeploy(first);
  const { deployId } = await first.deploy({ project: 'project', ref: 'abc1234' });
  const result = await first.shutdown({ deployTimeoutMs: 20 });
  assert.deepEqual(result, { settled: false, interrupted: [deployId] });
  const record = first.deployLog.get(deployId);
  assert.deepEqual([record.status, record.ok, record.needsManual, record.lockHeld], ['interrupted', false, true, true]);

  // A deploy that settles after the timeout cannot clear its own lock.
  release(okDeploy);
  await until(() => !first.deployOperations.has(deployId));
  assert.equal(first.deployLog.get(deployId).status, 'interrupted');

  const second = open();
  assert.equal(second.deployLog.get(deployId).status, 'interrupted');
  assert.equal(second.hasProjectLock(root), true);
  await assert.rejects(second.deploy({ project: 'project', ref: 'def5678' }), new RegExp('deploy acknowledge ' + deployId));
  const queued = second.submit({ project: 'project', requestId: 'behind-lock-' + ++serial, goal: 'Wait' });
  assert.match(second.projectBusy(queued), /unresolved deploy/);
  const stopped = stoppedGoal(second);
  await assert.rejects(second.resumePlan({ id: stopped.id, reason: 'go' }), /unresolved deploy/);
  assert.throws(() => second.acknowledgeDeploy({ id: deployId }), /acknowledge reason/);
  assert.throws(() => second.acknowledgeDeploy({ id: 'other', reason: 'x' }), /does not hold/);

  const released = second.acknowledgeDeploy({ id: deployId, reason: 'Checked the checkout and DB' });
  assert.equal(released.lockHeld, false);
  assert.equal(released.status, 'interrupted');
  assert.equal(second.hasProjectLock(root), false);
  second.deployRunner = async () => okDeploy;
  const next = await second.deploy({ project: 'project', ref: 'def5678' });
  await until(() => second.deployLog.get(next.deployId).status === 'succeeded');

  const third = open();
  assert.equal(third.deployLog.held.size, 0);
});

test('#1 a process killed during the wait still locks the project', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-deploy-kill-'));
  t.after(() => removeTempDir(home));
  const file = path.join(home, 'deploys.jsonl');
  fs.writeFileSync(file, JSON.stringify({ deployId: 'd1', project: 'demo', status: 'running', shutdownPending: true, at: 1 }) + '\n');
  const log = new DeployLog(file);
  assert.deepEqual([log.get('d1').status, log.get('d1').needsManual, log.held.get('demo')], ['interrupted', true, 'd1']);
  assert.throws(() => log.start({ deployId: 'd2', project: 'demo', at: 2 }), /deploy acknowledge d1/);
});

test('#1 a held lock survives rotation of the deploy log', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-deploy-rotate-'));
  t.after(() => removeTempDir(home));
  const file = path.join(home, 'deploys.jsonl');
  const log = new DeployLog(file, { maxBytes: 1, keep: 1 });
  log.start({ deployId: 'held', project: 'demo', at: 1 });
  log.hold('held');
  for (let index = 0; index < 4; index++) {
    log.start({ deployId: 'other-' + index, project: 'second', at: index });
    log.update('other-' + index, { status: 'succeeded', ok: true });
  }
  const reopened = new DeployLog(file, { maxBytes: 1, keep: 1 });
  assert.equal(reopened.get('held'), null);
  assert.equal(reopened.held.get('demo'), 'held');
  assert.throws(() => reopened.start({ deployId: 'next', project: 'demo', at: 9 }), /locked/);
  assert.equal(reopened.release('held', 'checked').lockHeld, false);
  assert.equal(new DeployLog(file, { maxBytes: 1, keep: 1 }).held.size, 0);
});

test('#1 an unreadable lock file stops startup instead of admitting a deploy', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-deploy-torn-'));
  t.after(() => removeTempDir(home));
  const file = path.join(home, 'deploys.jsonl');
  fs.writeFileSync(file + '.locks.json', '{torn');
  assert.throws(() => new DeployLog(file), /unreadable/);
});

test('#1 a plain crash record keeps the existing recovery', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-deploy-crash-'));
  t.after(() => removeTempDir(home));
  const file = path.join(home, 'deploys.jsonl');
  fs.writeFileSync(file, JSON.stringify({ deployId: 'd1', project: 'demo', status: 'running', at: 1 }) + '\n');
  const log = new DeployLog(file);
  assert.equal(log.get('d1').status, 'interrupted');
  assert.equal(log.held.size, 0);
});

test('#1 the acknowledge parser requires an id and a reason', () => {
  assert.deepEqual(parseDeployAcknowledge(['d1', '--reason', 'checked']), { id: 'd1', reason: 'checked' });
  for (const bad of [[], ['--reason', 'x'], ['d1'], ['d1', '--reason'], ['d1', '--reason', '--x'], ['d1', '--reason', 'x', 'extra']]) {
    assert.throws(() => parseDeployAcknowledge(bad), /deploy acknowledge/);
  }
});

function daemonHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-audit-daemon-')), root = path.join(home, 'repo');
  fs.mkdirSync(root);
  t.after(() => removeTempDir(home));
  fs.mkdirSync(path.join(home, 'adapters'));
  fs.writeFileSync(path.join(home, 'adapters', 'fixture.mjs'), "export function createAdapter() { return { apiVersion: 'bridge.harness/v1', id: 'fixture', adapterVersion: '1', " +
    "async probe() { return { ok: true, version: '1', capabilities: { turnCompletion: 'supported', stopOwnedJob: 'supported', modelSelection: 'supported' } }; }, " +
    "async open() { throw new Error('unused'); } }; }\n");
  fs.writeFileSync(path.join(home, 'harnesses.json'), JSON.stringify({ schemaVersion: 'bridge.registry/v1',
    harnesses: { external: { enabled: true, module: './adapters/fixture.mjs', versionPin: '1' } },
    models: { local: { billing: 'free' } }, workers: { external: { harness: 'external', modelProfile: 'local' } },
    roles: { complex: { default: 'external' }, review: { default: 'external' }, integrate: { default: 'external' } }, budgetPools: {} }));
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 2,
    limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 }, codex: { executable: 'auto' },
    projects: { project: { root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false }, deploy: deployConfig } } }));
  return { home, lock: path.join(home, '.bridge', 'daemon.lock') };
}

test('#1 the daemon keeps its lock until the deploy settles, then exits cleanly', async t => {
  const { home, lock } = daemonHome(t);
  const exits = [];
  const service = await serve(home, { deployShutdownMs: 30000, exit: code => exits.push(code) });
  t.after(() => service.stop());
  assert.ok(service.coordinator, 'fixture must enable the coordinator');
  const release = gatedDeploy(service.coordinator);
  const { deployId } = await send(home, 'deploy', { project: 'project', ref: 'abc1234' });
  await send(home, 'stop');
  await until(() => service.coordinator.stopping);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(fs.existsSync(lock), true);
  release(okDeploy);
  await until(() => !fs.existsSync(lock));
  assert.equal(service.coordinator.deployLog.get(deployId).status, 'succeeded');
  assert.deepEqual(exits, []);
});

test('#1 the daemon reports a timed-out deploy with its own exit code', async t => {
  const { home, lock } = daemonHome(t);
  const exits = [];
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });
  const service = await serve(home, { deployShutdownMs: 30, exit: code => exits.push(code) });
  t.after(() => service.stop());
  gatedDeploy(service.coordinator);
  const { deployId } = await send(home, 'deploy', { project: 'project', ref: 'abc1234' });
  await send(home, 'stop');
  await until(() => exits.length > 0);
  assert.deepEqual(exits, [EXIT_DEPLOY_INTERRUPTED]);
  assert.equal(process.exitCode, EXIT_DEPLOY_INTERRUPTED);
  process.exitCode = previousExitCode;
  assert.equal(fs.existsSync(lock), false);
  const record = service.coordinator.deployLog.get(deployId);
  assert.deepEqual([record.status, record.needsManual], ['interrupted', true]);
  const restarted = new DeployLog(path.join(home, '.bridge', 'deploys.jsonl'));
  assert.equal(restarted.held.get('project'), deployId);
});
