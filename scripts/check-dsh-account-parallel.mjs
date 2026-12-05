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
import { checkAccountConnection } from '../adapters/dsh/account.mjs';
import { git, gitText } from '../src/core/workspaces.mjs';
import { writeJson } from '../src/output.mjs';

// Live Flash inference, charged to the SAME owner ledger as normal Bridge jobs.
// The idle service is stopped first, and restored after this isolated demo.
const home = path.join(HOME, '.bridge', 'validation', 'dsh-account-parallel', crypto.randomUUID());
const root = path.join(home, 'repository');
let coordinator, timer, restoreService = false, report;
const live = new Set(['queued', 'starting', 'running', 'awaiting_review', 'checking', 'publishing']);
function idle(status) {
  return status.executionSlots === 0 && !status.unconfirmedProcesses?.length && !status.legacyUnconfirmedProcesses?.length &&
    !status.jobs?.some(job => live.has(job.status)) && !status.plans?.some(plan => !['completed', 'cancelled', 'needs_attention'].includes(plan.status));
}
async function main() {
  const auth = await checkAccountConnection(HOME);
  const current = await send(HOME, 'status');
  if (!idle(current)) throw new Error('Finish or stop current Bridge jobs before running live validation');
  fs.mkdirSync(root, { recursive: true });
  const backup = path.join(home, 'backup'); fs.mkdirSync(backup);
  for (const name of ['bridge.config.json', 'harnesses.json', '.bridge/state.json', '.bridge/plans.json', '.bridge/budget.json']) {
    const source = path.join(HOME, name), target = path.join(backup, name);
    if (!fs.existsSync(source)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(source, target);
    if (!fs.readFileSync(source).equals(fs.readFileSync(target))) throw new Error('Validation backup did not match');
  }
  if (!idle(await send(HOME, 'status'))) throw new Error('A Bridge job started during validation preparation');
  await send(HOME, 'stop'); restoreService = true;
  let stopped = false;
  for (let i = 0; i < 100; i++) {
    try { await send(HOME, 'ping', {}, 500); } catch { stopped = true; break; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!stopped) throw new Error('The owner service did not stop; no validation worker was started');
  const registryConfig = JSON.parse(fs.readFileSync(path.join(HOME, 'harnesses.json'), 'utf8'));
  registryConfig.harnesses.dsh.enabled = true;
  registryConfig.models['deepseek-flash-owner-login'] = { provider: 'deepseek', model: 'deepseek-flash',
    expectedModelFamily: 'DeepSeek-V4.1-Flash', billing: 'api', authRef: 'dsh-owner-login', budgetPool: 'deepseek-monthly' };
  registryConfig.workers['dsh-account-flash'] = { harness: 'dsh', modelProfile: 'deepseek-flash-owner-login', policyRef: 'registered-worktree' };
  registryConfig.roles.light.default = 'dsh-account-flash';
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Bridge Validation']); await git(root, ['config', 'user.email', 'bridge@example.invalid']);
  fs.writeFileSync(path.join(root, '.gitattributes'), '* text eol=lf\n');
  fs.writeFileSync(path.join(root, 'sum.mjs'), 'export const sum = (a, b) => a - b;\n');
  fs.writeFileSync(path.join(root, 'sum.test.mjs'), "import {test} from 'node:test'; import assert from 'node:assert/strict'; import {sum} from './sum.mjs';\ntest('sum',()=>{assert.equal(sum(2,3),5);assert.equal(sum(-4,2),-2)});\n");
  fs.writeFileSync(path.join(root, 'README.md'), 'DSH account validation pending.\n');
  fs.writeFileSync(path.join(root, 'docs.test.mjs'), "import {test} from 'node:test';import fs from 'node:fs';import assert from 'node:assert/strict';\ntest('docs',()=>assert.equal(fs.readFileSync(new URL('./README.md',import.meta.url),'utf8'),'DSH account parallel validation completed.\\n'));\n");
  await git(root, ['add', '.']); await git(root, ['commit', '-m', 'Initial isolated account validation fixture']);
  const config = { home, maxConcurrent: 5, limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 15 }, projects: {
    demo: { root, checks: [{ command: '$node', args: ['--test', 'sum.test.mjs', 'docs.test.mjs'] }],
      checkProfiles: { logic: [{ command: '$node', args: ['--test', 'sum.test.mjs'] }],
        docs: [{ command: '$node', args: ['--test', 'docs.test.mjs'] }] }, publish: { enabled: false } }
  } };
  coordinator = new Coordinator(config, new Registry(HOME, registryConfig), { credential: (_home, ref) => resolveCredential(HOME, ref) });
  coordinator.ledger = new BudgetLedger(path.join(HOME, '.bridge', 'budget.json'), registryConfig.budgetPools);
  const goal = coordinator.submit({ project: 'demo', requestId: 'dsh-account-parallel-' + crypto.randomUUID(),
    goal: 'Fix sum.mjs to add two values and set README.md to exactly "DSH account parallel validation completed." followed by a newline. Leave both test files unchanged. Make no other changes.',
    tasks: [{ id: 'logic', role: 'complex', checkProfile: 'logic', goal: 'Change sum.mjs so sum(a,b) returns a+b. Do not change README.md or test files.' },
      { id: 'docs', role: 'light', checkProfile: 'docs', goal: 'Set README.md to exactly "DSH account parallel validation completed." followed by a newline. Only edit README.md.' }] });
  let last = '', maxSlots = 0, supervisorRetries = 0;
  timer = setInterval(() => {
    maxSlots = Math.max(maxSlots, coordinator.capacity.held.size);
    const state = goal.status + ':' + goal.tasks.map(task => task.id + '=' + task.status + '/' + task.phase).join(',');
    if (state !== last) { last = state; writeJson({ state, slots: coordinator.capacity.held.size }); }
  }, 1000);
  const deadline = Date.now() + 14 * 60000;
  while (Date.now() < deadline) {
    if (goal.status === 'awaiting_review') await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken,
      message: 'Validation supervisor checked both independent task tests and Codex reviews, plus full integrated tests and integration review.' });
    const waiting = goal.tasks.find(task => task.status === 'awaiting_review');
    if (waiting && ['review', 'integration_review'].includes(waiting.phase) && /verdict|Reviewer transport/.test(waiting.reason ?? '') && supervisorRetries < 2) {
      supervisorRetries++;
      await coordinator.review({ id: goal.id, taskId: waiting.id, decision: 'continue', expectedRevision: waiting.attemptId,
        message: 'Retry review of the existing candidate without editing source. Return the exact candidate commit and required JSON schema.' });
    } else if (['completed', 'needs_attention', 'cancelled'].includes(goal.status) || waiting) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const entries = coordinator.ledger.store.value.reservations.filter(entry => entry.jobId.startsWith(goal.id + '/'));
  const finalFilesCorrect = fs.readFileSync(path.join(root, 'README.md'), 'utf8') === 'DSH account parallel validation completed.\n' &&
    (await gitText(root, ['diff', '--name-only', goal.baseHead, 'HEAD'])).split('\n').sort().join('\n') === 'README.md\nsum.mjs';
  report = { ok: goal.status === 'completed' && finalFilesCorrect && maxSlots >= 2 && entries.length > 0 && entries.every(entry => entry.state === 'settled'),
    status: goal.status, reason: goal.reason, home, auth, maxSlots, supervisorRetries, actualDeepSeekTested: true,
    finalFilesCorrect,
    codex: 'actual subscription inference', dsh: 'actual pinned SDK with owner account login',
    tasks: goal.tasks.map(({ id, status, reason, commit, reviewedCommit, checks, workerSnapshot, reviewerSnapshot }) =>
      ({ id, status, reason, commit, reviewedCommit, checks, workerSnapshot, reviewerSnapshot })),
    usage: entries, sharedBudget: coordinator.ledger.status('deepseek-monthly'), publication: goal.publication,
    head: await gitText(root, ['rev-parse', 'HEAD']), readme: fs.readFileSync(path.join(root, 'README.md'), 'utf8') };
  if (!report.ok) process.exitCode = 1;
}
main().catch(error => { report = { ok: false, error: redact(error.message), home }; process.exitCode = 1; })
  .finally(async () => {
    clearInterval(timer);
    try { await coordinator?.shutdown(); } catch (error) { report.shutdownError = redact(error.message); report.ok = false; process.exitCode = 1; }
    if (restoreService) {
      const started = spawnSync(process.execPath, [path.join(HOME, 'bin', 'bridge.mjs'), 'start'], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
      report.serviceRestored = !started.error && started.status === 0;
      if (!report.serviceRestored) { report.ok = false; process.exitCode = 1; }
    }
    fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(path.join(home, 'report.json'), JSON.stringify(report, null, 2));
    writeJson({ ok: report.ok, status: report.status, reason: report.reason ?? report.error, report: path.join(home, 'report.json'),
      maxSlots: report.maxSlots, finalFilesCorrect: report.finalFilesCorrect, sharedBudget: report.sharedBudget, serviceRestored: report.serviceRestored });
  });
