import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decideAutoContinue, reviewInstruction, checkOutputTail, humanDecision } from '../src/core/auto-continue.mjs';
import { mergePlanInput, parsePlanQuick, normalizePlanTemplate } from '../src/core/plan-template.mjs';
import { loadConfig } from '../src/config.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { EventQueue, API_VERSION } from '../src/harness/contracts.mjs';
import { git } from '../src/core/workspaces.mjs';
import { removeTempDir } from './tmp.mjs';

const policy = { enabled: true, maxPerTask: 4, maxPerPlan: 12, sameFailureLimit: 2 };

test('auto-continue stops on limits, repeated failures, deadlines, and human-only stalls', () => {
  assert.equal(decideAutoContinue({ policy, kind: 'changes_requested', text: 'Off by one', taskCount: 0, planCount: 0, seen: 0 }).ok, true);
  assert.equal(decideAutoContinue({ policy, kind: 'checks_failed', text: 'fail', taskCount: 4, planCount: 0, seen: 0 }).reason, 'maxPerTask');
  assert.equal(decideAutoContinue({ policy, kind: 'attempt_failed', text: 'socket hang up', taskCount: 0, planCount: 12, seen: 0 }).reason, 'maxPerPlan');
  assert.equal(decideAutoContinue({ policy, kind: 'checks_failed', text: 'same', taskCount: 0, planCount: 0, seen: 2 }).reason, 'sameFailure');
  assert.equal(decideAutoContinue({ policy, kind: 'changes_requested', text: 'late', expired: true }).reason, 'deadline');
  for (const text of ['please force push the branch', 'delete the database', 'switch provider to a paid one', 'needs a human decision', 'billing blocked', 'sk-abcdefghijklmnopqrstuvwxyz']) {
    const decision = decideAutoContinue({ policy, kind: 'attempt_failed', text, taskCount: 0, planCount: 0, seen: 0 });
    assert.equal(decision.ok, false, text);
    assert.equal(decision.reason, 'human', text);
  }
  assert.equal(decideAutoContinue({ policy: { ...policy, enabled: false }, kind: 'checks_failed', text: 'fail' }).stop, false);
  assert.match(reviewInstruction(['[6/10] Off by one'], ['[4/10] Nit']), /Blocking:[\s\S]*Off by one[\s\S]*non-blocking[\s\S]*Nit/);
  const tail = checkOutputTail({ results: [{ ok: false, output: 'HEAD' + 'y'.repeat(5000) + 'TAIL' }, { ok: true, output: 'skip' }] });
  assert.ok(tail.endsWith('TAIL'));
  assert.ok(tail.length <= 4000);
  assert.equal(humanDecision('expected 2 received 1'), false);
  assert.equal(checkOutputTail({ results: [{ ok: false, output: 'password=hunter2' }] }).includes('hunter2'), false);
});

test('plan templates append constraints, let explicit fields win, and reject bad templates', () => {
  const config = { projects: { demo: { planTemplate: {
    worker: 'claude-code', reviewer: 'codex-main', integrator: 'codex-main', constraints: 'never commit .env',
    checkProfile: 'acceptance', branch: 'main', maxMinutes: 240, runtimeAccess: false, deployOnComplete: false,
    maxFollowupExtensions: 1, followupExtension: 4
  }, checkProfiles: { acceptance: [{ command: 'node', args: ['--check', 'a.mjs'] }] } } } };
  const merged = mergePlanInput(config, { project: 'demo', goal: 'Ship the page', requestId: 'r', tasks: [
    { id: 'page', goal: 'Build the page', worker: 'other' }, { id: 'copy', goal: 'Write copy', dependsOn: ['page'] }
  ] });
  assert.equal(merged.tasks[0].worker, 'other');
  assert.equal(merged.tasks[1].worker, 'claude-code');
  assert.match(merged.tasks[0].goal, /^Build the page\n\nConstraints:\nnever commit \.env$/);
  assert.equal(merged.tasks[1].checkProfile, 'acceptance');
  assert.equal(merged.reviewer, 'codex-main');
  assert.equal(merged.maxMinutes, 240);
  assert.equal(merged.deployOnComplete, false);
  const overridden = mergePlanInput(config, { project: 'demo', goal: 'Ship', requestId: 'r2', reviewer: 'local', runtimeAccess: true, maxMinutes: 30, deployOnComplete: true, checkProfile: 'fast' });
  assert.equal(overridden.reviewer, 'local');
  assert.equal(overridden.runtimeAccess, true);
  assert.equal(overridden.maxMinutes, 30);
  assert.equal(overridden.deployOnComplete, true);
  assert.equal(overridden.tasks[0].checkProfile, 'fast');
  const quick = parsePlanQuick(['--project', 'demo', '--goal', 'Ship', '--task', 'page: Build the page', '--task', 'copy: Write copy', '--depends', 'copy:page', '--dry-run']);
  assert.equal(quick.dryRun, true);
  assert.deepEqual(quick.tasks.map(task => [task.id, task.dependsOn]), [['page', []], ['copy', ['page']]]);
  assert.throws(() => parsePlanQuick(['--project', 'demo']), /--goal/);
  assert.throws(() => normalizePlanTemplate({ worker: 'Bad Worker' }, 'demo', {}, null), /worker id/);
  assert.throws(() => normalizePlanTemplate({ deployOnComplete: true }, 'demo', {}, null), /requires projects.demo.deploy/);
  assert.throws(() => normalizePlanTemplate({ worker: 'missing' }, 'demo', {}, { config: { workers: { 'claude-code': {} } } }), /not a registered worker/);
});

function registry() {
  return { config: { budgetPools: {}, roles: { light: { handoff: 'codex-main' } }, workers: { 'claude-code': {}, 'codex-main': {}, other: {} } },
    route: role => role === 'light' ? 'opencode-flash' : 'codex-main',
    worker: id => { if (!['claude-code', 'codex-main', 'other', 'opencode-flash'].includes(id)) throw new Error('Unknown worker: ' + id); return { id }; },
    async resolve(id) { return { worker: { id, model: { billing: 'free' } }, adapter, probe: { version: 'test' } }; } };
}

let adapter;
function homeFor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-policy-ｓｓｓ-'));
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  t.after(() => removeTempDir(home));
  return { home, root };
}

test('submitted plans keep explicit workers and append template constraints once', async t => {
  const { home, root } = homeFor(t);
  const reg = registry();
  adapter = { apiVersion: API_VERSION, id: 'test', adapterVersion: '1', async open() { throw new Error('not used'); } };
  reg.resolve = async id => ({ worker: { id, model: { billing: 'free' } }, adapter, probe: {} });
  const config = { home, maxConcurrent: 2, limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 60, maxFollowupExtensions: 2, followupExtension: 3 },
    policy: { autoContinue: policy }, projects: { project: { root, publish: { enabled: false },
      checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }],
      checkProfiles: { fast: [{ command: '$node', args: ['-e', 'process.exit(0)'] }] },
      planTemplate: { worker: 'claude-code', reviewer: 'codex-main', integrator: 'codex-main', constraints: 'never commit .env',
        checkProfile: 'fast', branch: 'main', maxMinutes: 90, maxFollowupExtensions: 1, followupExtension: 5 } } } };
  const coordinator = new Coordinator(config, reg);
  coordinator.pump = async () => {};
  t.after(() => coordinator.shutdown());
  const input = { project: 'project', requestId: 'once', goal: 'Update a.mjs', worker: 'other' };
  const goal = coordinator.submit(input);
  assert.equal(goal.tasks[0].worker, 'other');
  assert.match(goal.tasks[0].goal, /Update a\.mjs\n\nConstraints:\nnever commit \.env/);
  assert.equal(goal.tasks[0].goal.split('never commit .env').length - 1, 1);
  assert.equal(goal.reviewWorker, 'codex-main');
  assert.equal(goal.integrateWorker, 'codex-main');
  assert.equal(goal.maxMinutes, 90);
  assert.equal(coordinator.submit(input).id, goal.id);
  assert.equal(goal.tasks[0].goal.split('never commit .env').length - 1, 1);
  goal.deadline = coordinator.now() + 60000;
  goal.tasks[0].status = 'awaiting_review';
  goal.tasks[0].attemptId = 'rev';
  goal.tasks[0].phase = 'review';
  goal.tasks[0].reason = 'Changes requested by reviewer';
  goal.tasks[0].commit = 'abc';
  goal.policyContinues = 2;
  goal.tasks[0].policyContinues = 1;
  goal.tasks[0].autoRetries = 3;
  await coordinator.review({ id: goal.id, taskId: 'work', decision: 'continue', expectedRevision: 'rev', message: 'Fix the off-by-one only' });
  assert.equal(goal.tasks[0].status, 'queued');
  assert.equal(goal.tasks[0].phase, 'work');
  assert.equal(goal.tasks[0].nextInstruction, 'Fix the off-by-one only');
  assert.equal(goal.followups, 1);
  assert.equal(goal.policyContinues, 2);
  assert.equal(goal.tasks[0].policyContinues, 1);
  assert.equal(goal.tasks[0].autoRetries, 0);
  assert.equal(goal.tasks[0].commit, 'abc');
  goal.followups = 10;
  goal.tasks[0].status = 'awaiting_review';
  goal.tasks[0].attemptId = 'rev2';
  await coordinator.review({ id: goal.id, taskId: 'work', decision: 'continue', expectedRevision: 'rev2', message: 'too many' });
  assert.equal(goal.status, 'needs_attention');
  assert.match(goal.reason, /Follow-up/);
});

test('policy continue queues routine stalls and stops when the policy says so', async t => {
  const { home, root } = homeFor(t);
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');
  const reg = registry();
  const opens = [];
  adapter = { apiVersion: API_VERSION, id: 'test', adapterVersion: '1', async open(context) {
    opens.push(context);
    const queue = new EventQueue(context);
    const close = async () => queue.end();
    return { handle: { sessionId: context.attemptId }, events: () => queue, close, cancel: close, startTurn(request) {
      queue.turnId = request.turnId; queue.push('turn.started');
      if (context.readOnly) {
        const commit = request.text.match(/Candidate: ([a-f0-9]+)/)[1];
        const reject = opens.filter(item => item.readOnly).length < 2;
        const issues = reject ? [{ score: 6, text: 'Off by one' }, { score: 4, text: 'Nit' }] : [];
        queue.push('message.final', { text: JSON.stringify({ approved: !reject, commit, issues }) });
      } else {
        fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = 2;\n');
        queue.push('message.final', { text: 'done' });
      }
      queue.push('turn.finished', { status: 'completed' });
      return { turnId: request.turnId };
    } };
  } };
  reg.resolve = async id => ({ worker: { id, model: { billing: 'free' } }, adapter, probe: {} });
  const config = { home, maxConcurrent: 2, limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 60 },
    policy: { autoContinue: { ...policy, sameFailureLimit: 5 } },
    projects: { project: { root, publish: { enabled: false }, checks: [{ command: '$node', args: ['--check', 'a.mjs'] }] } } };
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'baseline']);
  const coordinator = new Coordinator(config, reg);
  t.after(() => coordinator.shutdown());
  const goal = coordinator.submit({ project: 'project', requestId: 'review-continue', goal: 'Update a.mjs' });
  const until = async check => {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.fail(JSON.stringify({ status: goal.status, reason: goal.reason, events: goal.events.map(event => event.type) }));
  };
  await until(() => goal.events.some(event => event.type === 'auto_continue' && event.reason === 'changes_requested'));
  const continued = goal.events.find(event => event.type === 'auto_continue');
  assert.equal(continued.counter, 1);
  assert.match(goal.tasks[0].nextInstruction, /\[6\/10\] Off by one/);
  assert.match(goal.tasks[0].nextInstruction, /\[4\/10\] Nit/);
  assert.match(goal.tasks[0].nextInstruction, /non-blocking/);
  assert.equal(goal.followups, 0);
  let deployed = null;
  coordinator.deploy = input => { deployed = input; return { deployId: 'd', status: 'running' }; };
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify({ reason: goal.reason, events: goal.events.map(event => event.type) }));
  assert.ok(goal.reviewToken);
  goal.deployOnComplete = true;
  await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Reviewed' });
  await until(() => ['completed', 'needs_attention'].includes(goal.status));
  assert.equal(goal.status, 'completed', goal.reason);
  await until(() => deployed);
  assert.equal(deployed.id, goal.id);
});

test('check failures, secrets, rate limits, and retryable attempts follow the policy', async t => {
  const { home, root } = homeFor(t);
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'baseline']);
  const reg = registry();
  adapter = { apiVersion: API_VERSION, id: 'test', adapterVersion: '1', async open(context) {
    const queue = new EventQueue(context);
    const close = async () => queue.end();
    return { handle: { sessionId: context.attemptId }, events: () => queue, close, cancel: close, startTurn(request) {
      queue.turnId = request.turnId; queue.push('turn.started');
      if (!context.readOnly) fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = 2;\n');
      if (context.readOnly) {
        const commit = request.text.match(/Candidate: ([a-f0-9]+)/)[1];
        queue.push('message.final', { text: JSON.stringify({ approved: true, commit, issues: [] }) });
      } else queue.push('message.final', { text: 'done' });
      queue.push('turn.finished', { status: 'completed' });
      return { turnId: request.turnId };
    } };
  } };
  reg.resolve = async id => ({ worker: { id, model: { billing: 'free' } }, adapter, probe: {} });
  const config = { home, maxConcurrent: 2, limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 60, maxCheckAutoContinues: 2 },
    policy: { autoContinue: { ...policy, sameFailureLimit: 5 } },
    projects: { project: { root, publish: { enabled: false }, deploy: { marker: true }, checks: [{ command: '$node', args: ['--check', 'a.mjs'] }] } } };
  const coordinator = new Coordinator(config, reg);
  t.after(() => coordinator.shutdown());
  let checks = 0;
  const realCheck = coordinator.check.bind(coordinator);
  coordinator.check = async (project, options) => {
    checks++;
    if (checks === 1) return { ok: false, results: [{ ok: false, code: 1, output: 'HEAD' + 'y'.repeat(4500) + 'TAIL-MARKER' }] };
    return realCheck(project, options);
  };
  const until = async (goal, check) => {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.fail(JSON.stringify({ status: goal.status, reason: goal.reason, events: goal.events?.map(event => event.type) }));
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'checks', goal: 'Update a.mjs' });
  await until(goal, () => goal.events.some(event => event.type === 'auto_continue' && event.reason === 'checks_failed'));
  assert.match(goal.tasks[0].nextInstruction, /TAIL-MARKER/);
  assert.equal(goal.tasks[0].nextInstruction.includes('HEAD'), false);
  await until(goal, () => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', goal.reason);
  await coordinator.stop(goal.id, 'next case', 'cancelled');

  coordinator.check = async () => ({ ok: false, results: [{ ok: false, code: 1, output: 'sk-abcdefghijklmnopqrstuvwxyz leaked' }] });
  const secret = coordinator.submit({ project: 'project', requestId: 'secret-check', goal: 'Update a.mjs again' });
  await until(secret, () => secret.status === 'needs_attention');
  assert.match(secret.reason, /human decision \(checks_failed\)/);
  assert.equal(secret.events.some(event => event.type === 'auto_continue'), false);
  assert.equal(JSON.stringify(secret).includes('sk-abcdefghijklmnopqrstuvwxyz'), false);
  await coordinator.stop(secret.id, 'next case', 'cancelled');

  coordinator.check = async () => ({ ok: false, results: [{ ok: false, code: 1, output: '429 try again in 2 seconds' }] });
  const limited = coordinator.submit({ project: 'project', requestId: 'rate-check', goal: 'Update a.mjs rate' });
  await until(limited, () => limited.tasks[0].status === 'paused_rate_limit' || limited.status === 'needs_attention');
  assert.equal(limited.tasks[0].status, 'paused_rate_limit', JSON.stringify(limited.tasks[0]));
  assert.equal(limited.events.some(event => event.type === 'auto_continue'), false);
  await coordinator.stop(limited.id, 'next case', 'cancelled');

  let approvals = 0;
  adapter.open = async context => {
    approvals++;
    const queue = new EventQueue(context);
    const close = async () => queue.end();
    return { handle: { sessionId: 'a' }, events: () => queue, close, cancel: close, startTurn(request) {
      queue.turnId = request.turnId; queue.push('turn.started');
      queue.push('approval.required', { reason: approvals === 1 ? 'permission' : 'needs a human decision' });
      return { turnId: request.turnId };
    } };
  };
  config.policy.autoContinue = { ...policy, maxPerTask: 4, sameFailureLimit: 5 };
  const retry = coordinator.submit({ project: 'project', requestId: 'retry', goal: 'Update a.mjs retry' });
  await until(retry, () => retry.events.some(event => event.type === 'auto_continue' && event.reason === 'attempt_failed'));
  await until(retry, () => retry.status === 'needs_attention');
  assert.match(retry.reason, /human decision \(attempt_failed\)/);
  assert.ok(retry.events.filter(event => event.reason === 'attempt_failed').length >= 1);

  coordinator.pump = async () => {};
  const parked = { id: 'parked', project: 'project', status: 'running', deadline: 1, policyContinues: 11, followups: 0, tasks: [
    { id: 'work', status: 'awaiting_review', phase: 'review', policyContinues: 0, failureCounts: {} }
  ], events: [] };
  coordinator.store.value.goals.push(parked);
  coordinator.now = () => 5;
  coordinator.applyPolicyContinue(parked, parked.tasks[0], { kind: 'changes_requested', text: 'Off by one', instruction: 'fix' });
  assert.equal(parked.status, 'needs_attention');
  assert.match(parked.reason, /Time limit/);
  parked.status = 'running'; parked.reason = ''; parked.deadline = coordinator.now() + 1000; parked.policyContinues = 12;
  coordinator.applyPolicyContinue(parked, parked.tasks[0], { kind: 'changes_requested', text: 'different', instruction: 'fix' });
  assert.match(parked.reason, /this plan/);
  parked.status = 'running'; parked.policyContinues = 0; parked.tasks[0].policyContinues = 4;
  coordinator.applyPolicyContinue(parked, parked.tasks[0], { kind: 'checks_failed', text: 'output', instruction: 'fix' });
  assert.match(parked.reason, /this task/);
  parked.status = 'running'; parked.tasks[0].policyContinues = 0;
  config.policy.autoContinue.sameFailureLimit = 2;
  parked.tasks[0].failureCounts = { [decideAutoContinue({ policy, kind: 'checks_failed', text: 'same output' }).fingerprint]: 2 };
  coordinator.applyPolicyContinue(parked, parked.tasks[0], { kind: 'checks_failed', text: 'same output', instruction: 'fix' });
  assert.match(parked.reason, /same failure/);
});

test('plan quick prints the merged plan and loadConfig fills policy defaults', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-quick-ｓｓｓ-'));
  t.after(() => removeTempDir(home));
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 2, limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 },
    projects: { demo: { root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false },
      planTemplate: { worker: 'claude-code', constraints: 'never commit .env', maxMinutes: 45 } } } }));
  const loaded = loadConfig(home);
  assert.equal(loaded.policy.autoContinue.enabled, true);
  assert.equal(loaded.policy.autoContinue.maxPerTask, 4);
  assert.equal(loaded.projects.demo.planTemplate.maxMinutes, 45);
  const cli = (...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('bin/bridge.mjs'), '--home', home, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
  const preview = await cli('plan', 'quick', '--project', 'demo', '--goal', 'Ship the page', '--dry-run');
  assert.equal(preview.code, 0, preview.stderr);
  const body = JSON.parse(preview.stdout);
  assert.equal(body.project, 'demo');
  assert.match(body.tasks[0].goal, /Ship the page\n\nConstraints:\nnever commit \.env/);
  assert.equal(body.tasks[0].worker, 'claude-code');
  assert.equal(body.maxMinutes, 45);
});
