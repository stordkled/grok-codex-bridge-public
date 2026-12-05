import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decideAutoContinue } from '../src/core/auto-continue.mjs';
import { classifyCheckFailure } from '../src/core/classify-check.mjs';
import { loadConfig } from '../src/config.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { failureEvidence, failureMatches, judgeFailures, parseFailingTests } from '../src/core/known-failures.mjs';
import { git, Workspaces } from '../src/core/workspaces.mjs';
import { EventQueue, API_VERSION } from '../src/harness/contracts.mjs';
import { loadRegistry } from '../src/harness/registry.mjs';
import { parseJsonText, readJsonFile } from '../src/json-file.mjs';
import { removeTempDir } from './tmp.mjs';

const policy = { enabled: true, maxPerTask: 4, maxPerPlan: 12, sameFailureLimit: 2 };
const tempHome = (t, prefix = 'bridge-batch-d-') => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => removeTempDir(home));
  return home;
};
const tapFailure = (name, location) => 'TAP version 13\nnot ok 1 - ' + name + '\n  ---\n  location: \'' + location + '\'\n  ...\n1..1\n';

async function until(check, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 15)); }
  assert.fail('Timed out');
}

async function planFixture(t, verdict, { check } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-batch-d-')), root = path.join(home, 'repo');
  let coordinator;
  // Shutdown saves plan state under home, so it must finish before home is removed.
  t.after(async () => {
    try { await coordinator?.shutdown(); } finally { removeTempDir(home); }
  });
  fs.mkdirSync(root);
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'base']);
  const prompts = { work: [], review: [] };
  const adapter = { apiVersion: API_VERSION, id: 'test', adapterVersion: '1', async open(context) {
    const queue = new EventQueue(context), close = async () => queue.end();
    return { handle: { sessionId: context.attemptId }, events: () => queue, close, cancel: close, startTurn(request) {
      queue.turnId = request.turnId; queue.push('turn.started');
      if (context.readOnly) {
        prompts.review.push(request.text);
        const commit = request.text.match(/Candidate: ([a-f0-9]+)/)[1];
        queue.push('message.final', { text: JSON.stringify({ commit, ...verdict(prompts.review.length) }) });
      } else {
        prompts.work.push(request.text);
        fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = ' + (prompts.work.length + 1) + ';\n');
        queue.push('message.final', { text: 'done' });
      }
      queue.push('turn.finished', { status: 'completed' });
      return { turnId: request.turnId };
    } };
  } };
  const registry = { config: { budgetPools: {}, roles: {} }, route: () => 'worker', worker: id => ({ id }),
    async resolve(id) { return { worker: { id, model: { billing: 'free' } }, adapter, probe: {} }; } };
  const config = { home, maxConcurrent: 2, limits: { maxFollowups: 10, maxNoProgress: 5, maxMinutes: 60, maxCheckAutoContinues: 1 },
    policy: { autoContinue: { ...policy, sameFailureLimit: 5 } },
    projects: { project: { root, publish: { enabled: false }, checks: [{ command: '$node', args: ['--check', 'a.mjs'] }] } } };
  coordinator = new Coordinator(config, registry, check ? { check } : {});
  return { coordinator, prompts };
}

test('#9 escaped Windows TAP paths match the root and known-failure entries', () => {
  const root = 'C:\\work\\repo';
  const parsed = parseFailingTests(tapFailure('saves a row', 'C:\\\\work\\\\repo\\\\test\\\\a.test.mjs:10:3'), root);
  assert.equal(parsed.failures[0].file, 'test/a.test.mjs');
  assert.equal(parsed.failures[0].id, 'test/a.test.mjs :: saves a row');
  assert.ok(failureMatches(parsed.failures[0], 'test\\a.test.mjs'));
});

test('#9 file-level failures compare equal across worktrees and keep literal # names', () => {
  const attempt = parseFailingTests('not ok 1 - C:\\\\wt\\\\one\\\\test\\\\a.test.mjs\n1..1\n', 'C:\\wt\\one');
  const base = parseFailingTests('not ok 1 - C:\\\\wt\\\\two\\\\test\\\\a.test.mjs\n1..1\n', 'C:\\wt\\two');
  assert.equal(attempt.failures[0].id, 'test/a.test.mjs');
  assert.equal(judgeFailures(attempt, { baselineFailures: base.failures }).pass, true);
  assert.equal(parseFailingTests('not ok 1 - handles \\# in a name\n1..1\n').failures[0].name, 'handles # in a name');
});

test('#12 worktreeRoot is optional, validated, and keeps existing workspaces valid', async t => {
  const home = tempHome(t), root = path.join(home, 'repo'), custom = path.join(home, 'ascii-root');
  fs.mkdirSync(root);
  const write = extra => fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 1,
    limits: { maxFollowups: 1, maxNoProgress: 1 }, projects: { p: { root, checks: [{ command: 'node', args: [] }] } }, ...extra }));
  write({});
  assert.equal(loadConfig(home).worktreeRoot, undefined);
  assert.equal(new Workspaces(home).base, path.join(home, '.bridge', 'worktrees'));
  write({ worktreeRoot: path.join(home, 'ｗｔ') });
  assert.throws(() => loadConfig(home), /ASCII/);
  write({ worktreeRoot: 'relative/path' });
  assert.throws(() => loadConfig(home), /ASCII/);
  write({ worktreeRoot: path.join(root, 'wt') });
  assert.throws(() => loadConfig(home), /overlap/);

  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'base']);
  const baseHead = (await git(root, ['rev-parse', 'HEAD'])).output;
  const before = await new Workspaces(home).create({ root }, { id: 'old', baseHead }, 'task');
  const manager = new Workspaces(home, { worktreeRoot: custom });
  const created = await manager.create({ root }, { id: 'new', baseHead }, 'task');
  assert.ok(created.path.startsWith(fs.realpathSync(custom)));
  await manager.assert(created);
  await manager.assert(before);
});

test('#12 access violations are environment failures and never known-failure evidence', () => {
  for (const result of [{ ok: false, code: 3221225477, output: '' }, { ok: false, code: -1073741819, output: '' },
    { ok: false, code: 1, output: 'not ok 1 - a.test.mjs\n  ---\n  exitCode: 3221225477\n  ...\n1..1\n' }]) {
    const classified = classifyCheckFailure({ results: [result] }, { modified: ['a.mjs'] });
    assert.equal(classified.class, 'infra');
    assert.equal(classified.environment, true);
    assert.equal(failureEvidence(result, 'C:\\repo'), null);
  }
  const named = { ok: false, code: 1, output: 'not ok 1 - maps 3221225477 to a label\n1..1\n' };
  assert.notEqual(classifyCheckFailure({ results: [named] }, {}).environment, true);
  assert.ok(failureEvidence(named, 'C:\\repo'));
});

test('#12 a crashed check stops without telling the worker to fix code', async t => {
  let checks = 0;
  const { coordinator, prompts } = await planFixture(t, () => ({ approved: true, issues: [] }), {
    check: async () => { checks++; return { ok: false, results: [{ ok: false, code: 3221225477, output: 'crash' }] }; } });
  const goal = coordinator.submit({ project: 'project', requestId: 'crash', goal: 'Update a.mjs' });
  await until(() => goal.tasks[0].status === 'awaiting_review');
  assert.match(goal.tasks[0].reason, /environment failure/i);
  assert.equal(prompts.work.length, 1);
  assert.equal(checks, 2);
  assert.equal(goal.tasks[0].workFailures ?? 0, 0);
  assert.equal(goal.events.some(event => event.type === 'auto_continue'), false);
});

test('#17 test and review wording does not stop the plan, but structured reasons do', () => {
  for (const kind of ['checks_failed', 'changes_requested']) {
    for (const text of ['not ok 1 - billing page rounds totals', 'secret rotation test failed', 'password field is empty', 'risk-assessment-module-failed']) {
      assert.equal(decideAutoContinue({ policy, kind, text }).ok, true, text);
    }
    assert.equal(decideAutoContinue({ policy, kind, text: 'sk-abcdefghijklmnopqrstuvwxyz' }).reason, 'human');
    assert.equal(decideAutoContinue({ policy, kind, text: 'leaked [REDACTED] in output' }).reason, 'human');
    assert.equal(decideAutoContinue({ policy, kind, text: 'plain', stopReason: 'billing' }).reason, 'human');
  }
  assert.equal(decideAutoContinue({ policy, kind: 'attempt_failed', text: 'billing blocked' }).reason, 'human');
});

test('#17 a reviewer stopReason stops the plan even with approved:true', async t => {
  const { coordinator } = await planFixture(t, () => ({ approved: true, issues: [], stopReason: 'paid_provider' }));
  const goal = coordinator.submit({ project: 'project', requestId: 'stop-reason', goal: 'Update a.mjs' });
  await until(() => goal.status === 'needs_attention');
  assert.match(goal.reason, /human decision \(changes_requested\)/);
  assert.equal(goal.events.find(event => event.type === 'human_decision_required').stopReason, 'paid_provider');
});

test('#18 approved:true cannot pass a blocking finding', async t => {
  const { coordinator, prompts } = await planFixture(t, count => count === 1
    ? { approved: true, issues: [{ score: 7, text: 'Wrong total' }] } : { approved: true, issues: [] });
  const goal = coordinator.submit({ project: 'project', requestId: 'blocking', goal: 'Update a.mjs' });
  await until(() => goal.events.some(event => event.type === 'changes_requested'));
  assert.deepEqual(goal.tasks[0].reviewIssues, ['[7/10] Wrong total']);
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', goal.reason);
  assert.equal(prompts.work.length >= 2, true);
});

test('#18 approved:false with no findings is still a rejection', async t => {
  const { coordinator } = await planFixture(t, () => ({ approved: false, issues: [] }));
  const goal = coordinator.submit({ project: 'project', requestId: 'bare-reject', goal: 'Update a.mjs' });
  await until(() => goal.events.some(event => event.type === 'changes_requested'));
  assert.equal(goal.tasks[0].reviewedCommit, undefined);
});

test('#19 worker guidance is cleared and review history is passed separately', async t => {
  const { coordinator, prompts } = await planFixture(t, count => count === 1
    ? { approved: false, issues: [{ score: 6, text: 'Off by one' }] } : { approved: true, issues: [] });
  const goal = coordinator.submit({ project: 'project', requestId: 'stale', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', goal.reason);
  assert.match(prompts.work[1], /Supervisor guidance:[\s\S]*Off by one/);
  assert.equal(prompts.review.length >= 2, true);
  for (const text of prompts.review) assert.doesNotMatch(text, /Supervisor review guidance/);
  assert.match(prompts.review[1], /Previous review findings[^\n]*Off by one/);
  assert.equal(goal.tasks[0].nextInstruction, undefined);
});

test('#20 config, registry, and JSON text load with a UTF-8 BOM', t => {
  const home = tempHome(t), root = path.join(home, 'repo');
  fs.mkdirSync(root);
  assert.deepEqual(parseJsonText('\uFEFF{"a":1}'), { a: 1 });
  fs.writeFileSync(path.join(home, 'plain.json'), '\uFEFF{"b":2}');
  assert.deepEqual(readJsonFile(path.join(home, 'plain.json')), { b: 2 });
  fs.writeFileSync(path.join(home, 'bridge.config.json'), '\uFEFF' + JSON.stringify({ maxConcurrent: 1,
    limits: { maxFollowups: 1, maxNoProgress: 1 }, projects: { p: { root, checks: [{ command: 'node', args: [] }] } } }));
  assert.equal(loadConfig(home).maxConcurrent, 1);
  fs.writeFileSync(path.join(home, 'harnesses.json'), '\uFEFF' + JSON.stringify({ schemaVersion: 'bridge.registry/v1',
    harnesses: { h: { enabled: true, module: 'adapters/h/index.mjs' } }, models: { m: { billing: 'free' } },
    workers: { w: { harness: 'h', modelProfile: 'm' } },
    roles: { complex: { default: 'w' }, review: { default: 'w' }, integrate: { default: 'w' } }, budgetPools: {} }));
  assert.equal(loadRegistry(home).route('review'), 'w');
});
