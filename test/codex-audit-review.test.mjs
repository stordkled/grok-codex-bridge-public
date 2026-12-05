import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Coordinator } from '../src/core/coordinator.mjs';
import { removeTempDir } from './tmp.mjs';

const RESTARTED = 'Bridge restarted. Inspect retained worktrees, usage and publication stage before continuing.';
const FOLLOWUP = 'Follow-up limit reached';
const registry = { config: { budgetPools: {}, roles: {} }, route: () => 'worker', worker: id => ({ id }), resolve: async () => ({}) };

function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-audit-review-')), root = path.join(home, 'repo'), nested = path.join(root, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  const config = { home, maxConcurrent: 3, limits: { maxFollowups: 10, maxNoProgress: 5, maxMinutes: 60 },
    policy: { autoContinue: { enabled: true, maxPerTask: 4, maxPerPlan: 12, sameFailureLimit: 2 } },
    projects: {
      project: { root, publish: { enabled: false }, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }] },
      nested: { root: nested, publish: { enabled: false }, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }] }
    } };
  const coordinator = new Coordinator(config, registry, options);
  coordinator.pump = async () => {};
  t.after(async () => { await coordinator.shutdown({ deployTimeoutMs: 1 }); removeTempDir(home); });
  return { coordinator, config };
}

let serial = 0;
function stopped(coordinator, reason, deadline, project = 'project') {
  const goal = coordinator.submit({ project, requestId: 'review-' + ++serial, goal: 'Update a.mjs' });
  Object.assign(goal, { status: 'needs_attention', reason, deadline, followups: reason === FOLLOWUP ? 10 : 0 });
  Object.assign(goal.tasks[0], { status: 'awaiting_review', phase: 'review', attemptId: 'rev-' + serial, reason: 'Changes requested by reviewer' });
  return goal;
}

function reviewedIntegration(coordinator, deadline) {
  const goal = stopped(coordinator, RESTARTED, deadline);
  goal.tasks[0].status = 'reviewed';
  Object.assign(goal, { reviewToken: 'token', publication: [],
    integration: { id: 'integration', status: 'reviewed', commit: 'abc', reviewedCommit: 'abc' } });
  return goal;
}

const continueInput = (goal, extra = {}) => ({ id: goal.id, taskId: goal.tasks[0].id, decision: 'continue',
  expectedRevision: goal.tasks[0].attemptId, message: 'Keep going', ...extra });
const frozen = goal => JSON.stringify(goal);

for (const [label, reason] of [['recoverable stop', RESTARTED], ['follow-up limit', FOLLOWUP]]) {
  test('busy project refuses a ' + label + ' continue and changes nothing', async t => {
    const { coordinator } = fixture(t);
    const goal = stopped(coordinator, reason, Date.now() + 60000);
    const other = coordinator.submit({ project: 'nested', requestId: 'other-' + ++serial, goal: 'Other' });
    Object.assign(other, { status: 'running', deadline: Date.now() + 60000 });
    const refusals = [
      [() => {}, new RegExp('in use by plan ' + other.id)],
      [() => { other.status = 'completed'; coordinator.deployLog.start({ deployId: 'd-' + serial, project: 'project', at: 1 }); }, /deploy/],
      // The persistent needsManual lock outlives the running record.
      [() => { coordinator.deployLog.hold('d-' + serial); assert.equal(coordinator.deployLog.running.size, 0); }, /deploy/],
      [() => { coordinator.deployLog.release('d-' + serial, 'inspected'); coordinator.externalProjectLock = () => true; }, /legacy job/],
      [() => { coordinator.externalProjectLock = () => false; coordinator.orphans.set('orphan/x/y', { pid: undefined, project: 'nested' }); }, /unconfirmed worker/]
    ];
    const before = frozen(goal);
    for (const [arrange, expected] of refusals) {
      arrange();
      await assert.rejects(coordinator.review(continueInput(goal)), expected);
      assert.equal(frozen(goal), before);
    }
    coordinator.orphans.clear();
    await coordinator.review(continueInput(goal));
    assert.equal(goal.status, 'running');
    assert.equal(goal.tasks[0].status, 'queued');
  });

  test('expired ' + label + ' continue needs a bounded extendMinutes', async t => {
    let clock = 1_000_000;
    const { coordinator } = fixture(t, { now: () => clock });
    const expired = clock - 1;
    const goal = stopped(coordinator, reason, expired);
    const before = frozen(goal);
    await assert.rejects(coordinator.review(continueInput(goal)), /deadline has passed.*extendMinutes/);
    assert.equal(frozen(goal), before);
    for (const extendMinutes of [0, -1, 1.5, '5', 61, null]) {
      await assert.rejects(coordinator.review(continueInput(goal, { extendMinutes })), /extendMinutes must be/);
      assert.equal(frozen(goal), before);
    }
    await coordinator.review(continueInput(goal, { extendMinutes: 7 }));
    assert.equal(goal.status, 'running');
    assert.equal(goal.deadline, clock + 7 * 60000);
    const audit = goal.humanActions.at(-1);
    assert.deepEqual([audit.type, audit.extendMinutes, audit.previousDeadline, audit.deadline],
      ['plan_deadline_extended', 7, expired, clock + 7 * 60000]);
    assert.ok(goal.events.some(event => event.type === 'plan_deadline_extended'));
  });

  test('open deadline is kept on a ' + label + ' continue and cannot be extended', async t => {
    const { coordinator } = fixture(t);
    const deadline = Date.now() + 5 * 60000;
    const goal = stopped(coordinator, reason, deadline);
    const before = frozen(goal);
    await assert.rejects(coordinator.review(continueInput(goal, { extendMinutes: 5 })), /has not passed; remove extendMinutes/);
    assert.equal(frozen(goal), before);
    await coordinator.review(continueInput(goal));
    assert.equal(goal.deadline, deadline);
    assert.equal(goal.humanActions, undefined);
  });
}

test('restoring a reviewed integration is refused while the project is busy', async t => {
  const { coordinator } = fixture(t);
  coordinator.reviewedIntegrationIntact = async () => true;
  const goal = reviewedIntegration(coordinator, Date.now() + 60000);
  coordinator.externalProjectLock = () => true;
  const before = frozen(goal);
  await assert.rejects(coordinator.review({ id: goal.id, decision: 'continue', message: 'Restore' }), /legacy job/);
  assert.equal(frozen(goal), before);
  coordinator.externalProjectLock = () => false;
  await coordinator.review({ id: goal.id, decision: 'continue', message: 'Restore' });
  assert.equal(goal.status, 'awaiting_review');
});

test('a deploy that starts during the integrity check blocks the restore', async t => {
  const { coordinator } = fixture(t);
  const goal = reviewedIntegration(coordinator, Date.now() + 60000);
  coordinator.reviewedIntegrationIntact = async () => {
    coordinator.deployLog.start({ deployId: 'race', project: 'project', at: 1 });
    return true;
  };
  const before = frozen(goal);
  await assert.rejects(coordinator.review({ id: goal.id, decision: 'continue', message: 'Restore' }), /deploy/);
  assert.equal(frozen(goal), before);
});

test('a deadline that passes during the integrity check blocks the restore', async t => {
  let clock = 1_000_000;
  const { coordinator } = fixture(t, { now: () => clock });
  const deadline = clock + 1000;
  const goal = reviewedIntegration(coordinator, deadline);
  coordinator.reviewedIntegrationIntact = async () => { clock = deadline; return true; };
  const before = frozen(goal);
  await assert.rejects(coordinator.review({ id: goal.id, decision: 'continue', message: 'Restore' }), /extendMinutes/);
  assert.equal(frozen(goal), before);
});

test('an expired reviewed integration restores only with an extension', async t => {
  let clock = 1_000_000;
  const { coordinator } = fixture(t, { now: () => clock });
  coordinator.reviewedIntegrationIntact = async () => true;
  const goal = reviewedIntegration(coordinator, clock - 1);
  await assert.rejects(coordinator.review({ id: goal.id, decision: 'continue', message: 'Restore' }), /extendMinutes/);
  assert.equal(goal.status, 'needs_attention');
  await coordinator.review({ id: goal.id, decision: 'continue', message: 'Restore', extendMinutes: 3 });
  assert.equal(goal.status, 'awaiting_review');
  assert.equal(goal.deadline, clock + 3 * 60000);
});

test('a plan stopped before preparation honors its own time limits', async t => {
  let clock = 1_000_000;
  const { coordinator } = fixture(t, { now: () => clock });
  const short = stopped(coordinator, RESTARTED, undefined);
  short.maxMinutes = 5;
  await assert.rejects(coordinator.review(continueInput(short, { extendMinutes: 5 })), /no deadline to extend/);
  await coordinator.review(continueInput(short));
  assert.equal(short.deadline, clock + 5 * 60000);
  short.status = 'completed';
  const pinned = stopped(coordinator, RESTARTED, undefined);
  pinned.explicitDeadline = clock - 1;
  await assert.rejects(coordinator.review(continueInput(pinned)), /deadline has passed/);
  assert.equal(pinned.deadline, undefined);
  assert.equal(pinned.status, 'needs_attention');
});

test('a normal continue on a running plan ignores other activity and keeps its deadline', async t => {
  const { coordinator } = fixture(t);
  const goal = stopped(coordinator, RESTARTED, Date.now() + 60000);
  Object.assign(goal, { status: 'running' });
  delete goal.reason;
  const deadline = goal.deadline;
  // The running plan itself holds the project, so admission must not apply here.
  coordinator.externalProjectLock = () => true;
  await coordinator.review(continueInput(goal));
  assert.equal(goal.status, 'running');
  assert.equal(goal.tasks[0].status, 'queued');
  assert.equal(goal.deadline, deadline);
  assert.equal(goal.followups, 1);
});

test('extendMinutes is refused when the decision does not restart a stopped plan', async t => {
  const { coordinator } = fixture(t);
  const goal = stopped(coordinator, RESTARTED, Date.now() + 60000);
  Object.assign(goal, { status: 'running' });
  delete goal.reason;
  const before = frozen(goal);
  await assert.rejects(coordinator.review(continueInput(goal, { extendMinutes: 5 })), /only applies/);
  assert.equal(frozen(goal), before);
});
