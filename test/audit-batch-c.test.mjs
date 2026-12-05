import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Coordinator } from '../src/core/coordinator.mjs';
import { git } from '../src/core/workspaces.mjs';
import { EventQueue, API_VERSION } from '../src/harness/contracts.mjs';
import { terminateWorkerTree, workerTree } from '../src/core/process-recovery.mjs';
import { parseAcceptFailure, parsePlanResume } from '../src/core/plan-resume.mjs';
import { removeTempDir } from './tmp.mjs';

const T0 = '2026-11-21T00:00:00.000Z', T1 = '2026-11-21T00:00:01.000Z', T2 = '2026-11-21T00:00:02.000Z';

async function until(check, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 15)); }
  assert.fail('Timed out');
}

function makeAdapter(counts) {
  return { apiVersion: API_VERSION, id: 'test', adapterVersion: '1', async open(context) {
    if (context.readOnly) counts.reviews++; else counts.work++;
    const queue = new EventQueue(context), close = async () => queue.end();
    return { handle: { sessionId: context.attemptId }, events: () => queue, close, cancel: close, startTurn(request) {
      queue.turnId = request.turnId; queue.push('turn.started');
      if (context.readOnly) {
        const commit = request.text.match(/Candidate: ([a-f0-9]+)/)[1];
        queue.push('message.final', { text: JSON.stringify({ approved: true, commit, issues: [] }) });
      } else {
        fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = ' + (counts.work + 1) + ';\n');
        queue.push('message.final', { text: 'done' });
      }
      queue.push('turn.finished', { status: 'completed' });
      return { turnId: request.turnId };
    } };
  } };
}

async function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-batch-c-')), root = path.join(home, 'repo');
  fs.mkdirSync(root);
  const cleanups = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); removeTempDir(home); });
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'base']);
  const config = { home, maxConcurrent: 3, limits: { maxFollowups: 10, maxNoProgress: 5, maxMinutes: 60 },
    policy: { autoContinue: { enabled: true, maxPerTask: 4, maxPerPlan: 12, sameFailureLimit: 1 } },
    projects: { project: { root, publish: { enabled: false }, checks: [{ command: '$node', args: ['--check', 'a.mjs'] }] } } };
  const counts = { work: 0, reviews: 0 };
  const adapter = makeAdapter(counts);
  const registry = { config: { budgetPools: {}, roles: {} }, route: () => 'worker', worker: id => ({ id }),
    async resolve(id) { return { worker: { id, model: { billing: 'free' } }, adapter, probe: {} }; } };
  const open = (extra = {}) => {
    const coordinator = new Coordinator(config, registry, { ...options, ...extra });
    cleanups.push(() => coordinator.shutdown());
    return coordinator;
  };
  return { home, root, config, registry, counts, open };
}

function persist(home, goals) {
  fs.mkdirSync(path.join(home, '.bridge'), { recursive: true });
  fs.writeFileSync(path.join(home, '.bridge', 'plans.json'), JSON.stringify({ version: 1, goals }));
}

const runningGoal = (session, deadline = Date.now() + 60000) => ({ id: 'g', project: 'project', status: 'running', deadline, followups: 0,
  publication: [], events: [], tasks: [{ id: 'work', status: 'running', phase: 'work', dependsOn: [], failures: 0, noProgress: 0, attempt: 1, session, sessionStopped: false }] });

test('#7 restart kills and confirms the old worker tree before requeueing', async t => {
  const { home, open } = await fixture(t);
  // The current test process is a guaranteed-live PID; its table entry is faked.
  const workerPid = process.ppid;
  let table = [{ pid: workerPid, ppid: 1, startedAt: T0 }, { pid: 999001, ppid: workerPid, startedAt: T1 }];
  const killed = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const tools = { list: async () => { await gate; return table; }, kill: async pid => { killed.push(pid); table = table.filter(item => item.pid !== pid); } };
  persist(home, [runningGoal({ processId: workerPid, processStartedAt: T0 })]);
  const coordinator = open({ processTools: tools });
  coordinator.pump = async () => {};
  const task = coordinator.get('g').tasks[0];
  assert.equal(task.status, 'recovering');
  assert.equal(coordinator.orphans.size, 1);
  release();
  await coordinator.recovery;
  assert.deepEqual(new Set(killed), new Set([workerPid, 999001]));
  assert.equal(task.status, 'queued');
  assert.equal(coordinator.orphans.size, 0);
  assert.ok(coordinator.get('g').events.some(event => event.type === 'orphan_reaped'));
});

test('#7 a worker without a verified identity is not killed or requeued', async t => {
  const { home, open } = await fixture(t);
  const killed = [];
  const tools = { list: async () => [{ pid: process.ppid, ppid: 1, startedAt: T0 }], kill: async pid => { killed.push(pid); } };
  persist(home, [runningGoal({ processId: process.ppid })]);
  const coordinator = open({ processTools: tools });
  await coordinator.recovery;
  const goal = coordinator.get('g');
  assert.equal(goal.status, 'needs_attention');
  assert.match(goal.reason, /could not be confirmed/);
  assert.equal(goal.tasks[0].status, 'recovering');
  assert.deepEqual(killed, []);
  assert.equal(coordinator.orphans.size, 1);
});

test('#7 a reused PID is left alone and only the original worker children are stopped', async () => {
  const list = [{ pid: 50, ppid: 1, startedAt: T2 }, { pid: 51, ppid: 50, startedAt: T1 }, { pid: 52, ppid: 50, startedAt: T2 }];
  assert.deepEqual(workerTree(list, 50, T0).map(item => item.pid), [51]);
  let table = [...list];
  const killed = [];
  const result = await terminateWorkerTree({ pid: 50, startedAt: T0 }, { selfPid: 7, pollMs: 1,
    tools: { list: async () => table, kill: async pid => { killed.push(pid); table = table.filter(item => item.pid !== pid); } } });
  assert.equal(result.outcome, 'killed');
  assert.deepEqual(killed, [51]);
  assert.equal((await terminateWorkerTree({ pid: 7, startedAt: T0 }, { selfPid: 7, tools: { list: async () => table, kill: async () => {} } })).outcome, 'unverified');
});

test('#7 a process that survives kill stays unconfirmed', async () => {
  const table = [{ pid: 60, ppid: 1, startedAt: T0 }];
  const result = await terminateWorkerTree({ pid: 60, startedAt: T0 }, { selfPid: 7, timeoutMs: 20, pollMs: 5, tools: { list: async () => table, kill: async () => {} } });
  assert.equal(result.outcome, 'unconfirmed');
  assert.deepEqual(result.remaining, [60]);
});

test('#8 continue is refused while the worker lease is held, then works after it clears', async t => {
  const { open } = await fixture(t);
  const coordinator = open();
  coordinator.pump = async () => {};
  const goal = coordinator.submit({ project: 'project', requestId: 'lease', goal: 'Update a.mjs' });
  goal.status = 'needs_attention'; goal.reason = 'Worker exit could not be confirmed: close failed'; goal.deadline = Date.now() + 60000;
  const task = goal.tasks[0]; task.status = 'awaiting_review'; task.sessionStopUnconfirmed = true;
  const key = goal.id + '/' + task.id;
  coordinator.capacity.acquire(key);
  coordinator.orphans.set(key, { pid: undefined, project: 'project' });
  await assert.rejects(coordinator.review({ id: goal.id, decision: 'continue', message: 'go' }), /has not confirmed exit/);
  assert.equal(goal.status, 'needs_attention');
  assert.equal(task.status, 'awaiting_review');
  coordinator.orphans.delete(key);
  coordinator.capacity.release(key);
  await coordinator.review({ id: goal.id, decision: 'continue', message: 'go' });
  assert.equal(goal.status, 'running');
  assert.equal(task.status, 'queued');
  assert.equal(task.sessionStopUnconfirmed, false);
});

test('#8 pump skips a held lease and contains an unexpected error', async t => {
  const { open } = await fixture(t);
  const coordinator = open();
  const realPump = coordinator.pump.bind(coordinator);
  coordinator.pump = async () => {};
  const goal = coordinator.submit({ project: 'project', requestId: 'pump', goal: 'Update a.mjs' });
  goal.status = 'running'; goal.deadline = Date.now() + 60000;
  const key = goal.id + '/' + goal.tasks[0].id;
  coordinator.capacity.acquire(key);
  await realPump();
  assert.equal(goal.tasks[0].status, 'queued');
  assert.equal(goal.status, 'running');
  coordinator.capacity.release(key);
  goal.tasks[0].dependsOn = ['missing'];
  await realPump();
  assert.equal(goal.status, 'needs_attention');
  assert.match(goal.reason, /Scheduling failed/);
  assert.ok(goal.events.some(event => event.type === 'pump_failed'));
});

test('#8 a rejected automatic deploy is recorded instead of escaping', async t => {
  const { open, counts } = await fixture(t);
  const coordinator = open();
  const rejections = [];
  const onRejection = error => rejections.push(error);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  coordinator.deploy = async () => { throw new Error('deploy refused'); };
  const goal = coordinator.submit({ project: 'project', requestId: 'deploy', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', goal.reason);
  goal.deployOnComplete = true;
  await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Reviewed' });
  await until(() => goal.events.some(event => event.type === 'deploy_failed'));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(goal.status, 'completed');
  assert.deepEqual(rejections, []);
  assert.ok(counts.work >= 1);
});

async function reviewedThenRestarted(t) {
  const context = await fixture(t);
  const first = context.open();
  const goal = first.submit({ project: 'project', requestId: 'reviewed', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', goal.reason);
  const token = goal.reviewToken;
  await first.shutdown();
  const second = context.open();
  const restored = second.get(goal.id);
  assert.equal(restored.status, 'needs_attention');
  return { ...context, second, restored, token };
}

test('#11 continue restores awaiting_review for an intact reviewed integration', async t => {
  const { second, restored, token, root, counts } = await reviewedThenRestarted(t);
  const before = { ...counts };
  await second.review({ id: restored.id, decision: 'continue', message: 'Restarted safely' });
  assert.equal(restored.status, 'awaiting_review');
  assert.equal(restored.reviewToken, token);
  assert.ok(restored.events.some(event => event.type === 'review_restored'));
  await second.review({ id: restored.id, decision: 'complete', expectedRevision: token, message: 'Reviewed' });
  await until(() => ['completed', 'needs_attention'].includes(restored.status));
  assert.equal(restored.status, 'completed', restored.reason);
  assert.deepEqual({ ...counts }, before);
  assert.match(fs.readFileSync(path.join(root, 'a.mjs'), 'utf8'), /a = /);
});

test('#11 a changed reviewed worktree is not restored', async t => {
  const { second, restored } = await reviewedThenRestarted(t);
  fs.writeFileSync(path.join(restored.integration.workspace.path, 'a.mjs'), 'export const a = 99;\n');
  await assert.rejects(second.review({ id: restored.id, decision: 'continue', message: 'Try' }), /changed/);
  assert.equal(restored.status, 'needs_attention');
});

function stoppedGoal(coordinator, reason, extra = {}) {
  coordinator.pump = async () => {};
  const goal = coordinator.submit({ project: 'project', requestId: 'stop-' + reason, goal: 'Update a.mjs' });
  Object.assign(goal, { status: 'needs_attention', reason, deadline: Date.now() + 60000, policyContinues: 12 });
  Object.assign(goal.tasks[0], { status: 'awaiting_review', phase: 'review', reason: 'Changes requested by reviewer', policyContinues: 4,
    failureCounts: { abc: 2 }, checkAutoContinues: 2, autoRetries: 1, ...extra });
  return goal;
}

test('#10 plan resume gives a fresh audited budget and is required for auto-continue stops', async t => {
  const { open } = await fixture(t);
  const coordinator = open();
  const goal = stoppedGoal(coordinator, 'The same failure repeated');
  await assert.rejects(coordinator.resumePlan({ id: goal.id }), /resume reason/);
  await coordinator.pump();
  assert.equal(goal.status, 'needs_attention');
  await coordinator.resumePlan({ id: goal.id, reason: 'Fixed the flaky fixture', message: 'Retry the fix' });
  const task = goal.tasks[0];
  assert.equal(goal.status, 'running');
  assert.equal(goal.policyContinues, 0);
  assert.deepEqual([task.policyContinues, task.failureCounts, task.checkAutoContinues, task.autoRetries], [0, {}, 0, 0]);
  assert.equal(task.phase, 'work');
  assert.equal(task.status, 'queued');
  assert.equal(task.nextInstruction, 'Retry the fix');
  const audit = goal.events.find(event => event.type === 'plan_resumed');
  assert.equal(audit.reason, 'Fixed the flaky fixture');
  assert.equal(audit.stopReason, 'sameFailure');
  assert.equal(audit.previousBudget.plan, 12);
  assert.equal(goal.humanActions.length, 1);
  await assert.rejects(coordinator.resumePlan({ id: goal.id, reason: 'again' }), /needs_attention/);
});

test('#10 human-decision stops and held leases cannot use plan resume', async t => {
  const { open } = await fixture(t);
  const coordinator = open();
  const human = stoppedGoal(coordinator, 'Needs a human decision (checks_failed)');
  await assert.rejects(coordinator.resumePlan({ id: human.id, reason: 'try' }), /not resumable/);
  assert.equal(human.status, 'needs_attention');
  const held = stoppedGoal(coordinator, 'Auto-continue limit reached for this plan');
  const key = held.id + '/' + held.tasks[0].id;
  coordinator.capacity.acquire(key);
  await assert.rejects(coordinator.resumePlan({ id: held.id, reason: 'try' }), /has not confirmed exit/);
  assert.equal(held.policyContinues, 12);
  coordinator.capacity.release(key);
});

test('#10 known-failure acceptance is explicit, audited, and does not resume', async t => {
  const { open } = await fixture(t);
  const coordinator = open();
  const failure = 'test/a.test.mjs :: flaky';
  const goal = stoppedGoal(coordinator, 'The same failure repeated', { phase: 'work', reason: 'Independent checks failed', workspace: { prepared: true, path: 'x' },
    checks: { ok: false, results: [{ ok: false, novelFailures: [failure] }] } });
  await assert.rejects(coordinator.acceptKnownFailure({ id: goal.id, failure, reason: '' }), /acceptance reason/);
  await assert.rejects(coordinator.acceptKnownFailure({ id: goal.id, failure: 'test/', reason: 'broad' }), /not reported/);
  assert.deepEqual(goal.knownFailures, []);
  await coordinator.acceptKnownFailure({ id: goal.id, failure, reason: 'Tracked upstream' });
  assert.deepEqual(goal.knownFailures, [failure]);
  assert.equal(goal.status, 'needs_attention');
  assert.equal(goal.tasks[0].status, 'awaiting_review');
  const audit = goal.events.find(event => event.type === 'known_failure_accepted');
  assert.equal(audit.failure, failure);
  assert.equal(audit.reason, 'Tracked upstream');
  await coordinator.resumePlan({ id: goal.id, reason: 'Accepted failure' });
  assert.equal(goal.tasks[0].recheckOnly, true);
  assert.equal(goal.tasks[0].nextInstruction, undefined);
});

test('#10 CLI parsers require the documented fields', () => {
  assert.deepEqual(parsePlanResume(['p1', '--reason', 'why', '--message', 'next']), { id: 'p1', reason: 'why', message: 'next' });
  assert.deepEqual(parseAcceptFailure(['p1', '--failure', 'a.test.mjs :: x', '--reason', 'why']), { id: 'p1', failure: 'a.test.mjs :: x', reason: 'why' });
  assert.throws(() => parsePlanResume(['p1']), /plan resume/);
  assert.throws(() => parsePlanResume(['--reason', 'why']), /plan resume/);
  assert.throws(() => parsePlanResume(['p1', '--reason', 'why', '--force', 'x']), /plan resume/);
  assert.throws(() => parseAcceptFailure(['p1', '--failure', 'x']), /accept-failure/);
});
