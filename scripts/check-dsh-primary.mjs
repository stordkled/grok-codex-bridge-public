import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { HOME, redact } from '../src/config.mjs';
import { send } from '../src/control.mjs';
import { Registry } from '../src/harness/registry.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { BudgetLedger } from '../src/core/budget.mjs';
import { resolveCredential } from '../src/core/credentials.mjs';
import { git, gitText } from '../src/core/workspaces.mjs';
import { writeJson } from '../src/output.mjs';

const home = path.join(HOME, '.bridge', 'validation', 'dsh-primary', crypto.randomUUID());
const root = path.join(home, 'repository');
let coordinator, restoreService = false, report, timer;
const live = new Set(['queued', 'starting', 'running', 'awaiting_review', 'checking', 'publishing']);
const idle = status => status.executionSlots === 0 && !status.unconfirmedProcesses?.length && !status.legacyUnconfirmedProcesses?.length &&
  !status.jobs?.some(job => live.has(job.status)) && !status.plans?.some(plan => !['completed', 'cancelled', 'needs_attention'].includes(plan.status));
async function main() {
  if (!idle(await send(HOME, 'status'))) throw new Error('Bridge must be idle for the isolated live validation');
  fs.mkdirSync(root, { recursive: true });
  for (const file of ['harnesses.json', 'bridge.config.json', '.bridge/state.json', '.bridge/plans.json', '.bridge/budget.json']) {
    const source = path.join(HOME, file), target = path.join(home, 'backup', file);
    if (!fs.existsSync(source)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(source, target);
    if (!fs.readFileSync(source).equals(fs.readFileSync(target))) throw new Error('Validation backup mismatch');
  }
  if (!idle(await send(HOME, 'status'))) throw new Error('A Bridge job started while preparing validation');
  await send(HOME, 'stop'); restoreService = true;
  let stopped = false;
  for (let i = 0; i < 100; i++) {
    try { await send(HOME, 'ping', {}, 500); } catch { stopped = true; break; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!stopped) throw new Error('Bridge did not stop; no validation workers were started');
  const registry = new Registry(HOME, JSON.parse(fs.readFileSync(path.join(HOME, 'harnesses.json'), 'utf8')));
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Bridge Validation']); await git(root, ['config', 'user.email', 'bridge@example.invalid']);
  fs.writeFileSync(path.join(root, '.gitattributes'), '* text eol=lf\n');
  fs.writeFileSync(path.join(root, 'sum.mjs'), 'export const sum = (a, b) => a - b;\n');
  fs.writeFileSync(path.join(root, 'README.md'), 'Validation pending.\n');
  fs.writeFileSync(path.join(root, 'sum.test.mjs'), "import {test} from 'node:test';import assert from 'node:assert/strict';import {sum} from './sum.mjs';test('sum',()=>{assert.equal(sum(2,3),5);assert.equal(sum(-4,2),-2)});\n");
  fs.writeFileSync(path.join(root, 'docs.test.mjs'), "import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';test('docs',()=>assert.equal(fs.readFileSync(new URL('./README.md',import.meta.url),'utf8'),'DSH primary validation completed.\\n'));\n");
  await git(root, ['add', '.']); await git(root, ['commit', '-m', 'DSH primary delegation fixture']);
  const checks = [{ command: '$node', args: ['--test', 'sum.test.mjs', 'docs.test.mjs'] }];
  const config = { home, maxConcurrent: 5, limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 15 }, projects: {
    demo: { root, checks, checkProfiles: { docs: [{ command: '$node', args: ['--test', 'docs.test.mjs'] }] }, publish: { enabled: false } }
  } };
  coordinator = new Coordinator(config, registry, { credential: (_home, ref) => resolveCredential(HOME, ref) });
  coordinator.ledger = new BudgetLedger(path.join(HOME, '.bridge', 'budget.json'), registry.config.budgetPools);
  const goal = coordinator.submit({ project: 'demo', requestId: 'dsh-primary-' + crypto.randomUUID(),
    goal: 'Fix sum.mjs so sum(a,b) returns a+b. Set README.md to exactly "DSH primary validation completed." followed by a newline. Leave both tests and .gitattributes unchanged. No other files may change.',
    tasks: [{ id: 'primary', worker: 'dsh-account-flash', goal: 'First delegate ONLY the README.md change to one OpenCode child using a final bridge-delegate block. Child id docs, checkProfile docs. Specify exact README content: "DSH primary validation completed." followed by a newline. End your turn to wait for the child. When the result returns, fix sum.mjs to use a+b and finish the complete original goal. If the free child fails, handle README.md yourself; do not retry the child. Do not edit either test or .gitattributes.' }] });
  let maxSlots = 0, last = '';
  timer = setInterval(() => {
    maxSlots = Math.max(maxSlots, coordinator.capacity.held.size);
    const state = goal.status + ':' + goal.tasks.map(task => task.id + '=' + task.status + '/' + task.phase).join(',');
    if (state !== last) { last = state; writeJson({ state, slots: coordinator.capacity.held.size }); }
  }, 1000);
  const deadline = Date.now() + 14 * 60000;
  while (Date.now() < deadline) {
    if (goal.status === 'awaiting_review') await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken,
      message: 'Validation supervisor confirmed child result returned to DSH, independent checks, Codex candidate review and complete integration review.' });
    if (['completed', 'needs_attention', 'cancelled'].includes(goal.status) || goal.tasks.some(task => task.status === 'awaiting_review')) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const children = goal.tasks.filter(task => task.parentTaskId), primary = goal.tasks[0];
  const entries = coordinator.ledger.store.value.reservations.filter(entry => entry.jobId.startsWith(goal.id + '/'));
  const finalFilesCorrect = fs.readFileSync(path.join(root, 'README.md'), 'utf8') === 'DSH primary validation completed.\n' &&
    (await gitText(root, ['diff', '--name-only', goal.baseHead, 'HEAD'])).split('\n').sort().join('\n') === 'README.md\nsum.mjs';
  report = { ok: goal.status === 'completed' && finalFilesCorrect && children.length === 1 && children[0].returnedAt &&
      primary.attempt >= 2 && maxSlots <= 5 && entries.length > 0 && entries.every(entry => entry.state === 'settled'),
    status: goal.status, reason: goal.reason, home, maxSlots, finalFilesCorrect,
    freeChildVerified: children.length === 1 && children[0].status === 'reviewed',
    fallbackVerified: children.length === 1 && children[0].status === 'child_failed' && goal.status === 'completed',
    model: 'opencode/deepseek-v4.1-flash-free', apiKeyUsedForOpenCode: false,
    tasks: goal.tasks.map(({ id, parentTaskId, status, reason, attempt, commit, reviewedCommit, checks, returnedAt, workerSnapshot, reviewerSnapshot }) =>
      ({ id, parentTaskId, status, reason, attempt, commit, reviewedCommit, checks, returnedAt, workerSnapshot, reviewerSnapshot })),
    usage: entries, sharedBudget: coordinator.ledger.status('deepseek-monthly'), publication: goal.publication };
  report.ok = Boolean(report.ok);
  if (!report.ok) process.exitCode = 1;
}
main().catch(error => { report = { ok: false, error: redact(error.message), home }; process.exitCode = 1; }).finally(async () => {
  clearInterval(timer);
  try { await coordinator?.shutdown(); } catch (error) { report.shutdownError = redact(error.message); report.ok = false; process.exitCode = 1; }
  if (restoreService) {
    const result = spawnSync(process.execPath, [path.join(HOME, 'bin/bridge.mjs'), 'start'], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    report.serviceRestored = !result.error && result.status === 0;
    if (!report.serviceRestored) { report.ok = false; process.exitCode = 1; }
  }
  fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(path.join(home, 'report.json'), JSON.stringify(report, null, 2));
  writeJson({ ok: report.ok, status: report.status, reason: report.reason ?? report.error, report: path.join(home, 'report.json'),
    freeChildVerified: report.freeChildVerified, fallbackVerified: report.fallbackVerified,
    sharedBudget: report.sharedBudget, serviceRestored: report.serviceRestored });
});
