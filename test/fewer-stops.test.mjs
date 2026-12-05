import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Coordinator } from '../src/core/coordinator.mjs';
import { Engine } from '../src/engine.mjs';
import { EventQueue, API_VERSION } from '../src/harness/contracts.mjs';
import { RecoveryRetries, newSpawnToken, spawnArgv0 } from '../src/core/process-recovery.mjs';
import { resumableStop } from '../src/core/plan-resume.mjs';
import { git } from '../src/core/workspaces.mjs';
import { fingerprint } from '../src/publish.mjs';
import { removeTempDir } from './tmp.mjs';

const LIMIT = 'Time limit reached';
const T0 = '2026-01-01T00:00:00.000Z';
const stubRegistry = { config: { budgetPools: {}, roles: {} }, route: () => 'worker', worker: id => ({ id }), resolve: async () => ({}) };

async function until(check, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail('Timed out');
}

function baseConfig(home, root) {
  const nested = path.join(root, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  return { home, maxConcurrent: 3, limits: { maxFollowups: 10, maxNoProgress: 5, maxMinutes: 60 },
    policy: { autoContinue: { enabled: true, maxPerTask: 4, maxPerPlan: 12, sameFailureLimit: 2 } },
    projects: {
      project: { root, publish: { enabled: false }, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }] },
      nested: { root: nested, publish: { enabled: false }, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }] }
    } };
}

function fixture(t, { goals, ...options } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-fewer-stops-')), root = path.join(home, 'repo');
  fs.mkdirSync(root);
  if (goals) {
    fs.mkdirSync(path.join(home, '.bridge'), { recursive: true });
    fs.writeFileSync(path.join(home, '.bridge', 'plans.json'), JSON.stringify({ version: 1, goals }));
  }
  const coordinator = new Coordinator(baseConfig(home, root), stubRegistry, { recoveryRetryMs: [1], ...options });
  coordinator.pump = async () => {};
  t.after(async () => { await coordinator.shutdown({ deployTimeoutMs: 1 }); removeTempDir(home); });
  return coordinator;
}

let serial = 0;
function stopped(coordinator, { reason = LIMIT, deadline = coordinator.now() - 1, task = {} } = {}) {
  const goal = coordinator.submit({ project: 'project', requestId: 'fewer-' + ++serial, goal: 'Update a.mjs' });
  Object.assign(goal, { status: 'needs_attention', reason, deadline });
  Object.assign(goal.tasks[0], { status: 'running', phase: 'work', attemptId: 'rev-' + serial }, task);
  return goal;
}
const frozen = goal => JSON.stringify(goal);
const routes = [
  ['plan resume', (coordinator, goal, extra = {}) => coordinator.resumePlan({ id: goal.id, reason: 'supervisor', ...extra }), /--extend-minutes/],
  ['plan review', (coordinator, goal, extra = {}) => coordinator.review({ id: goal.id, decision: 'continue', message: 'Keep going', ...extra }), /extendMinutes/]
];

async function gitFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-fewer-e2e-')), root = path.join(home, 'repo');
  fs.mkdirSync(root);
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'base']);
  return { home, root };
}

for (const [label, resume, option] of routes) {
  test('end to end: a plan cut off by its deadline really runs again through ' + label, async t => {
    const { home, root } = await gitFixture(t);
    let clock = Date.now(), workTurns = 0;
    const workDirs = new Set(), texts = [];
    const adapter = { apiVersion: API_VERSION, id: 'test', adapterVersion: '1', async open(context) {
      const queue = new EventQueue(context), close = async () => queue.end();
      return { handle: { sessionId: context.attemptId }, events: () => queue, close, cancel: async () => { await close(); return { stopped: true }; },
        async startTurn(request) {
          queue.turnId = request.turnId; queue.push('turn.started');
          if (context.readOnly) {
            const commit = request.text.match(/Candidate: ([a-f0-9]+)/)[1];
            queue.push('message.final', { text: JSON.stringify({ approved: true, commit, issues: [], stopReason: null }) });
            queue.push('turn.finished', { status: 'completed' });
          } else if (context.jobId === 'work') {
            workDirs.add(context.cwd); texts.push(request.text);
            // The first turn hangs until the deadline stop cancels it.
            if (++workTurns > 1) {
              fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = 2;\n');
              queue.push('message.final', { text: 'done' });
              queue.push('turn.finished', { status: 'completed' });
            }
          } else {
            queue.push('message.final', { text: 'done' });
            queue.push('turn.finished', { status: 'completed' });
          }
          return { turnId: request.turnId };
        } };
    } };
    const registry = { config: { budgetPools: {}, roles: {} }, route: () => 'worker', worker: id => ({ id }),
      resolve: async id => ({ worker: { id, harnessId: id, modelProfile: 'test', model: { billing: 'free' } }, adapter, probe: { version: 'test' } }) };
    const config = { ...baseConfig(home, root), projects: { project: { root, publish: { enabled: false }, checks: [{ command: '$node', args: ['--check', 'a.mjs'] }] } } };
    const coordinator = new Coordinator(config, registry, { now: () => clock, processTools: { list: async () => [{ pid: process.pid, ppid: 1, startedAt: T0 }], commands: async () => [{ pid: 1, ppid: 0, startedAt: T0, commandLine: 'init' }], kill: async () => {} } });
    t.after(async () => { await coordinator.shutdown({ deployTimeoutMs: 1 }); removeTempDir(home); });
    const goal = coordinator.submit({ project: 'project', requestId: 'e2e', goal: 'Update a.mjs', tasks: [{ id: 'work', goal: 'Update a.mjs' }] });
    await until(() => workTurns === 1 && goal.tasks[0].status === 'running');
    const workspace = goal.tasks[0].workspace.path;
    clock = goal.deadline + 1;
    await coordinator.stop(goal.id, LIMIT);
    await until(() => !coordinator.running.size);
    assert.equal(goal.status, 'needs_attention');

    await assert.rejects(resume(coordinator, goal), option);
    await assert.rejects(resume(coordinator, goal, { extendMinutes: 61 }), /must be a whole number from 1 to 60/);
    assert.equal(goal.status, 'needs_attention');

    const previous = goal.deadline;
    await resume(coordinator, goal, { extendMinutes: 30 });
    assert.equal(goal.deadline, clock + 30 * 60000);
    assert.ok(coordinator.timers.has(goal.id));
    const audit = goal.humanActions.find(action => action.type === 'plan_deadline_extended');
    assert.deepEqual([audit.extendMinutes, audit.previousDeadline, audit.deadline], [30, previous, clock + 30 * 60000]);

    await until(() => goal.status === 'awaiting_review');
    assert.equal(workTurns, 2);
    assert.deepEqual([...workDirs], [workspace]);
    assert.equal(fs.readFileSync(path.join(workspace, 'a.mjs'), 'utf8'), 'export const a = 2;\n');
  });

  test(label + ' refuses an unextended, over-cap, or busy deadline restart and changes nothing', async t => {
    const coordinator = fixture(t);
    const goal = stopped(coordinator);
    const before = frozen(goal);
    await assert.rejects(resume(coordinator, goal), option);
    for (const extendMinutes of [0, -1, 1.5, '5', 61]) await assert.rejects(resume(coordinator, goal, { extendMinutes }), /must be a whole number/);
    coordinator.externalProjectLock = () => true;
    await assert.rejects(resume(coordinator, goal, { extendMinutes: 5 }), /legacy job/);
    assert.equal(frozen(goal), before);
    coordinator.externalProjectLock = () => false;
    await resume(coordinator, goal, { extendMinutes: 5 });
    assert.equal(goal.status, 'running');
    assert.equal(goal.tasks[0].status, 'queued');
  });

  test(label + ' restores a reviewed integration instead of hanging, and rejects a changed one', async t => {
    const coordinator = fixture(t);
    const goal = stopped(coordinator, { task: { status: 'reviewed' } });
    Object.assign(goal, { reviewToken: 'token', publication: [], integration: { id: 'i', status: 'reviewed', commit: 'abc', reviewedCommit: 'abc' } });
    coordinator.reviewedIntegrationIntact = async () => false;
    const before = frozen(goal);
    await assert.rejects(resume(coordinator, goal, { extendMinutes: 5 }), /reviewed integration/);
    assert.equal(frozen(goal), before);
    coordinator.reviewedIntegrationIntact = async () => true;
    await resume(coordinator, goal, { extendMinutes: 5 });
    assert.equal(goal.status, 'awaiting_review');
    assert.equal(goal.reviewToken, 'token');
  });

  test(label + ' refuses a deadline restart once publication has started', async t => {
    const coordinator = fixture(t);
    const goal = stopped(coordinator);
    goal.publication = [{ step: 'applied' }];
    const before = frozen(goal);
    await assert.rejects(resume(coordinator, goal, { extendMinutes: 5 }), /Publication already started/);
    assert.equal(frozen(goal), before);
  });

  test(label + ' re-arms rate-limited sibling timers (audit #19)', async t => {
    const coordinator = fixture(t);
    const goal = coordinator.submit({ project: 'project', requestId: 'rate-' + ++serial, goal: 'x',
      tasks: [{ id: 'a', goal: 'a' }, { id: 'b', goal: 'b' }] });
    Object.assign(goal, { status: 'needs_attention', reason: LIMIT, deadline: coordinator.now() - 1 });
    Object.assign(goal.tasks[0], { status: 'running', phase: 'work' });
    Object.assign(goal.tasks[1], { status: 'paused_rate_limit', phase: 'work', resumeAt: coordinator.now() + 5 });
    await resume(coordinator, goal, { extendMinutes: 5 });
    assert.ok(coordinator.timers.has('rate:' + goal.id + '/b'));
    await until(() => goal.tasks[1].status === 'queued');
  });
}

test('#19 an auto-continue resume and a follow-up extension also re-arm paused tasks', async t => {
  const coordinator = fixture(t);
  for (const [reason, run] of [
    ['The same failure repeated', goal => coordinator.resumePlan({ id: goal.id, reason: 'go' })],
    ['Follow-up limit reached', goal => coordinator.review({ id: goal.id, taskId: 'a', decision: 'continue', expectedRevision: 'rev', message: 'go' })]
  ]) {
    const goal = coordinator.submit({ project: 'project', requestId: 'rate-' + ++serial, goal: 'x', tasks: [{ id: 'a', goal: 'a' }, { id: 'b', goal: 'b' }] });
    Object.assign(goal, { status: 'needs_attention', reason, deadline: coordinator.now() + 60000, followups: 10 });
    Object.assign(goal.tasks[0], { status: 'awaiting_review', phase: 'work', attemptId: 'rev' });
    Object.assign(goal.tasks[1], { status: 'paused_rate_limit', phase: 'work', resumeAt: coordinator.now() + 5 });
    await run(goal);
    await until(() => goal.tasks[1].status === 'queued');
    goal.status = 'completed';
  }
});

test('deadline restart puts each task back at the right step and keeps failure budgets', async t => {
  const coordinator = fixture(t);
  const goal = coordinator.submit({ project: 'project', requestId: 'steps-' + ++serial, goal: 'x', tasks: ['checking', 'review', 'rejected', 'pending', 'interrupted'].map(id => ({ id, goal: id })) });
  Object.assign(goal, { status: 'needs_attention', reason: LIMIT, deadline: coordinator.now() - 1, policyContinues: 7 });
  const [checking, review, rejected, pending, interrupted] = goal.tasks;
  Object.assign(checking, { status: 'checking', phase: 'work', workspace: { prepared: true }, policyContinues: 3 });
  Object.assign(review, { status: 'running', phase: 'review', reason: 'Changes requested by reviewer' });
  Object.assign(rejected, { status: 'awaiting_review', phase: 'review', reason: 'Changes requested by reviewer', reviewIssues: ['[7/10] wrong value'] });
  Object.assign(pending, { status: 'queued', phase: 'work', nextInstruction: 'Earlier guidance' });
  Object.assign(interrupted, { status: 'running', phase: 'work', workspace: { prepared: true } });
  await coordinator.resumePlan({ id: goal.id, reason: 'go', extendMinutes: 5 });
  assert.equal(checking.recheckOnly, true);
  assert.equal(checking.nextInstruction, undefined);
  assert.equal(review.phase, 'review');
  assert.equal(review.nextInstruction, undefined);
  assert.equal(rejected.phase, 'work');
  assert.match(rejected.nextInstruction, /wrong value/);
  assert.equal(pending.nextInstruction, 'Earlier guidance');
  assert.match(interrupted.nextInstruction, /time limit/);
  assert.ok(goal.tasks.every(task => task.status === 'queued'));
  assert.equal(goal.policyContinues, 7);
  assert.equal(checking.policyContinues, 3);
});

test('an interrupted integration keeps unmerged candidates and rechecks a finished merge', async t => {
  const coordinator = fixture(t);
  const make = (remainingCandidates, prepared = true) => {
    const goal = stopped(coordinator, { task: { status: 'reviewed', commit: 'c' } });
    const integration = { id: 'bridge-integration', goal: 'x', phase: 'integrate', status: 'running', dependsOn: [], workspace: { prepared }, remainingCandidates };
    goal.integration = integration; goal.tasks.push(integration);
    return { goal, integration };
  };
  const partial = make(['c2']);
  await coordinator.resumePlan({ id: partial.goal.id, reason: 'go', extendMinutes: 5 });
  assert.equal(partial.integration.phase, 'integration_repair');
  assert.deepEqual(partial.integration.remainingCandidates, ['c2']);
  partial.goal.status = 'completed';
  const merged = make([]);
  await coordinator.resumePlan({ id: merged.goal.id, reason: 'go', extendMinutes: 5 });
  assert.equal(merged.integration.phase, 'integrate');
  assert.equal(merged.integration.recheckOnly, true);
  merged.goal.status = 'completed';
  const unprepared = make(undefined, false);
  await coordinator.resumePlan({ id: unprepared.goal.id, reason: 'go', extendMinutes: 5 });
  assert.equal(unprepared.integration.phase, 'integrate');
  assert.notEqual(unprepared.integration.recheckOnly, true);
});

test('preparation resumes only from a recorded baseline', async t => {
  const coordinator = fixture(t);
  coordinator.workspaces = { assert: async () => {} };
  const calls = [];
  coordinator.runPreparation = async (_goal, _task, workspace) => { calls.push(workspace); workspace.prepared = true; };
  const goal = stopped(coordinator, { deadline: coordinator.now() + 60000 });
  const task = goal.tasks[0];
  task.workspace = { path: 'x', prepared: false };
  await assert.rejects(coordinator.workspaceFor(goal, task, null), /preparation is incomplete/);
  assert.equal(calls.length, 0);
  task.workspace.prepareFingerprint = 'baseline';
  await coordinator.workspaceFor(goal, task, null);
  assert.equal(calls.length, 1);
});

test('only an interrupted preparation stays eligible to run again', async t => {
  const { home, root } = await gitFixture(t);
  let clock = Date.now();
  const config = { ...baseConfig(home, root) };
  config.projects.project.prepare = [{ command: '$node', args: ['-e', 'process.exit(2)'] }];
  const coordinator = new Coordinator(config, stubRegistry, { now: () => clock });
  coordinator.pump = async () => {};
  t.after(async () => { await coordinator.shutdown({ deployTimeoutMs: 1 }); removeTempDir(home); });
  const goal = coordinator.submit({ project: 'project', requestId: 'prepare-' + ++serial, goal: 'x' });
  const baseline = await fingerprint(root);
  const runtime = { abort: new AbortController() };

  goal.deadline = clock + 60000;
  const failed = { path: root, prepared: false, prepareFingerprint: baseline };
  await assert.rejects(coordinator.runPreparation(goal, goal.tasks[0], failed, runtime), /preparation failed/);
  assert.equal(failed.prepareFingerprint, undefined);

  clock = goal.deadline + 1;
  const interrupted = { path: root, prepared: false, prepareFingerprint: baseline };
  await assert.rejects(coordinator.runPreparation(goal, goal.tasks[0], interrupted, runtime));
  assert.equal(interrupted.prepareFingerprint, baseline);
  assert.equal(interrupted.prepared, false);
});

test('stops that need a person stay out of the deadline path', async t => {
  const coordinator = fixture(t);
  for (const reason of ['Needs a human decision (changes_requested)', 'DeepSeek billing requires attention: HTTP 402', 'Deploy failed after push']) {
    assert.equal(resumableStop(reason), null);
    const goal = stopped(coordinator, { reason });
    const before = frozen(goal);
    await assert.rejects(coordinator.resumePlan({ id: goal.id, reason: 'go', extendMinutes: 5 }), /not resumable/);
    await assert.rejects(coordinator.review({ id: goal.id, decision: 'continue', message: 'go', extendMinutes: 5 }));
    assert.equal(frozen(goal), before);
    goal.status = 'completed';
  }
});

test('a retryable failure at the deadline is a time-limit stop unless it may need a person', async t => {
  let clock = 1_000_000;
  const coordinator = fixture(t, { now: () => clock });
  const fail = async message => {
    const goal = stopped(coordinator, { deadline: clock + 1000 });
    goal.status = 'running'; delete goal.reason;
    clock += 2000;
    await coordinator.taskError(goal, goal.tasks[0], Object.assign(new Error(message), { retryable: true }));
    const reason = goal.reason;
    goal.status = 'completed';
    return reason;
  };
  assert.equal(await fail('Harness closed without a verified turn completion'), LIMIT);
  assert.match(await fail('Harness requested approval to change the credential'), /credential/);
  const goal = stopped(coordinator, { deadline: clock + 1000 });
  goal.status = 'running'; delete goal.reason;
  clock += 2000;
  await coordinator.taskError(goal, goal.tasks[0], new Error('Reviewer modified files; candidate approval is invalid'));
  assert.match(goal.reason, /Reviewer modified files/);
});

test('busy never stops a queued plan, and it is admitted when the lock frees', async t => {
  const coordinator = fixture(t);
  const realPump = Coordinator.prototype.pump.bind(coordinator);
  coordinator.prepare = async goal => { goal.status = 'running'; goal.deadline = coordinator.now() + 60000; };
  const goal = coordinator.submit({ project: 'project', requestId: 'queued-' + ++serial, goal: 'x' });
  goal.tasks[0].status = 'paused_rate_limit';
  goal.tasks[0].resumeAt = coordinator.now() + 60000;
  coordinator.externalProjectLock = () => true;
  await realPump();
  assert.equal(goal.status, 'queued');
  assert.equal(goal.reason, undefined);
  coordinator.externalProjectLock = () => false;
  await realPump();
  assert.equal(goal.status, 'running');
});

const markerGoal = (token, extra = {}) => ({ id: 'g', project: 'project', status: 'running', deadline: Date.now() + 60000, followups: 0, publication: [], events: [],
  tasks: [{ id: 'work', status: 'running', phase: 'work', dependsOn: [], failures: 0, noProgress: 0, attempt: 1,
    spawn: { status: 'spawning', token, attemptId: 'a', intentAt: Date.now() - 500, daemonPid: 4242 } }], ...extra });
const row = (pid, ppid, startedAt, commandLine) => ({ pid, ppid, startedAt, commandLine });

function flakyTools(failures, table) {
  let left = failures;
  const tools = { killed: [], table, calls: 0,
    commands: async () => { tools.calls++; if (left-- > 0) throw new Error('CIM unavailable'); return tools.table; },
    list: async () => tools.table,
    kill: async pid => { tools.killed.push(pid); tools.table = tools.table.filter(item => item.pid !== pid); } };
  return tools;
}

test('#22 a failed lookup retries, then clears the quarantine and restores the plan', async t => {
  const tools = flakyTools(3, [row(1, 0, T0, 'init')]);
  const coordinator = fixture(t, { goals: [markerGoal(newSpawnToken())], processTools: tools, recoveryRetryMs: [20] });
  await coordinator.recovery;
  const goal = coordinator.get('g');
  assert.equal(goal.status, 'needs_attention');
  assert.match(goal.reason, /could not be confirmed/);
  assert.equal(coordinator.orphans.size, 1);
  await until(() => goal.status === 'running');
  assert.equal(coordinator.orphans.size, 0);
  assert.equal(coordinator.capacity.held.size, 0);
  assert.equal(goal.tasks[0].status, 'queued');
  assert.equal(goal.tasks[0].spawn, undefined);
  assert.ok(coordinator.timers.has(goal.id));
  assert.deepEqual(tools.killed, []);
  assert.equal(goal.events.filter(event => event.type === 'orphan_unconfirmed').length, 1);
  assert.ok(goal.events.some(event => event.type === 'plan_auto_restored'));
});

test('#22 a retry kills only a worker proven by its launch token', async t => {
  const token = newSpawnToken();
  const tools = flakyTools(1, [row(800, 4242, new Date().toISOString(), spawnArgv0('codex.exe', token) + ' app-server'), row(900, 1, T0, 'unrelated')]);
  const coordinator = fixture(t, { goals: [markerGoal(token)], processTools: tools });
  await coordinator.recovery;
  const goal = coordinator.get('g');
  await until(() => goal.status === 'running');
  assert.deepEqual(tools.killed, [800]);
});

test('#22 a retry that finds an unprovable owner stops retrying and stays manual', async t => {
  const tools = flakyTools(1, [row(800, 4242, new Date().toISOString(), null)]);
  const coordinator = fixture(t, { goals: [markerGoal(newSpawnToken())], processTools: tools });
  await coordinator.recovery;
  const goal = coordinator.get('g');
  await until(() => /\(unverified\)/.test(goal.reason));
  const calls = tools.calls;
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(tools.calls, calls);
  assert.equal(goal.status, 'needs_attention');
  assert.deepEqual(tools.killed, []);
  assert.equal(coordinator.orphans.size, 1);
  assert.equal(coordinator.capacity.held.size, 1);
});

test('#22 a PID whose start time does not match is never killed or retried', async t => {
  const pid = process.ppid;
  const killed = [];
  let lookups = 0;
  const goals = [{ id: 'g', project: 'project', status: 'running', deadline: Date.now() + 60000, followups: 0, publication: [], events: [],
    tasks: [{ id: 'work', status: 'running', phase: 'work', dependsOn: [], failures: 0, noProgress: 0, attempt: 1, session: { processId: pid }, sessionStopped: false }] }];
  const coordinator = fixture(t, { goals, processTools: { list: async () => { lookups++; return [{ pid, ppid: 1, startedAt: T0 }]; }, kill: async item => { killed.push(item); } } });
  await coordinator.recovery;
  const goal = coordinator.get('g');
  assert.match(goal.reason, /\(unverified\)/);
  const seen = lookups;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(lookups, seen);
  assert.deepEqual(killed, []);
  assert.equal(goal.status, 'needs_attention');
});

test('#22 a dead root PID alone does not release a worker still being rechecked', async t => {
  const deadPid = 2 ** 30;
  const goals = [{ id: 'g', project: 'project', status: 'needs_attention', deadline: Date.now() + 60000,
    reason: 'Worker exit could not be confirmed after restart (unconfirmed). Stop the old worker before continuing.', followups: 0, publication: [], events: [],
    tasks: [{ id: 'work', status: 'recovering', phase: 'work', dependsOn: [], failures: 0, noProgress: 0, attempt: 1, sessionStopUnconfirmed: true,
      session: { processId: deadPid, processStartedAt: T0 } }] }];
  let healthy = false;
  const tools = { list: async () => { if (!healthy) throw new Error('CIM unavailable'); return [{ pid: 1, ppid: 0, startedAt: T0 }]; }, kill: async () => {} };
  const coordinator = fixture(t, { goals, processTools: tools, recoveryRetryMs: [5] });
  await coordinator.recovery;
  const goal = coordinator.get('g');
  coordinator.status();
  assert.equal(coordinator.orphans.size, 1);
  assert.equal(goal.status, 'needs_attention');
  healthy = true;
  await until(() => goal.status === 'running');
  assert.equal(coordinator.orphans.size, 0);
});

test('#22 an expired plan is cleared but waits for an explicit extension', async t => {
  const tools = flakyTools(1, [row(1, 0, T0, 'init')]);
  const coordinator = fixture(t, { goals: [markerGoal(newSpawnToken(), { deadline: Date.now() + 40 })], processTools: tools, recoveryRetryMs: [120] });
  await coordinator.recovery;
  const goal = coordinator.get('g');
  await until(() => coordinator.orphans.size === 0);
  assert.equal(goal.status, 'needs_attention');
  assert.match(goal.reason, /could not be confirmed/);
  await assert.rejects(coordinator.review({ id: goal.id, decision: 'continue', message: 'go' }), /extendMinutes/);
  await coordinator.review({ id: goal.id, decision: 'continue', message: 'go', extendMinutes: 5 });
  assert.equal(goal.status, 'running');
});

test('#22 a restore blocked by a busy project happens on a later pump', async t => {
  const tools = flakyTools(1, [row(1, 0, T0, 'init')]);
  const coordinator = fixture(t, { goals: [markerGoal(newSpawnToken())], processTools: tools });
  coordinator.externalProjectLock = () => true;
  await coordinator.recovery;
  const goal = coordinator.get('g');
  await until(() => coordinator.orphans.size === 0);
  assert.equal(goal.status, 'needs_attention');
  coordinator.externalProjectLock = () => false;
  await Coordinator.prototype.pump.call(coordinator);
  assert.equal(goal.status, 'running');
});

test('#22 a plan stopped for another reason is cleared but not restarted', async t => {
  const tools = flakyTools(1, [row(1, 0, T0, 'init')]);
  const goals = [markerGoal(newSpawnToken(), { status: 'needs_attention', reason: 'DeepSeek billing requires attention: HTTP 402' })];
  const coordinator = fixture(t, { goals, processTools: tools });
  await coordinator.recovery;
  const goal = coordinator.get('g');
  await until(() => coordinator.orphans.size === 0);
  await Coordinator.prototype.pump.call(coordinator);
  assert.equal(goal.status, 'needs_attention');
  assert.match(goal.reason, /billing/);
});

test('#22 the legacy engine retries a failed lookup and releases its lock', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-fewer-engine-'));
  t.after(() => removeTempDir(home));
  fs.mkdirSync(path.join(home, '.bridge'), { recursive: true });
  const job = { id: 'j', project: 'project', goal: 'x', status: 'running', events: [], spawn: { status: 'spawning', token: newSpawnToken(), intentAt: Date.now() - 500, daemonPid: 4242 } };
  fs.writeFileSync(path.join(home, '.bridge', 'state.json'), JSON.stringify({ version: 1, jobs: [job] }));
  const config = { home, maxConcurrent: 1, limits: { maxMinutes: 1 }, projects: { project: { root: home, publish: { enabled: false } } } };
  const engine = new Engine(config, { processTools: flakyTools(2, [row(1, 0, T0, 'init')]), recoveryRetryMs: [1] });
  t.after(() => engine.shutdown());
  await engine.recovery;
  assert.equal(engine.hasProjectLock(home), true);
  await until(() => !engine.unconfirmed.has('j'));
  assert.equal(engine.hasProjectLock(home), false);
  assert.equal(engine.get('j').status, 'needs_attention');
  assert.doesNotMatch(engine.get('j').reason, /could not be confirmed/);
});

test('retry schedule backs off, repeats its last delay, and stops on close', async () => {
  const retries = new RecoveryRetries([1, 2]);
  let runs = 0;
  retries.schedule('key', async () => { runs++; return true; });
  retries.schedule('key', async () => { assert.fail('one schedule per key'); });
  await until(() => runs >= 4);
  await retries.close();
  const seen = runs;
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(runs, seen);
  retries.schedule('later', async () => { assert.fail('closed'); });
  assert.equal(retries.entries.size, 0);
});

test('restart requeues a task interrupted during checks instead of leaving it stuck', async t => {
  const goals = [{ id: 'g', project: 'project', status: 'running', deadline: Date.now() + 60000, followups: 0, publication: [], events: [],
    tasks: [{ id: 'work', status: 'checking', phase: 'work', dependsOn: [], failures: 0, noProgress: 0, attempt: 1, sessionStopped: true }] }];
  const coordinator = fixture(t, { goals });
  assert.equal(coordinator.get('g').tasks[0].status, 'queued');
});

test('a recoverable review continue also requeues checking tasks and interrupted children', async t => {
  const coordinator = fixture(t);
  const goal = stopped(coordinator, { reason: 'Bridge stopped; inspect retained worktrees before resuming', deadline: coordinator.now() + 60000, task: { status: 'checking' } });
  goal.tasks.push({ id: 'bridge-1', parentTaskId: goal.tasks[0].id, goal: 'child', status: 'running', phase: 'work', dependsOn: [], failures: 0, noProgress: 0, attempt: 1 });
  await coordinator.review({ id: goal.id, decision: 'continue', message: 'go' });
  assert.equal(goal.tasks[0].status, 'queued');
  assert.equal(goal.tasks[1].status, 'queued');
});
