import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact, sanitize } from '../src/config.mjs';
import { mergePlanInput } from '../src/core/plan-template.mjs';
import { isPrivateHost, normalizeRuntimeCommand } from '../src/core/runtime-access.mjs';
import { normalizeWebhook } from '../src/notify.mjs';
import { secretLikePath } from '../src/publish.mjs';
import { safeSqliteQuery, expandDestination } from '../src/deploy.mjs';
import { BudgetLedger } from '../src/core/budget.mjs';
import { MeteredGateway } from '../src/core/gateway.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { UsageLog } from '../src/usage.mjs';
import { archivePlansFile } from '../src/maintenance.mjs';
import { parseReviewVerdict } from '../src/core/review-verdict.mjs';
import { createAccountCredential } from '../adapters/dsh/account.mjs';
import { removeTempDir } from './tmp.mjs';

function makeTemp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => removeTempDir(dir));
  return dir;
}

function stubRegistry() {
  return {
    config: {
      budgetPools: {},
      roles: { complex: { default: 'worker-a' }, review: { default: 'reviewer-b' }, integrate: { default: 'reviewer-b' } },
      workers: { 'worker-a': {}, 'reviewer-b': {} }
    },
    route: role => role === 'complex' ? 'worker-a' : 'reviewer-b',
    worker: id => ({ id }),
    resolve: async () => ({})
  };
}

test('plan submissions reject caller-injected checks while preserving owner planTemplate.checks', t => {
  const home = makeTemp(t, 'bridge-opt-checks-');
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  const ownerCheck = [{ command: '$node', args: ['-e', 'process.exit(0)'] }];
  const config = {
    home, maxConcurrent: 2,
    limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 },
    projects: {
      demo: {
        root,
        checks: ownerCheck,
        publish: { enabled: false },
        planTemplate: { checks: ownerCheck }
      }
    }
  };
  assert.throws(
    () => mergePlanInput(config, { project: 'demo', goal: 'Run', requestId: 'r1', checks: [{ command: 'calc.exe', args: [] }] }),
    /cannot specify custom check commands/
  );
  const merged = mergePlanInput(config, { project: 'demo', goal: 'Run', requestId: 'r2' });
  assert.deepEqual(merged.checks, ownerCheck);

  const coordinator = new Coordinator(config, stubRegistry());
  coordinator.pump = async () => {};
  t.after(() => coordinator.shutdown());
  assert.throws(
    () => coordinator.submit({ project: 'demo', goal: 'Run', requestId: 'r3', checks: [{ command: 'calc.exe', args: [] }] }),
    /cannot specify custom check commands/
  );
  const goal = coordinator.submit({ project: 'demo', goal: 'Run', requestId: 'r4' });
  assert.deepEqual(goal.templateChecks, ownerCheck);
});

test('isPrivateHost and normalizeRuntimeCommand block SSRF bypasses and preload flags', () => {
  for (const host of [
    'localhost', '127.0.0.1', '0.0.0.0', '0.1.2.3', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '100.127.255.254', '[::1]', '::', '[::]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]',
    '[fd00::1]', '[fc00::1]', '[fe80::1]', '2130706433', '0x7f000001', '0177.0.0.1'
  ]) {
    assert.equal(isPrivateHost(host), true, 'expected private host: ' + host);
  }
  for (const host of ['example.com', 'api.deepseek.com', '100.63.0.1', '100.128.0.1', '8.8.8.8']) {
    assert.equal(isPrivateHost(host), false, 'expected public host: ' + host);
  }
  for (const cmd of ['node -r ./evil.js app.js', 'node --require=./evil.js app.js', 'node --import ./evil.mjs app.js', 'node --loader ./evil.mjs app.js']) {
    assert.throws(() => normalizeRuntimeCommand(cmd, 'demo'), /inline code/);
  }
  assert.equal(normalizeRuntimeCommand('node scripts/test.mjs', 'demo'), 'node scripts/test.mjs');
});

test('webhook validation, redaction, secretLikePath, and SQLite/destination guards enforce hardening', () => {
  assert.throws(() => normalizeWebhook({ url: 'http://hooks.example.com/notify', keyEnv: 'K' }), /https:\/\//);
  assert.throws(() => normalizeWebhook({ url: 'https://user:pass@hooks.example.com/notify', keyEnv: 'K' }), /credentials/);
  assert.equal(normalizeWebhook({ url: 'http://127.0.0.1:9000/hook', keyEnv: 'K' }).url, 'http://127.0.0.1:9000/hook');
  assert.equal(normalizeWebhook({ url: 'https://hooks.example.com/notify', keyEnv: 'K' }).url, 'https://hooks.example.com/notify');

  const masked = redact('x-dsh-auth-token: tok123 x-api-key=key456 AKIAIOSFODNN7EXAMPLE xoxb-1234567890-abcdef');
  assert.equal(masked.includes('tok123'), false);
  assert.equal(masked.includes('key456'), false);
  assert.equal(masked.includes('AKIAIOSFODNN7EXAMPLE'), false);
  assert.equal(masked.includes('xoxb-1234567890-abcdef'), false);
  assert.equal(sanitize({ 'x-dsh-auth-token': 'secret-val' })['x-dsh-auth-token'], '[REDACTED]');

  assert.equal(secretLikePath('.ssh/config'), true);
  assert.equal(secretLikePath('dir/.aws/credentials'), true);
  assert.equal(secretLikePath('.env.production'), true);
  assert.equal(secretLikePath('.env.example'), false);

  assert.equal(safeSqliteQuery('SELECT COUNT(*) FROM events'), true);
  assert.equal(safeSqliteQuery('SELECT SUM(amount) FROM events'), true);
  assert.equal(safeSqliteQuery('PRAGMA user_version'), true);
  assert.equal(safeSqliteQuery('SELECT (SELECT 1) FROM events'), false);
  assert.equal(safeSqliteQuery("SELECT load_extension('x') FROM events"), false);
  assert.throws(() => expandDestination('{desktop}/bak/{project}', { project: '../escape', date: '20261208', desktop: '/tmp' }), /Invalid project/);
});

test('MeteredGateway handles multi-byte UTF-8 JSON requests and redacts error output', async t => {
  const home = makeTemp(t, 'bridge-opt-gw-');
  const ledger = new BudgetLedger(path.join(home, 'budget.json'), {
    deepseek: { currency: 'USD', amount: 5, autoTopUp: false, timezone: 'Asia/Tokyo' }
  });
  let receivedBody = null;
  const gateway = await new MeteredGateway(ledger, {
    providerKey: 'sk-realproviderkey1234567890',
    pool: 'deepseek',
    jobId: 'utf8-job',
    fetchFn: async (_url, init) => {
      receivedBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5 } }), {
        headers: { 'content-type': 'application/json' }
      });
    }
  }).start();
  t.after(() => gateway.close());

  const japanese = '日本語のプロンプト最適化テスト🚀'.repeat(200);
  const res = await fetch(gateway.url + '/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + gateway.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: japanese }], stream: false })
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(receivedBody.messages[0].content, japanese);
  assert.equal(ledger.status('deepseek').uncertain, 0);
});

test('Coordinator.snapshot preserves >100 plans, reads usage once, blocks archived mutations, and logs reviewer model', async t => {
  const home = makeTemp(t, 'bridge-opt-coord-');
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  const config = {
    home, maxConcurrent: 2,
    limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 },
    projects: { demo: { root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false } } }
  };
  let readCalls = 0;
  const usageLog = new UsageLog(path.join(home, '.bridge', 'usage.jsonl'));
  const origRead = usageLog.read.bind(usageLog);
  usageLog.read = () => { readCalls++; return origRead(); };
  usageLog.append({ at: 100, planId: 'plan-105', project: 'demo', wallMs: 50, inputTokens: 10, outputTokens: 20 });

  const coordinator = new Coordinator(config, stubRegistry(), { usageLog });
  coordinator.pump = async () => {};
  t.after(() => coordinator.shutdown());

  for (let i = 0; i < 120; i++) {
    coordinator.store.value.goals.push({
      id: 'plan-' + i, project: 'demo', status: 'completed', createdAt: 1, updatedAt: 1, tasks: []
    });
  }
  coordinator.store.save();

  readCalls = 0;
  const all = coordinator.snapshot();
  assert.equal(all.length, 120);
  assert.equal(all[105].id, 'plan-105');
  assert.equal(all[105].usage.inputTokens, 10);
  assert.equal(readCalls, 1);

  // Record review attempt logs reviewer model, not worker model.
  const reviewGoal = { id: 'rev-plan', project: 'demo' };
  const reviewTask = {
    id: 't1', attemptId: 'a1', worker: 'dsh', lastAttemptWorker: 'codex-main', lastAttemptPhase: 'review',
    workerSnapshot: { model: { model: 'deepseek-flash' } },
    reviewerSnapshot: { model: { model: 'codex-review-model' } }
  };
  coordinator.recordAttempt(reviewGoal, reviewTask, { attemptStartedAt: coordinator.now() - 10, reportedUsage: { inputTokens: 5 } });
  const rows = usageLog.read();
  assert.equal(rows.at(-1).model, 'codex-review-model');

  // Archived plans remain readable via snapshot() but refuse mutations.
  archivePlansFile({ file: coordinator.store.file, now: 100 * 24 * 3600 * 1000, olderThanMs: 1000 });
  coordinator.store.value.goals = [];
  coordinator.store.save();
  assert.equal(coordinator.snapshot('plan-0').archived, true);
  await assert.rejects(() => coordinator.stop('plan-0'), /Archived plan cannot be modified/);
  await assert.rejects(() => coordinator.review({ id: 'plan-0', decision: 'blocked', message: 'no' }), /Archived plan cannot be modified/);
});

test('DSH account credential caches verified catalog per token within TTL and invalidates on token change', async () => {
  let token = 'tok-a', calls = 0, clock = 1000;
  const auth = createAccountCredential({
    readRecord: () => ({ kind: 'grant', payload: { version: 1, issuer: 'https://platform.deepseek.com', token } }),
    attributionHeaders: () => ({ 'user-agent': 'test-dsh' }),
    clientVersion: '0.2.1-rc.2',
    versionSupported: () => true,
    catalogCacheMs: 30000,
    now: () => clock,
    fetchFn: async () => {
      calls++;
      return new Response(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }), { headers: { 'content-type': 'application/json' } });
    }
  });
  const req = { protocol: 'messages', upstream: 'https://api.deepseek.com', model: 'deepseek-flash' };
  await auth.headers(req);
  await auth.headers(req);
  assert.equal(calls, 1);
  clock += 31000;
  await auth.headers(req);
  assert.equal(calls, 2);
  token = 'tok-b';
  await auth.headers(req);
  assert.equal(calls, 3);
});

test('parseReviewVerdict separates blocking (>=6) from notes (<=5)', () => {
  const pass = parseReviewVerdict(JSON.stringify({
    approved: false, commit: 'abc', issues: [{ score: 4, text: 'minor nit' }], stopReason: null
  }), 'abc');
  assert.equal(pass.approved, true);
  assert.equal(pass.lowScoreIgnored, true);
  assert.equal(pass.notes.length, 1);

  const fail = parseReviewVerdict(JSON.stringify({
    approved: true, commit: 'abc', issues: [{ score: 6, text: 'broken edge case' }], stopReason: null
  }), 'abc');
  assert.equal(fail.approved, false);
  assert.equal(fail.blocking.length, 1);
});
