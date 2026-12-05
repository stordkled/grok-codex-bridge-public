import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Coordinator } from '../src/core/coordinator.mjs';
import { git, gitText } from '../src/core/workspaces.mjs';
import { EventQueue, API_VERSION } from '../src/harness/contracts.mjs';
import { MeteredGateway } from '../src/core/gateway.mjs';
import { removeTempDir } from './tmp.mjs';

async function until(check, ms = 60000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.fail('Timed out waiting for coordinator: ' + String(check()));
}
async function fixture(t, { reviewerRejects = false, rejectIssues = ['Fix required'], conflict = false, synchronizeWorkers = false, coordinatorOptions = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-plan-')), root = path.join(home, 'repo'); fs.mkdirSync(root);
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir())); assert.ok(path.basename(home).startsWith('bridge-plan-'));
    removeTempDir(home);
  });
  await git(root, ['init', '-b', 'main']); await git(root, ['config', 'user.name', 'Test']); await git(root, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n'); fs.writeFileSync(path.join(root, 'b.mjs'), 'export const b = 1;\n');
  await git(root, ['add', '.']); await git(root, ['commit', '-m', 'baseline']);
  const config = { home, maxConcurrent: 5, limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 60 }, projects: {
    project: { root, publish: { enabled: false }, checks: [{ command: '$node', args: ['--check', 'a.mjs'] }, { command: '$node', args: ['--check', 'b.mjs'] }] }
  } };
  let active = 0, maximum = 0, workspaces = new Set(), reviews = 0;
  let openedWork = 0, releaseWork;
  const workBarrier = new Promise(resolve => { releaseWork = resolve; });
  const adapter = { apiVersion: API_VERSION, id: 'test', adapterVersion: '1',
    async open(context) {
      const queue = new EventQueue(context); active++; maximum = Math.max(maximum, active); workspaces.add(context.cwd); let closed = false;
      if (synchronizeWorkers && !context.readOnly) {
        if (++openedWork === 2) releaseWork();
        await workBarrier; // Measure real overlap without relying on Git finishing within a 30 ms timer.
      }
      const close = async () => { if (!closed) { closed = true; active--; } queue.end(); };
      return { handle: { sessionId: 'test-' + context.attemptId }, events: () => queue,
        async startTurn(request) {
          queue.turnId = request.turnId; queue.push('turn.started');
          setTimeout(() => {
            if (closed) return;
            if (context.readOnly) {
              reviews++;
              const commit = request.text.match(/Candidate: ([a-f0-9]+)/)[1];
              queue.push('message.final', { text: JSON.stringify({ approved: !reviewerRejects, commit, issues: reviewerRejects ? rejectIssues : [] }) });
            } else {
              const name = context.jobId === 'task-b' && !conflict ? 'b' : 'a';
              const value = context.jobId === 'task-b' && conflict ? 3 : 2;
              fs.writeFileSync(path.join(context.cwd, name + '.mjs'), 'export const ' + name + ' = ' + value + ';\n');
              queue.push('message.final', { text: 'Implemented and ready for independent checks.' });
            }
            queue.push('turn.finished', { status: 'completed' });
          }, 30);
          return { turnId: request.turnId };
        }, cancel: async () => { await close(); return { stopped: true }; }, close };
    } };
  const registry = { config: { budgetPools: {}, roles: { light: { handoff: 'codex-main' } } },
    route: role => role === 'light' ? 'opencode-flash' : 'codex-main',
    worker: id => ({ id }),
    async resolve(id) { return { worker: { id, harnessId: id, modelProfile: 'free-test', model: { billing: 'free' } }, adapter, probe: { version: 'test' } }; } };
  const coordinator = new Coordinator(config, registry, coordinatorOptions); cleanups.push(() => { releaseWork(); return coordinator.shutdown(); });
  return { home, root, config, registry, adapter, coordinator, state: () => ({ active, maximum, workspaces, reviews }) };
}

for (const fails of [false, true]) test('primary delegates once and receives ' + (fails ? 'a failure without child retry' : 'reviewed child changes') + ' with one shared slot', async t => {
  const { root, coordinator, registry, adapter } = await fixture(t);
  coordinator.capacity.max = 1;
  const normalOpen = adapter.open; let primaryTurns = 0, childTurns = 0;
  registry.worker = id => ({ id, model: { billing: 'free' } });
  registry.route = role => ['review', 'integrate'].includes(role) ? 'codex-main' : 'dsh-primary';
  const normalResolve = registry.resolve;
  registry.resolve = async id => {
    const result = await normalResolve(id);
    if (id === 'dsh-primary') result.worker.delegation = { worker: 'opencode-free', maxChildren: 5 };
    return result;
  };
  adapter.open = async context => {
    if (context.readOnly) return normalOpen(context);
    const queue = new EventQueue(context);
    const close = async () => queue.end();
    return { handle: { sessionId: context.attemptId }, events: () => queue, close,
      cancel: async () => { await close(); return { stopped: true }; },
      async startTurn(request) {
        assert.equal(coordinator.capacity.held.size, 1);
        queue.turnId = request.turnId; queue.push('turn.started');
        let text = 'Completed.';
        if (context.workerProfile === 'dsh-primary') {
          primaryTurns++;
          if (primaryTurns === 1) {
            fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = 2;\n');
            text = '```bridge-delegate\n{"tasks":[{"id":"update-b","goal":"Update b.mjs to b = 2"}]}\n```';
          } else {
            assert.equal(primaryTurns, 2); assert.match(request.text, /one-shot child results/i);
            assert.match(fs.readFileSync(path.join(context.cwd, 'a.mjs'), 'utf8'), /a = 2/);
            if (fails) { assert.match(request.text, /Free model unavailable/); fs.writeFileSync(path.join(context.cwd, 'b.mjs'), 'export const b = 2;\n'); }
            else assert.match(fs.readFileSync(path.join(context.cwd, 'b.mjs'), 'utf8'), /b = 2/);
            fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = 3;\n');
          }
        } else {
          childTurns++;
          assert.match(fs.readFileSync(path.join(context.cwd, 'a.mjs'), 'utf8'), /a = 2/);
          if (fails) { queue.push('turn.finished', { status: 'failed', reason: 'Free model unavailable' }); return { turnId: request.turnId }; }
          fs.writeFileSync(path.join(context.cwd, 'b.mjs'), 'export const b = 2;\n');
        }
        queue.push('message.final', { text }); queue.push('turn.finished', { status: 'completed' });
        return { turnId: request.turnId };
      } };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'delegation-' + fails, goal: 'Update a and b' });
  await until(() => ['awaiting_review', 'needs_attention'].includes(goal.status));
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.equal(primaryTurns, 2); assert.equal(childTurns, 1); assert.equal(goal.followups, 1);
  const child = goal.tasks.find(task => task.parentTaskId);
  assert.ok(child.returnedAt); assert.equal(child.status, fails ? 'child_failed' : 'reviewed');
  await assert.rejects(coordinator.review({ id: goal.id, taskId: child.id, decision: 'continue', expectedRevision: child.attemptId, message: 'Retry' }), /One-shot/);
  await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Independent checks and reviews passed' });
  await until(() => ['completed', 'needs_attention'].includes(goal.status));
  assert.equal(goal.status, 'completed', JSON.stringify(goal));
  assert.match(fs.readFileSync(path.join(root, 'a.mjs'), 'utf8'), /a = 3/);
  assert.match(fs.readFileSync(path.join(root, 'b.mjs'), 'utf8'), /b = 2/);
});

test('five one-shot children share all five slots, return one checkpoint and integrate exactly once', async t => {
  const { root, coordinator, registry, adapter } = await fixture(t);
  fs.writeFileSync(path.join(root, '.gitattributes'), '* text eol=lf\n');
  await git(root, ['add', '.gitattributes']); await git(root, ['commit', '-m', 'Explicit line endings for child fixtures']);
  const normalOpen = adapter.open, normalResolve = registry.resolve;
  let primaryTurns = 0, childTurns = 0, openedChildren = 0, maximum = 0, release;
  const barrier = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  registry.worker = id => ({ id, model: { billing: 'free' } });
  registry.route = role => ['review', 'integrate'].includes(role) ? 'codex-main' : 'dsh-primary';
  registry.resolve = async id => {
    const result = await normalResolve(id);
    if (id === 'dsh-primary') result.worker.delegation = { worker: 'opencode-free', maxChildren: 5 };
    return result;
  };
  adapter.open = async context => {
    maximum = Math.max(maximum, coordinator.capacity.held.size);
    if (context.readOnly) return normalOpen(context);
    if (context.workerProfile === 'opencode-free') {
      assert.match(fs.readFileSync(path.join(context.cwd, 'a.mjs'), 'utf8'), /a = 2/);
      if (++openedChildren === 5) release();
      await barrier;
    }
    const queue = new EventQueue(context), close = async () => queue.end();
    return { handle: { sessionId: context.attemptId }, events: () => queue, close,
      cancel: async () => { await close(); return { stopped: true }; },
      async startTurn(request) {
        queue.turnId = request.turnId; queue.push('turn.started');
        let text = 'Completed.';
        if (context.workerProfile === 'dsh-primary') {
          if (++primaryTurns === 1) {
            fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = 2;\n');
            text = '```bridge-delegate\n' + JSON.stringify({ tasks: Array.from({ length: 5 }, (_, i) =>
              ({ id: 'part-' + i, goal: 'Create part' + i + '.mjs with export const value = ' + i + ';' })) }) + '\n```';
          } else {
            assert.equal(primaryTurns, 2);
            for (let i = 0; i < 5; i++) assert.equal(fs.readFileSync(path.join(context.cwd, 'part' + i + '.mjs'), 'utf8'), 'export const value = ' + i + ';\n');
            fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = 3;\n');
          }
        } else {
          childTurns++;
          const index = Number(request.text.match(/Create part([0-4])\.mjs/)[1]);
          fs.writeFileSync(path.join(context.cwd, 'part' + index + '.mjs'), 'export const value = ' + index + ';\n');
        }
        queue.push('message.final', { text }); queue.push('turn.finished', { status: 'completed' });
        return { turnId: request.turnId };
      } };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'five-children', goal: 'Update a and create five independent parts' });
  await until(() => openedChildren === 5 || ['needs_attention'].includes(goal.status), 180000);
  await until(() => ['awaiting_review', 'needs_attention'].includes(goal.status) || goal.tasks.some(task => task.status === 'awaiting_review'), 180000);
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.equal(maximum, 5); assert.equal(childTurns, 5); assert.equal(primaryTurns, 2); assert.equal(goal.followups, 1);
  assert.equal(goal.tasks.filter(task => task.parentTaskId && task.returnedAt && task.status === 'reviewed').length, 5);
  await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Five child results, checks and integration review passed' });
  await until(() => ['completed', 'needs_attention'].includes(goal.status));
  assert.equal(goal.status, 'completed', JSON.stringify(goal));
  for (let i = 0; i < 5; i++) assert.equal(fs.readFileSync(path.join(root, 'part' + i + '.mjs'), 'utf8'), 'export const value = ' + i + ';\n');
  assert.match(fs.readFileSync(path.join(root, 'a.mjs'), 'utf8'), /a = 3/);
});

test('cancelling a needs_attention plan moves it to cancelled', async t => {
  const { coordinator } = await fixture(t);
  const goal = coordinator.submit({ project: 'project', requestId: 'cancel-from-na', goal: 'Update a.mjs' });
  await coordinator.stop(goal.id, 'Bridge restarted. Inspect retained worktrees, usage and publication stage before continuing.');
  assert.equal(goal.status, 'needs_attention');
  await coordinator.stop(goal.id, 'Cancelled by user', 'cancelled');
  assert.equal(goal.status, 'cancelled');
  assert.match(goal.reason, /Cancelled by user/);
  await until(() => coordinator.capacity.held.size === 0 && coordinator.running.size === 0);
  goal.status = 'completed'; goal.reason = 'done';
  await coordinator.stop(goal.id, 'Cancelled by user', 'cancelled');
  assert.equal(goal.status, 'completed');
  // Let Windows drop git handles before the fixture removes the temp directory.
  await new Promise(resolve => setTimeout(resolve, 200));
});

test('cancelling a delegated child stops the same parent plan without resuming DSH or applying files', async t => {
  const { root, coordinator, registry, adapter } = await fixture(t);
  coordinator.capacity.max = 1;
  registry.worker = id => ({ id, model: { billing: 'free' } });
  const resolve = registry.resolve; let primaryTurns = 0, childStarted = false, childClosed = false;
  registry.resolve = async id => { const result = await resolve(id); if (id === 'dsh-primary') result.worker.delegation = { worker: 'opencode-free', maxChildren: 5 }; return result; };
  adapter.open = async context => {
    const queue = new EventQueue(context);
    const close = async () => { if (context.workerProfile === 'opencode-free') childClosed = true; queue.end(); };
    return { handle: { sessionId: context.attemptId }, events: () => queue, close, cancel: async () => { await close(); return { stopped: true }; },
      async startTurn(request) {
        queue.turnId = request.turnId; queue.push('turn.started');
        if (context.workerProfile === 'dsh-primary') {
          primaryTurns++;
          queue.push('message.final', { text: '```bridge-delegate\n{"tasks":[{"id":"one","goal":"Update b.mjs"}]}\n```' });
          queue.push('turn.finished', { status: 'completed' });
        } else childStarted = true;
        return { turnId: request.turnId };
      } };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'cancel-child', goal: 'Update a and b', worker: 'dsh-primary' });
  await until(() => childStarted);
  assert.equal(coordinator.running.size, 1);
  assert.equal(goal.tasks[0].status, 'waiting_children');
  await coordinator.stop(goal.id, 'User cancelled', 'cancelled');
  assert.equal(goal.status, 'cancelled'); assert.equal(childClosed, true); assert.equal(primaryTurns, 1);
  assert.equal(coordinator.capacity.held.size, 0);
  assert.equal(fs.readFileSync(path.join(root, 'b.mjs'), 'utf8'), 'export const b = 1;\n');
});
test('parallel workers, independent checks, commit-bound review, integration review and explicit final approval', async t => {
  const { root, coordinator, state } = await fixture(t, { synchronizeWorkers: true });
  const goal = coordinator.submit({ project: 'project', requestId: 'parallel', goal: 'Update a and b', tasks: [
    { id: 'task-a', role: 'complex', goal: 'Update a.mjs' },
    { id: 'task-b', role: 'light', goal: 'Update b.mjs' }
  ] });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.ok(state().maximum >= 2); assert.ok(state().maximum <= 5); assert.equal(state().reviews, 3);
  assert.equal(fs.readFileSync(path.join(root, 'a.mjs'), 'utf8'), 'export const a = 1;\n');
  await assert.rejects(coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: 'old', message: 'done' }), /Stale/);
  await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Both requested changes and independent checks passed' });
  await until(() => ['completed', 'needs_attention'].includes(goal.status));
  assert.equal(goal.status, 'completed', goal.reason);
  assert.equal(fs.readFileSync(path.join(root, 'a.mjs'), 'utf8').replace(/\r\n/g, '\n'), 'export const a = 2;\n');
  assert.equal(fs.readFileSync(path.join(root, 'b.mjs'), 'utf8').replace(/\r\n/g, '\n'), 'export const b = 2;\n');
  assert.equal(await gitText(root, ['status', '--porcelain']), '');
  assert.ok(goal.publication.some(item => item.step === 'applied'));
  assert.equal(goal.tasks[0].commit, goal.tasks[0].reviewedCommit);
});
test('review rejection keeps original files intact and duplicate submissions cannot create new plans', async t => {
  const { root, coordinator } = await fixture(t, { reviewerRejects: true });
  const input = { project: 'project', requestId: 'reject', goal: 'Update a.mjs' };
  const goal = coordinator.submit(input);
  assert.equal(coordinator.submit(input).id, goal.id);
  assert.throws(() => coordinator.submit({ ...input, goal: 'Another task' }), /different plan/);
  await until(() => goal.tasks[0].status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.tasks[0].reason, 'Changes requested by reviewer');
  assert.equal(fs.readFileSync(path.join(root, 'a.mjs'), 'utf8'), 'export const a = 1;\n');
  await assert.rejects(coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'skip review' }), /premature/);
});
test('reviewer findings scored 5 or less are notes only and do not reject', async t => {
  const { coordinator } = await fixture(t, { reviewerRejects: true, rejectIssues: [{ score: 2, text: 'Rename variable' }, { score: 5, text: 'Rare display race' }] });
  const goal = coordinator.submit({ project: 'project', requestId: 'low-score', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.ok(goal.reviewToken);
  assert.ok(goal.tasks.some(task => task.reviewNotes?.includes('[2/10] Rename variable') && task.reviewNotes?.includes('[5/10] Rare display race')), JSON.stringify(goal.tasks));
});
test('reviewer findings scored 6 or more still request changes', async t => {
  const { coordinator } = await fixture(t, { reviewerRejects: true, rejectIssues: [{ score: 2, text: 'Nit' }, { score: 5, text: 'Minor race' }, { score: 6, text: 'Off by one' }] });
  const goal = coordinator.submit({ project: 'project', requestId: 'high-score', goal: 'Update a.mjs' });
  await until(() => goal.tasks[0].status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.tasks[0].reason, 'Changes requested by reviewer');
  assert.deepEqual(goal.tasks[0].reviewIssues, ['[6/10] Off by one']);
  assert.deepEqual(goal.tasks[0].reviewNotes, ['[2/10] Nit', '[5/10] Minor race']);
});
test('cycles and invalid dependencies fail before any workspace or worker is created', async t => {
  const { coordinator, state } = await fixture(t);
  assert.throws(() => coordinator.submit({ project: 'project', requestId: 'cycle', goal: 'cycle', tasks: [
    { id: 'a', goal: 'a', dependsOn: ['b'] }, { id: 'b', goal: 'b', dependsOn: ['a'] }
  ] }), /Cyclic/);
  assert.equal(state().workspaces.size, 0);
});
test('integration conflicts are retained and repaired by the integrate worker before re-review', async t => {
  const { root, coordinator } = await fixture(t, { conflict: true });
  const goal = coordinator.submit({ project: 'project', requestId: 'conflict', goal: 'Resolve the requested a.mjs change', tasks: [
    { id: 'task-a', goal: 'first change' }, { id: 'task-b', goal: 'second change' }
  ] });
  await until(() => goal.integration?.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.integration?.phase, 'integration_repair', JSON.stringify(goal));
  assert.match(goal.integration.reason, /conflict/);
  assert.equal(fs.readFileSync(path.join(root, 'a.mjs'), 'utf8'), 'export const a = 1;\n');
  await coordinator.review({ id: goal.id, taskId: goal.integration.id, decision: 'continue',
    expectedRevision: goal.integration.attemptId, message: 'Resolve the conflict with a = 2, preserving the original goal' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.equal(goal.integration.commit, goal.integration.reviewedCommit);
});
test('unchanged revision attempts stop after exactly three no-progress turns without resetting the goal', async t => {
  const { coordinator } = await fixture(t, { reviewerRejects: true });
  const goal = coordinator.submit({ project: 'project', requestId: 'no-progress', goal: 'Update a.mjs' });
  for (let i = 0; i < 3; i++) {
    await until(() => goal.tasks[0].status === 'awaiting_review' || goal.status === 'needs_attention');
    assert.notEqual(goal.status, 'needs_attention', JSON.stringify(goal));
    await coordinator.review({ id: goal.id, taskId: goal.tasks[0].id, decision: 'continue',
      expectedRevision: goal.tasks[0].attemptId, message: 'Address the reviewer feedback within this same goal' });
  }
  await until(() => goal.status === 'needs_attention');
  assert.equal(goal.tasks[0].noProgress, 3);
  assert.equal(goal.followups, 3);
  assert.match(goal.reason, /progress/);
});
test('registered publication pushes the reviewed integration commit to a private local bare remote', async t => {
  const { home, root, config, coordinator } = await fixture(t);
  const remote = path.join(home, 'remote.git'); await git(home, ['init', '--bare', remote]);
  await git(root, ['remote', 'add', 'origin', remote]); await git(root, ['push', '-u', 'origin', 'main']);
  config.projects.project.publish = { enabled: true, branch: 'main', remote, paths: ['a.mjs', 'b.mjs'] };
  const goal = coordinator.submit({ project: 'project', requestId: 'publish', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Requested change is reviewed and independently checked' });
  await until(() => ['completed', 'needs_attention'].includes(goal.status));
  assert.equal(goal.status, 'completed', JSON.stringify(goal));
  assert.equal(await gitText(remote, ['rev-parse', 'main']), goal.integration.commit);
  assert.deepEqual(goal.publication.map(item => item.step), ['applied', 'pushed']);
});

test('legacy execution leases and mixed harness tasks share the same maximum of five', async t => {
  const { coordinator, adapter } = await fixture(t);
  coordinator.capacity.acquire('legacy/one'); coordinator.capacity.acquire('legacy/two');
  const original = adapter.open; let release;
  const gate = new Promise(resolve => { release = resolve; });
  adapter.open = async context => { await gate; return original(context); };
  const goal = coordinator.submit({ project: 'project', requestId: 'mixed-capacity', goal: 'Update sources', tasks:
    Array.from({ length: 7 }, (_, index) => ({ id: 'task-' + index, goal: 'Update a.mjs', role: index % 2 ? 'light' : 'complex' })) });
  await until(() => coordinator.capacity.held.size === 5 && [...coordinator.running.values()].every(runtime => runtime.opening));
  assert.equal(coordinator.running.size, 3); assert.equal(goal.tasks.filter(task => task.status === 'queued').length, 4);
  release(); await coordinator.stop(goal.id, 'End capacity validation', 'cancelled');
  coordinator.capacity.release('legacy/one'); coordinator.capacity.release('legacy/two');
  assert.equal(coordinator.capacity.held.size, 0);
});

test('cancellation during adapter open retains the execution slot until its process is closed', async t => {
  const { coordinator, adapter, root } = await fixture(t);
  const original = adapter.open; let release, opening = false;
  const gate = new Promise(resolve => { release = resolve; });
  adapter.open = async context => { opening = true; await gate; return original(context); };
  const goal = coordinator.submit({ project: 'project', requestId: 'cancel-opening', goal: 'Update a.mjs' });
  await until(() => opening);
  const stopped = coordinator.stop(goal.id, 'Cancel test', 'cancelled');
  assert.equal(coordinator.capacity.held.size, 1);
  release(); await stopped;
  assert.equal(coordinator.capacity.held.size, 0); assert.equal(goal.tasks[0].sessionStopped, true);
  assert.equal(fs.readFileSync(path.join(root, 'a.mjs'), 'utf8'), 'export const a = 1;\n');
});

test('two failed light harness attempts hand off to Codex without renewing the parent deadline', async t => {
  const { coordinator, registry } = await fixture(t);
  const resolve = registry.resolve; let handoffContext;
  registry.resolve = async id => {
    const result = await resolve(id);
    if (id === 'opencode-flash') return { ...result, adapter: { ...result.adapter, open: async () => { throw new Error('Light worker failed'); } } };
    const open = result.adapter.open;
    return { ...result, adapter: { ...result.adapter, open: async context => {
      if (!context.readOnly) handoffContext = context;
      return open(context);
    } } };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'handoff', goal: 'Update a.mjs', role: 'light' });
  await until(() => goal.tasks[0].status === 'awaiting_review');
  const deadline = goal.deadline;
  goal.tasks[0].checks = { ok: false, results: [{ ok: false, code: 1, output: 'Known failing assertion; sk-fixtureOnlyNeverARealCredential123' }] };
  await coordinator.review({ id: goal.id, taskId: goal.tasks[0].id, decision: 'continue', expectedRevision: goal.tasks[0].attemptId, message: 'Retry the same task' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.equal(goal.tasks[0].worker, 'codex-main'); assert.equal(goal.deadline, deadline); assert.equal(goal.followups, 2);
  assert.equal(handoffContext.projectId, 'project'); assert.equal(handoffContext.goalId, goal.id);
  assert.equal(handoffContext.references.authority, 'reference-only');
  assert.equal(handoffContext.references.previousAttempt.worker, 'opencode-flash');
  assert.match(handoffContext.references.previousAttempt.failedChecks[0].outputExcerpt, /Known failing assertion/);
  assert.doesNotMatch(JSON.stringify(handoffContext.references), /sk-fixture/);
  assert.equal(handoffContext.limits.followupsRemaining, 8);
  assert.match(goal.tasks[0].workerSnapshot.profileFingerprint, /^[a-f0-9]{64}$/);
  assert.notEqual(goal.tasks[0].workerSnapshot.profileFingerprint, goal.tasks[0].reviewerSnapshot.profileFingerprint);
});

test('elapsed deadline and follow-up limit stop a waiting plan before any extra execution', async t => {
  const { coordinator } = await fixture(t, { reviewerRejects: true });
  const goal = coordinator.submit({ project: 'project', requestId: 'parent-limits', goal: 'Update a.mjs' });
  await until(() => goal.tasks[0].status === 'awaiting_review');
  goal.followups = 10;
  await coordinator.review({ id: goal.id, taskId: goal.tasks[0].id, decision: 'continue', expectedRevision: goal.tasks[0].attemptId, message: 'One too many' });
  assert.equal(goal.status, 'needs_attention'); assert.match(goal.reason, /Follow-up/);
  const next = coordinator.submit({ project: 'project', requestId: 'deadline', goal: 'Update a.mjs' });
  await until(() => next.tasks[0].status === 'awaiting_review');
  coordinator.now = () => next.deadline + 1;
  await coordinator.review({ id: next.id, taskId: next.tasks[0].id, decision: 'continue', expectedRevision: next.tasks[0].attemptId, message: 'Too late' });
  assert.equal(next.status, 'needs_attention'); assert.match(next.reason, /Time limit/);
});

test('original HEAD drift prevents applying a previously reviewed integration', async t => {
  const { root, coordinator } = await fixture(t);
  const goal = coordinator.submit({ project: 'project', requestId: 'head-drift', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review');
  fs.writeFileSync(path.join(root, 'human.txt'), 'Human work\n'); await git(root, ['add', '.']); await git(root, ['commit', '-m', 'Human work']);
  const humanHead = await gitText(root, ['rev-parse', 'HEAD']);
  await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Checks reviewed' });
  await until(() => goal.status === 'needs_attention' || goal.status === 'completed');
  assert.equal(goal.status, 'needs_attention'); assert.match(goal.reason, /HEAD changed/);
  assert.equal(await gitText(root, ['rev-parse', 'HEAD']), humanHead); assert.equal(goal.publication.length, 0);
});

test('restart quarantines every live process even when there are more than five persisted sessions', async t => {
  const { home, config, registry, coordinator } = await fixture(t); await coordinator.shutdown();
  const persisted = { version: 1, goals: [{ id: 'recovered', project: 'project', status: 'running', tasks:
    Array.from({ length: 6 }, (_, index) => ({ id: 'task-' + index, session: { processId: process.pid }, sessionStopped: false })) }] };
  fs.writeFileSync(path.join(home, '.bridge', 'plans.json'), JSON.stringify(persisted));
  const recovered = new Coordinator(config, registry); t.after(() => recovered.shutdown());
  assert.equal(recovered.capacity.held.size, 6); assert.equal(recovered.capacity.acquire('new-work'), false);
  assert.equal(recovered.get('recovered').status, 'needs_attention'); assert.equal(recovered.status().unconfirmedProcesses.length, 6);
  assert.equal(recovered.hasProjectLock(config.projects.project.root), true);
});

test('deployment failure records successful apply and push and never retries publication', async t => {
  const { home, root, config, coordinator } = await fixture(t);
  const remote = path.join(home, 'remote.git'); await git(home, ['init', '--bare', remote]);
  await git(root, ['remote', 'add', 'origin', remote]); await git(root, ['push', '-u', 'origin', 'main']);
  config.projects.project.publish = { enabled: true, branch: 'main', remote, paths: ['a.mjs'],
    deploy: { command: '$node', args: ['-e', 'process.exit(2)'] } };
  const goal = coordinator.submit({ project: 'project', requestId: 'deploy-failure', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review');
  await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Checked integration' });
  await until(() => ['completed', 'needs_attention'].includes(goal.status));
  assert.equal(goal.status, 'needs_attention'); assert.match(goal.reason, /Deploy failed after push/);
  assert.deepEqual(goal.publication.map(item => item.step), ['applied', 'pushed']);
  await coordinator.pump(); assert.equal(goal.status, 'needs_attention');
  await assert.rejects(coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Retry' }), /stopped/);
});

test('owner named child checks and dependency preparation never replace full integration checks', async t => {
  const { root, config, coordinator } = await fixture(t);
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n'); await git(root, ['add', '.gitignore']); await git(root, ['commit', '-m', 'Ignore prepared dependencies']);
  config.projects.project.prepare = [{ command: '$node', args: ['-e', "require('fs').mkdirSync('node_modules',{recursive:true});require('fs').writeFileSync('node_modules/prepared.txt','ready')"] }];
  config.projects.project.checkProfiles = { light: [{ command: '$node', args: ['--check', 'a.mjs'] }] };
  assert.throws(() => coordinator.submit({ project: 'project', requestId: 'unregistered-check', goal: 'change', tasks: [
    { id: 'work', goal: 'change', checkProfile: 'unregistered' }] }), /registered/);
  const goal = coordinator.submit({ project: 'project', requestId: 'named-check', goal: 'Update a.mjs', tasks: [
    { id: 'work', role: 'light', checkProfile: 'light', goal: 'Update a.mjs' }] });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.equal(goal.tasks[0].checks.results.length, 1); assert.equal(goal.integration.checks.results.length, 2);
  for (const task of goal.tasks) assert.equal(fs.readFileSync(path.join(task.workspace.path, 'node_modules', 'prepared.txt'), 'utf8'), 'ready');
  assert.equal(await gitText(root, ['status', '--porcelain']), '');
});

test('a failed preparation cannot be silently skipped by a supervisor continuation', async t => {
  const { coordinator, config, state } = await fixture(t);
  config.projects.project.prepare = [{ command: '$node', args: ['-e', 'process.exit(2)'] }];
  const goal = coordinator.submit({ project: 'project', requestId: 'failed-preparation', goal: 'Update a.mjs' });
  await until(() => goal.tasks[0].status === 'awaiting_review');
  const revision = goal.tasks[0].attemptId; assert.ok(revision);
  await coordinator.review({ id: goal.id, taskId: 'work', decision: 'continue', expectedRevision: revision, message: 'Retry the preparation' });
  await until(() => goal.tasks[0].status === 'awaiting_review' && goal.tasks[0].attemptId !== revision);
  assert.equal(state().active, 0); assert.equal(state().workspaces.size, 0);
  assert.match(goal.tasks[0].reason, /preparation is incomplete/);
});

test('dependencies integrate in topological order even when the submitted tasks are listed backwards', async t => {
  const { coordinator } = await fixture(t, { conflict: true });
  const goal = coordinator.submit({ project: 'project', requestId: 'dependency-order', goal: 'Change a to 2 and then 3', tasks: [
    { id: 'task-b', goal: 'Change a from 2 to 3', dependsOn: ['task-a'] }, { id: 'task-a', goal: 'Change a from 1 to 2' }] });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention' || goal.integration?.status === 'awaiting_review');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.equal(fs.readFileSync(path.join(goal.integration.workspace.path, 'a.mjs'), 'utf8').replace(/\r\n/g, '\n'), 'export const a = 3;\n');
  assert.equal(goal.integration.commit, goal.integration.reviewedCommit);
});

test('cancellation during checks holds both the slot and project lock until the check exits', async t => {
  const { coordinator, root } = await fixture(t); let release, entered = false;
  const gate = new Promise(resolve => { release = resolve; }); t.after(() => release());
  coordinator.check = async () => { entered = true; await gate; return { ok: false, results: [] }; };
  const goal = coordinator.submit({ project: 'project', requestId: 'cancel-check', goal: 'Update a.mjs' });
  await until(() => entered);
  const cancelled = coordinator.stop(goal.id, 'Cancel during check', 'cancelled');
  assert.equal(coordinator.capacity.held.size, 1); assert.equal(coordinator.hasProjectLock(root), true);
  const next = coordinator.submit({ project: 'project', requestId: 'after-cancel-check', goal: 'Update b.mjs' });
  await coordinator.pump(); assert.equal(next.status, 'queued');
  const shutdown = coordinator.shutdown(); let shutdownFinished = false; void shutdown.then(() => { shutdownFinished = true; });
  await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(shutdownFinished, false);
  release(); await cancelled; await shutdown;
  assert.equal(coordinator.capacity.held.size, 0); assert.equal(coordinator.hasProjectLock(root), false);
});

test('cancellation during workspace creation retains its slot until the creation operation settles', async t => {
  const { coordinator, root, state } = await fixture(t); let release, entered = false;
  const gate = new Promise(resolve => { release = resolve; }); t.after(() => release());
  const create = coordinator.workspaces.create.bind(coordinator.workspaces);
  coordinator.workspaces.create = async (...args) => { entered = true; await gate; return create(...args); };
  const goal = coordinator.submit({ project: 'project', requestId: 'cancel-workspace', goal: 'Update a.mjs' });
  await until(() => entered);
  const cancelled = coordinator.stop(goal.id, 'Cancel during creation', 'cancelled');
  assert.equal(coordinator.capacity.held.size, 1); assert.equal(coordinator.hasProjectLock(root), true);
  release(); await cancelled;
  assert.equal(coordinator.capacity.held.size, 0); assert.equal(state().workspaces.size, 0);
});

test('a denied approval ends only the attempt and the plan continues automatically', async t => {
  const { coordinator, adapter } = await fixture(t); let opens = 0;
  adapter.open = async context => {
    opens++;
    const queue = new EventQueue(context), close = async () => queue.end();
    return { handle: { sessionId: 'approval-fixture' }, events: () => queue, close, cancel: close,
      startTurn: async request => { queue.turnId = request.turnId; queue.push('approval.required', { method: 'permission' }); return { turnId: request.turnId }; } };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'approval-stop', goal: 'Update a.mjs' });
  await until(() => goal.tasks[0].status === 'awaiting_review' && coordinator.capacity.held.size === 0);
  assert.equal(goal.status, 'running');
  assert.match(goal.tasks[0].reason, /approval/i);
  assert.equal(opens, 1 + coordinator.maxAutoRetries);
  assert.equal(goal.tasks[0].autoRetries, coordinator.maxAutoRetries);
  assert.equal(goal.events.filter(event => event.type === 'auto_continue').length, coordinator.maxAutoRetries);
});

test('two failed independent light-worker checks hand off the same work to Codex', async t => {
  const { coordinator } = await fixture(t); let checks = 0;
  const check = coordinator.check;
  coordinator.check = async (...args) => ++checks <= 2 ? { ok: false, results: [{ ok: false, code: 1, output: 'Quality failure' }] } : check(...args);
  const goal = coordinator.submit({ project: 'project', requestId: 'check-handoff', goal: 'Update a.mjs', role: 'light' });
  await until(() => goal.tasks[0].status === 'awaiting_review');
  const deadline = goal.deadline;
  await coordinator.review({ id: goal.id, taskId: 'work', decision: 'continue', expectedRevision: goal.tasks[0].attemptId, message: 'Address the failed check' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal)); assert.equal(goal.tasks[0].worker, 'codex-main');
  assert.equal(goal.deadline, deadline); assert.equal(goal.followups, 2);
});

test('reviewer transport failures retry review automatically without rerunning the successful light worker', async t => {
  const { coordinator, adapter } = await fixture(t); const open = adapter.open; let lightRuns = 0, reviewRuns = 0;
  adapter.open = async context => {
    if (!context.readOnly && context.workerProfile === 'opencode-flash') lightRuns++;
    if (context.readOnly && ++reviewRuns <= 2) throw new Error('Reviewer transport unavailable');
    return open(context);
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'review-retry', goal: 'Update a.mjs', role: 'light' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention', 60000);
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal)); assert.equal(lightRuns, 1); assert.equal(reviewRuns, 4);
  assert.equal(goal.tasks[0].worker, 'opencode-flash'); assert.equal(goal.tasks[0].noProgress, 0);
  assert.equal(goal.tasks[0].autoRetries, 0);
});

test('registered paid routes continue when the shared budget is exhausted and only record the overdraft', async t => {
  const { coordinator, registry } = await fixture(t); let providerCalls = 0;
  registry.config.budgetPools.deepseek = { currency: 'USD', amount: 5, autoTopUp: false, timezone: 'Asia/Tokyo' };
  coordinator.ledger.reserve('deepseek', 'other-active-request', 5);
  coordinator.credential = async () => 'local-validation-key';
  coordinator.gatewayFactory = (ledger, options) => new MeteredGateway(ledger, { ...options, fetchFn: async () => {
    providerCalls++; return new Response('data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const resolve = registry.resolve;
  registry.resolve = async id => {
    const result = await resolve(id);
    if (id !== 'opencode-flash') return result;
    return { ...result, worker: { ...result.worker, model: { billing: 'api', model: 'deepseek-flash', budgetPool: 'deepseek', authRef: 'fixture' } },
      adapter: { ...result.adapter, open: async context => {
        const queue = new EventQueue(context), close = async () => queue.end();
        return { handle: { sessionId: 'billing-fixture' }, events: () => queue, close, cancel: close,
          startTurn: async request => {
            queue.turnId = request.turnId; queue.push('turn.started');
            await (await fetch(context.gateway.url + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + context.gateway.token },
              body: JSON.stringify({ model: 'deepseek-flash', messages: [], stream: true }) })).text();
            queue.push('turn.finished', { status: 'completed' }); return { turnId: request.turnId };
          } };
      } } };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'billing-observe', goal: 'Update a.mjs', role: 'light' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention', 60000);
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.equal(providerCalls, 1);
  assert.ok(coordinator.ledger.status('deepseek').overdraft >= 1);
  assert.equal(goal.followups, 0);
});

test('strict billing mode still stops before over-budget or unknown-usage paid work', async t => {
  for (const mode of ['unknown', 'exhausted']) {
    const { coordinator, registry } = await fixture(t, { coordinatorOptions: { billingMode: 'strict' } }); let providerCalls = 0;
    registry.config.budgetPools.deepseek = { currency: 'USD', amount: 5, autoTopUp: false, timezone: 'Asia/Tokyo' };
    if (mode === 'exhausted') coordinator.ledger.reserve('deepseek', 'other-active-request', 5);
    coordinator.credential = async () => 'local-validation-key';
    coordinator.gatewayFactory = (ledger, options) => new MeteredGateway(ledger, { ...options, fetchFn: async () => {
      providerCalls++; return new Response('data: {"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } });
    const resolve = registry.resolve;
    registry.resolve = async id => {
      const result = await resolve(id);
      if (id !== 'opencode-flash') return result;
      return { ...result, worker: { ...result.worker, model: { billing: 'api', model: 'deepseek-flash', budgetPool: 'deepseek', authRef: 'fixture' } },
        adapter: { ...result.adapter, open: async context => {
          const queue = new EventQueue(context), close = async () => queue.end();
          return { handle: { sessionId: 'billing-fixture' }, events: () => queue, close, cancel: close,
            startTurn: async request => {
              queue.turnId = request.turnId; queue.push('turn.started');
              await (await fetch(context.gateway.url + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + context.gateway.token },
                body: JSON.stringify({ model: 'deepseek-flash', messages: [], stream: true }) })).text();
              queue.push('turn.finished', { status: 'completed' }); return { turnId: request.turnId };
            } };
        } } };
    };
    const goal = coordinator.submit({ project: 'project', requestId: 'billing-' + mode, goal: 'Update a.mjs', role: 'light' });
    await until(() => goal.status === 'needs_attention' && coordinator.capacity.held.size === 0);
    assert.match(goal.reason, /billing requires attention/); assert.equal(goal.followups, 0);
    assert.equal(goal.tasks[0].worker, 'opencode-flash'); assert.equal(providerCalls, mode === 'unknown' ? 1 : 0);
    assert.equal(coordinator.ledger.status('deepseek').uncertain, mode === 'unknown' ? 1 : 0);
    assert.equal(goal.tasks[0].autoRetries ?? 0, 0);
  }
});

test('free registered routes ignore the shared budget even in strict mode', async t => {
  const { coordinator, registry } = await fixture(t, { coordinatorOptions: { billingMode: 'strict' } });
  registry.config.budgetPools.deepseek = { currency: 'USD', amount: 5, autoTopUp: false, timezone: 'Asia/Tokyo' };
  coordinator.ledger.reserve('deepseek', 'other-active-request', 5);
  const goal = coordinator.submit({ project: 'project', requestId: 'free-budget', goal: 'Update a.mjs', role: 'light' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention', 60000);
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.equal(coordinator.ledger.store.value.reservations.filter(entry => entry.jobId.startsWith(goal.id + '/')).length, 0);
});

test('stale, duplicate and reversed events cannot finish the current attempt before its real completion', async t => {
  const { coordinator, adapter } = await fixture(t); const open = adapter.open;
  adapter.open = async context => {
    if (context.readOnly) return open(context);
    const queue = new EventQueue(context), close = async () => queue.end();
    return { handle: { sessionId: 'event-order-fixture' }, events: () => queue, close, cancel: close,
      startTurn: async request => {
        queue.turnId = request.turnId; queue.push('turn.started'); queue.push('message.delta', { text: 'Working' });
        const delta = queue.queue.at(-1);
        queue.queue.push({ ...delta, eventId: 'old-attempt', attemptId: 'previous-attempt', type: 'turn.finished', sequence: 10, payload: { status: 'completed' } });
        queue.queue.push({ ...delta, type: 'turn.finished', sequence: 3, payload: { status: 'completed' } }); // duplicate ID
        queue.queue.push({ ...delta, eventId: 'late-old-sequence', type: 'turn.finished', sequence: 1, payload: { status: 'completed' } });
        setTimeout(() => { fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = 2;\n'); queue.push('turn.finished', { status: 'completed' }); }, 50);
        return { turnId: request.turnId };
      } };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'event-order', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.equal(fs.readFileSync(path.join(goal.integration.workspace.path, 'a.mjs'), 'utf8').replace(/\r\n/g, '\n'), 'export const a = 2;\n');
});

test('an event from an incompatible contract cannot be accepted as successful completion', async t => {
  const { coordinator, adapter } = await fixture(t);
  adapter.open = async context => {
    const queue = new EventQueue(context), close = async () => queue.end();
    return { handle: { sessionId: 'invalid-event-fixture' }, events: () => queue, close, cancel: close,
      startTurn: async request => {
        queue.turnId = request.turnId; queue.push('turn.started'); queue.push('turn.finished', { status: 'completed' });
        queue.queue.at(-1).apiVersion = 'other/v99'; return { turnId: request.turnId };
      } };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'invalid-event', goal: 'Update a.mjs' });
  await until(() => goal.tasks[0].status === 'awaiting_review');
  assert.match(goal.tasks[0].reason, /Invalid harness event contract/); assert.equal(goal.integration, undefined);
});

test('an overflowing adapter stops its own job while the scheduler remains usable', async t => {
  const { coordinator, adapter } = await fixture(t); const open = adapter.open;
  adapter.open = async context => {
    const queue = new EventQueue(context), close = async () => queue.end();
    return { handle: { sessionId: 'overflow-fixture' }, events: () => queue, close, cancel: close,
      startTurn: async request => {
        queue.turnId = request.turnId; queue.push('turn.started');
        for (let index = 0; index < 1200; index++) queue.push('message.delta', { text: 'burst' });
        queue.push('turn.finished', { status: 'completed' }); return { turnId: request.turnId };
      } };
  };
  const bad = coordinator.submit({ project: 'project', requestId: 'event-overflow', goal: 'Update a.mjs' });
  await until(() => bad.status === 'needs_attention' && coordinator.capacity.held.size === 0);
  assert.match(bad.reason, /event queue overflow/); adapter.open = open;
  const good = coordinator.submit({ project: 'project', requestId: 'after-event-overflow', goal: 'Update a.mjs' });
  await until(() => good.status === 'awaiting_review' || good.status === 'needs_attention');
  assert.equal(good.status, 'awaiting_review', JSON.stringify(good));
});

test('publish-enabled projects tolerate unrelated local changes while other projects stay strict', async t => {
  const { root, config, coordinator } = await fixture(t);
  fs.writeFileSync(path.join(root, 'notes.txt'), 'keep');
  const publishProject = { ...config.projects.project, publish: { enabled: true, paths: ['a.mjs'] } };
  await assert.rejects(coordinator.workspaces.preflight(config.projects.project), /uncommitted changes/);
  const baseline = await coordinator.workspaces.preflight(publishProject, undefined, { requireClean: false });
  assert.deepEqual(baseline.dirty, ['notes.txt']);
  assert.equal(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8'), 'keep');
});

test('an approval arriving before startTurn resolves retries without an unhandled rejection', async t => {
  const { coordinator, adapter } = await fixture(t); let opens = 0;
  const unhandled = []; const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  adapter.open = async context => {
    opens++;
    const queue = new EventQueue(context), close = async () => queue.end();
    return { handle: { sessionId: 'pending-start-turn-fixture' }, events: () => queue, close,
      cancel: async () => { await close(); return { stopped: true }; },
      startTurn: async request => {
        queue.turnId = request.turnId;
        queue.push('turn.started');
        // The rejection arrives while startTurn is still pending.
        queue.push('approval.required', { method: 'permission', reason: 'permission' });
        await new Promise(resolve => setTimeout(resolve, 50));
        return { turnId: request.turnId };
      } };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'approval-before-start-turn', goal: 'Update a.mjs' });
  await until(() => goal.tasks[0].status === 'awaiting_review' && coordinator.capacity.held.size === 0);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.match(goal.tasks[0].reason, /approval/i);
  assert.equal(opens, 1 + coordinator.maxAutoRetries);
  assert.deepEqual(unhandled, []);
});

test('a publication remote repointed after start is rejected before apply and push', async t => {
  const { home, root, config, coordinator } = await fixture(t);
  const bare = path.join(home, 'remote.git'), other = path.join(home, 'other.git');
  await git(home, ['init', '--bare', bare]); await git(home, ['init', '--bare', other]);
  await git(root, ['remote', 'add', 'origin', bare]);
  config.projects.project.publish = { enabled: true, paths: ['a.mjs', 'b.mjs'], branch: 'main' };
  const goal = coordinator.submit({ project: 'project', requestId: 'publish-remote-drift', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review');
  const recorded = await gitText(root, ['remote', 'get-url', '--push', 'origin']);
  assert.equal(goal.publishTarget.remoteUrlHash, crypto.createHash('sha256').update(recorded).digest('hex'));
  const head = await gitText(root, ['rev-parse', 'HEAD']);
  await git(root, ['remote', 'set-url', 'origin', other]);
  await assert.rejects(coordinator.apply(goal), /remote URL changed/);
  assert.equal(await gitText(root, ['rev-parse', 'HEAD']), head);
  assert.deepEqual(goal.publication, []);
});

test('a plan deadline follows limits.maxMinutes and accepts four hours', async t => {
  const { config, coordinator } = await fixture(t);
  config.limits.maxMinutes = 240;
  const goal = coordinator.submit({ project: 'project', requestId: 'deadline-240', goal: 'Update a.mjs' });
  await until(() => goal.startedAt !== undefined);
  assert.equal(goal.deadline - goal.startedAt, 240 * 60000);
  await coordinator.stop(goal.id, 'Deadline check complete', 'cancelled');
});

test('follow-up limit keeps the candidate and a later continue can extend it', async t => {
  const { coordinator } = await fixture(t, { reviewerRejects: true });
  const goal = coordinator.submit({ project: 'project', requestId: 'extend-followups', goal: 'Update a.mjs' });
  await until(() => goal.tasks[0].status === 'awaiting_review');
  const commit = goal.tasks[0].commit, workspace = goal.tasks[0].workspace.path, revision = goal.tasks[0].attemptId;
  assert.ok(commit); assert.ok(fs.existsSync(workspace));
  goal.followups = 10;
  await coordinator.review({ id: goal.id, taskId: goal.tasks[0].id, decision: 'continue', expectedRevision: revision, message: 'One too many' });
  assert.equal(goal.status, 'needs_attention'); assert.match(goal.reason, /Follow-up limit/);
  assert.equal(goal.tasks[0].commit, commit); assert.equal(goal.tasks[0].workspace.path, workspace);
  assert.equal(goal.retainedCandidates[0].commit, commit); assert.ok(fs.existsSync(workspace));
  await assert.rejects(coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Ship the retained candidate' }), /stopped/);
  await assert.rejects(coordinator.review({ id: goal.id, taskId: goal.tasks[0].id, decision: 'continue', expectedRevision: 'stale', message: 'Wrong revision' }), /Stale/);
  assert.equal(goal.status, 'needs_attention'); assert.equal(goal.followupExtensions ?? 0, 0); assert.equal(goal.tasks[0].commit, commit);
  await coordinator.review({ id: goal.id, taskId: goal.tasks[0].id, decision: 'continue', expectedRevision: revision, message: 'Extend once and keep the same goal' });
  assert.equal(goal.followupExtensions, 1); assert.equal(goal.followups, 11);
  await until(() => goal.tasks[0].status === 'awaiting_review' && goal.tasks[0].attemptId !== revision);
  assert.notEqual(goal.status, 'needs_attention');
  assert.equal(goal.retainedCandidates[0].commit, commit);
  assert.ok(fs.existsSync(workspace));
});

test('follow-up extension stops at the configured cap without dropping the candidate', async t => {
  const { config, coordinator } = await fixture(t, { reviewerRejects: true });
  config.limits.maxFollowupExtensions = 0;
  const goal = coordinator.submit({ project: 'project', requestId: 'extend-capped', goal: 'Update a.mjs' });
  await until(() => goal.tasks[0].status === 'awaiting_review');
  const commit = goal.tasks[0].commit;
  goal.followups = 10;
  await coordinator.review({ id: goal.id, taskId: goal.tasks[0].id, decision: 'continue', expectedRevision: goal.tasks[0].attemptId, message: 'At the cap' });
  await assert.rejects(coordinator.review({ id: goal.id, taskId: goal.tasks[0].id, decision: 'continue', expectedRevision: goal.tasks[0].attemptId, message: 'No more extensions' }), /extension limit/);
  assert.equal(goal.status, 'needs_attention'); assert.equal(goal.tasks[0].commit, commit); assert.equal(goal.followups, 10);
});

test('a provider rate limit resumes the same task without a human continue', async t => {
  const { coordinator, adapter } = await fixture(t);
  const open = adapter.open; let attempts = 0;
  adapter.open = async context => {
    if (context.readOnly) return open(context);
    const queue = new EventQueue(context);
    const close = async () => queue.end();
    return { handle: { sessionId: context.attemptId }, events: () => queue, close,
      cancel: async () => { await close(); return { stopped: true }; },
      async startTurn(request) {
        attempts++; queue.turnId = request.turnId; queue.push('turn.started');
        if (attempts === 1) {
          queue.push('turn.finished', { status: 'failed',
            reason: 'Claude subscription rate limit reached (five_hour); resets at ' + new Date(Date.now() + 200).toISOString(),
            rateLimit: { limited: true, type: 'five_hour', resetAt: Date.now() + 200 } });
          return { turnId: request.turnId };
        }
        fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = 2;\n');
        queue.push('message.final', { text: 'Implemented after the usage window.' });
        queue.push('turn.finished', { status: 'completed' });
        return { turnId: request.turnId };
      } };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'rate-limit-resume', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention', 20000);
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal.events));
  assert.equal(attempts, 2); assert.equal(goal.followups, 0);
  assert.ok(goal.events.some(event => event.type === 'rate_limit_scheduled' && event.limitType === 'five_hour'));
  assert.equal(goal.tasks[0].rateLimitResumes, 1);
  assert.ok(goal.events.some(event => event.type === 'rate_limit_resumed'));
  assert.doesNotMatch(JSON.stringify(goal.events), /sk-|api_key|password/i);
});

test('rate-limit resumes stop at the configured cap and wait for a person', async t => {
  const { config, coordinator, adapter } = await fixture(t);
  config.limits.maxRateLimitResumes = 0;
  const open = adapter.open; let attempts = 0;
  adapter.open = async context => {
    if (context.readOnly) return open(context);
    const queue = new EventQueue(context);
    const close = async () => queue.end();
    return { handle: { sessionId: context.attemptId }, events: () => queue, close,
      cancel: async () => { await close(); return { stopped: true }; },
      async startTurn(request) {
        attempts++; queue.turnId = request.turnId; queue.push('turn.started');
        queue.push('turn.finished', { status: 'failed', reason: 'rate limit five_hour resets in 2 minutes',
          rateLimit: { limited: true, type: 'five_hour', resetAt: Date.now() + 120000 } });
        return { turnId: request.turnId };
      } };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'rate-limit-capped', goal: 'Update a.mjs' });
  await until(() => goal.tasks[0].status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.tasks[0].status, 'awaiting_review'); assert.equal(attempts, 1);
  assert.equal(goal.events.some(event => event.type === 'rate_limit_resumed'), false);
});

test('a newly added failing test auto-continues and an unknown check failure does not', async t => {
  const { coordinator, adapter } = await fixture(t);
  const open = adapter.open; let turns = 0, checks = 0;
  adapter.open = async context => {
    if (context.readOnly) return open(context);
    const queue = new EventQueue(context);
    const close = async () => queue.end();
    return { handle: { sessionId: context.attemptId }, events: () => queue, close,
      cancel: async () => { await close(); return { stopped: true }; },
      async startTurn(request) {
        turns++; queue.turnId = request.turnId; queue.push('turn.started');
        fs.writeFileSync(path.join(context.cwd, 'a.mjs'), 'export const a = 2;\n');
        if (turns === 1) fs.writeFileSync(path.join(context.cwd, 'added.test.mjs'), 'throw new Error("wrong test");\n');
        queue.push('message.final', { text: 'edited' });
        queue.push('turn.finished', { status: 'completed' });
        return { turnId: request.turnId };
      } };
  };
  coordinator.check = async () => {
    checks++;
    if (checks === 1) return { ok: false, results: [{ ok: false, code: 1, output: 'FAIL added.test.mjs\nAssertionError: expected 1\n    at added.test.mjs:1:1' }] };
    return { ok: true, results: [{ ok: true, code: 0, output: 'ok' }] };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'new-test-auto', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify({ status: goal.status, reason: goal.reason, events: goal.events }));
  assert.equal(goal.tasks[0].checkAutoContinues, 1); assert.ok(turns >= 2);
  assert.ok(goal.events.some(event => event.type === 'check_auto_continue' && event.class === 'new_test'));
});

test('an unclassified check failure waits for a person', async t => {
  const { coordinator } = await fixture(t);
  coordinator.check = async () => ({ ok: false, results: [{ ok: false, code: 1, output: 'Quality failure' }] });
  const goal = coordinator.submit({ project: 'project', requestId: 'unknown-check', goal: 'Update a.mjs' });
  await until(() => goal.tasks[0].status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.tasks[0].status, 'awaiting_review', JSON.stringify(goal));
  assert.equal(goal.tasks[0].lastCheckClass, 'unknown');
  assert.equal(goal.events.some(event => event.type === 'check_auto_continue'), false);
  assert.equal(goal.tasks[0].checkAutoContinues ?? 0, 0);
});

test('an infrastructure check timeout is retried without another worker turn', async t => {
  const { coordinator } = await fixture(t);
  let checks = 0;
  coordinator.check = async (...args) => {
    checks++;
    if (checks === 1) return { ok: false, results: [{ ok: false, code: 1, timedOut: true, output: 'check timed out' }] };
    return { ok: true, results: [{ ok: true, code: 0, output: 'ok' }] };
  };
  const goal = coordinator.submit({ project: 'project', requestId: 'infra-recheck', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review' || goal.status === 'needs_attention');
  assert.equal(goal.status, 'awaiting_review', JSON.stringify(goal));
  assert.ok(checks >= 2);
  assert.ok(goal.events.some(event => event.type === 'check_auto_recheck' && event.class === 'infra'));
  assert.equal(goal.tasks[0].checkAutoContinues, 1);
});

test('post-deploy verification uses the isolated check env and records failure without leaking it', async t => {
  const { home, root, config, coordinator } = await fixture(t);
  const remote = path.join(home, 'remote.git'); await git(home, ['init', '--bare', remote]);
  await git(root, ['remote', 'add', 'origin', remote]); await git(root, ['push', '-u', 'origin', 'main']);
  process.env.BRIDGE_VERIFY_PARENT = 'parent-only';
  t.after(() => { delete process.env.BRIDGE_VERIFY_PARENT; delete process.env.GENAI_ENV_FILE; });
  config.projects.project.checkEnv = { GENAI_ENV_FILE: { emptyFile: true } };
  config.projects.project.publish = { enabled: true, branch: 'main', remote, paths: ['a.mjs'],
    verify: { command: '$node', args: ['-e', 'const fs=require("fs"); const p=process.env.GENAI_ENV_FILE; const leaked=process.env.BRIDGE_VERIFY_PARENT?"yes":"no"; const ok=p&&fs.existsSync(p)&&fs.statSync(p).size===0&&leaked==="no"; fs.writeFileSync("verify-marker.txt", ok?"ok":"bad"); process.exit(ok?0:2);'] } };
  const goal = coordinator.submit({ project: 'project', requestId: 'verify-ok', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review');
  await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Checked and verified' });
  await until(() => ['completed', 'needs_attention'].includes(goal.status));
  assert.equal(goal.status, 'completed', JSON.stringify(goal));
  assert.deepEqual(goal.publication.map(item => item.step), ['applied', 'pushed', 'verified']);
  assert.equal(fs.readFileSync(path.join(root, 'verify-marker.txt'), 'utf8'), 'ok');
  assert.equal(process.env.GENAI_ENV_FILE, undefined);
  assert.equal(process.env.BRIDGE_VERIFY_PARENT, 'parent-only');
});

test('a failed post-deploy verification stops after push and does not retry publication', async t => {
  const { home, root, config, coordinator } = await fixture(t);
  const remote = path.join(home, 'remote.git'); await git(home, ['init', '--bare', remote]);
  await git(root, ['remote', 'add', 'origin', remote]); await git(root, ['push', '-u', 'origin', 'main']);
  config.projects.project.publish = { enabled: true, branch: 'main', remote, paths: ['a.mjs'],
    verify: { command: '$node', args: ['-e', 'process.exit(2)'] } };
  const goal = coordinator.submit({ project: 'project', requestId: 'verify-fail', goal: 'Update a.mjs' });
  await until(() => goal.status === 'awaiting_review');
  await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Try verify' });
  await until(() => ['completed', 'needs_attention'].includes(goal.status));
  assert.equal(goal.status, 'needs_attention'); assert.match(goal.reason, /Post-deploy verification failed/);
  assert.deepEqual(goal.publication.map(item => item.step), ['applied', 'pushed', 'verify_failed']);
  await coordinator.pump(); assert.equal(goal.status, 'needs_attention');
  assert.equal(process.env.GENAI_ENV_FILE, undefined);
});
