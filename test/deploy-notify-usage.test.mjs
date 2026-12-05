import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { git } from '../src/core/workspaces.mjs';
import { normalizeDeploy, runDeploy, cleanChildEnv, booleanView } from '../src/deploy.mjs';
import { DeployLog, waitForDeploy } from '../src/deploy-log.mjs';
import { createNotifier, notifyBody, BRIDGE_VERSION } from '../src/notify.mjs';
import { UsageLog, normalizeUsage, summarizeAttempts } from '../src/usage.mjs';
import { loadConfig } from '../src/config.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { removeTempDir } from './tmp.mjs';

function temp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => removeTempDir(dir));
  return dir;
}
async function repo(t) {
  const home = temp(t, 'bridge-deploy-');
  const root = path.join(home, 'app');
  fs.mkdirSync(root);
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(root, '.gitignore'), '.env\n*.db\n*.db-wal\n*.db-shm\n');
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'base']);
  const base = (await git(root, ['rev-parse', 'HEAD'])).output.trim();
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 2;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'candidate']);
  const target = (await git(root, ['rev-parse', 'HEAD'])).output.trim();
  await git(root, ['reset', '--hard', base]);
  const db = path.join(root, 'app.db');
  const writer = new DatabaseSync(db);
  writer.exec('CREATE TABLE cost_events (amount INTEGER)');
  writer.exec('INSERT INTO cost_events VALUES (5)');
  writer.exec('PRAGMA user_version = 4');
  writer.close();
  fs.writeFileSync(path.join(root, '.env'), 'sk-fixturedeploysecret000111222\n');
  const project = {
    root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false },
    deploy: normalizeDeploy({
      backup: { files: ['.env', 'app.db', 'app.db-wal', 'app.db-shm'], destination: path.join(home, 'bak', '{project}-{date}') },
      branch: 'main', ffOnly: true, preChecks: true,
      restart: { unsetEnv: ['GENAI_ENV_FILE'], commands: [] },
      verify: { timeoutMs: 2000, retries: 2, http: [], sqlite: [
        { file: 'app.db', query: 'SELECT SUM(amount) FROM cost_events' },
        { file: 'app.db', query: 'PRAGMA user_version' }
      ] },
      rollback: true
    }, 'genai-studio')
  };
  return { home, root, project, base, target };
}
function listen(t, handler) {
  const server = http.createServer(handler);
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      t.after(() => new Promise(done => server.close(done)));
      resolve({ server, port, url: path => 'http://127.0.0.1:' + port + path });
    });
  });
}

test('deploy refuses a dirty tree, a non-fast-forward, and an unfinished plan', async t => {
  const { root, project, target } = await repo(t);
  fs.writeFileSync(path.join(root, 'dirty.txt'), 'x');
  await assert.rejects(runDeploy({ project, projectId: 'genai-studio', ref: target }), /dirty/);
  fs.rmSync(path.join(root, 'dirty.txt'));
  await git(root, ['commit', '--allow-empty', '-m', 'diverge']);
  await assert.rejects(runDeploy({ project, projectId: 'genai-studio', ref: target }), /fast-forward/);
  await assert.rejects(runDeploy({ project, projectId: 'genai-studio', plan: { status: 'running', integration: { commit: target, reviewedCommit: target } }, ref: target }), /completed/);
});

test('dry-run does not copy or move HEAD, and a real deploy keeps secrets out of the record', async t => {
  const { home, root, project, base, target } = await repo(t);
  const marker = path.join(home, 'env.json');
  const previous = process.env.GENAI_ENV_FILE;
  const secret = process.env.BRIDGE_SECRET_MARKER;
  process.env.GENAI_ENV_FILE = path.join(root, '.env');
  process.env.BRIDGE_SECRET_MARKER = 'sk-parentsecretshouldnotpass000';
  t.after(() => {
    if (previous === undefined) delete process.env.GENAI_ENV_FILE; else process.env.GENAI_ENV_FILE = previous;
    if (secret === undefined) delete process.env.BRIDGE_SECRET_MARKER; else process.env.BRIDGE_SECRET_MARKER = secret;
  });
  project.deploy.restart.commands = [{ command: '$node', args: ['-e', 'require("fs").writeFileSync(process.argv[1], JSON.stringify({genai:process.env.GENAI_ENV_FILE||null,marker:process.env.BRIDGE_SECRET_MARKER||null}))', marker] }];
  const endpoint = await listen(t, (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, keys: [
    { name: 'OPENAI_API_KEY', set: true, last4: 'SHOULD_NOT_LEAK', value: 'sk-secretvalue' },
    { name: 'ANTHROPIC_API_KEY', set: true, value: 'sk-othervalue' }
  ] })); });
  project.deploy.verify.http = [
    { url: endpoint.url('/api/health'), expectStatus: 200 },
    { url: endpoint.url('/'), expectStatus: 200 },
    { url: endpoint.url('/api/settings/secrets'), expectStatus: 200, jsonPath: 'keys',
      expect: { match: 'name', names: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'], field: 'set', equals: true } }
  ];
  const preview = await runDeploy({ project, projectId: 'genai-studio', ref: target, dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal((await git(root, ['rev-parse', 'HEAD'])).output.trim(), base);
  assert.equal(fs.existsSync(path.join(home, 'bak')), false);
  const record = await runDeploy({ project, projectId: 'genai-studio', ref: target });
  assert.equal(record.ok, true, JSON.stringify(record));
  assert.equal(record.prevHead, base);
  assert.equal(record.newHead, target);
  assert.equal((await git(root, ['rev-parse', 'HEAD'])).output.trim(), target);
  const dumped = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(dumped.genai, null);
  assert.equal(dumped.marker, null);
  const text = JSON.stringify(record);
  assert.equal(text.includes('sk-fixturedeploysecret'), false);
  assert.equal(text.includes('SHOULD_NOT_LEAK'), false);
  assert.equal(text.includes('sk-secretvalue'), false);
  assert.deepEqual(record.verify[2].booleans, [{ name: 'OPENAI_API_KEY', set: true }, { name: 'ANTHROPIC_API_KEY', set: true }]);
  assert.equal(record.sqlite[0].before, 5);
  assert.equal(record.sqlite[0].after, 5);
  assert.equal(record.sqlite[1].before, 4);
  const copied = fs.readFileSync(path.join(record.backupPath, '.env'), 'utf8');
  assert.equal(copied, 'sk-fixturedeploysecret000111222\n');
  assert.equal(record.rolledBack, false);
});

test('a failed verify resets HEAD, restores the database, and restarts again', async t => {
  const { home, root, project, base, target } = await repo(t);
  const marker = path.join(home, 'restarts.txt');
  fs.writeFileSync(marker, '0');
  project.deploy.restart.commands = [{ command: '$node', args: ['-e', 'const fs=require("fs"); const n=Number(fs.readFileSync(process.argv[1],"utf8"))+1; fs.writeFileSync(process.argv[1], String(n)); if (n===1) { const {DatabaseSync}=require("node:sqlite"); const db=new DatabaseSync(process.argv[2]); db.exec("UPDATE cost_events SET amount=9"); db.close(); }', marker, path.join(root, 'app.db')] }];
  let calls = 0;
  const endpoint = await listen(t, (_req, res) => {
    calls++;
    res.writeHead(calls < 3 ? 500 : 200);
    res.end('no');
  });
  project.deploy.verify.http = [{ url: endpoint.url('/api/health'), expectStatus: 200 }];
  // A database restore now requires a confirmed stop (audit #9).
  project.deploy.restart.stopCommands = [{ command: '$node', args: ['-e', 'process.exit(0)'] }];
  const record = await runDeploy({ project, projectId: 'genai-studio', ref: target });
  assert.equal(record.ok, false);
  assert.equal(record.rolledBack, true);
  assert.equal(record.rollbackVerify.ok, true);
  assert.equal((await git(root, ['rev-parse', 'HEAD'])).output.trim(), base);
  const db = new DatabaseSync(path.join(root, 'app.db'), { readOnly: true });
  assert.equal(db.prepare('SELECT SUM(amount) AS s FROM cost_events').get().s, 5);
  db.close();
  assert.equal(fs.readFileSync(marker, 'utf8'), '2');
});

test('boolean views keep only booleans and deploy config rejects shell strings', () => {
  const view = booleanView([{ name: 'OPENAI_API_KEY', set: true, last4: 'abcd', value: 'sk-hidden' }], { names: ['OPENAI_API_KEY'], field: 'set', equals: true });
  assert.deepEqual(view.booleans, [{ name: 'OPENAI_API_KEY', set: true }]);
  assert.equal(JSON.stringify(view).includes('sk-hidden'), false);
  const env = cleanChildEnv({ PATH: '/usr/bin', GENAI_ENV_FILE: 'x', BRIDGE_SECRET_MARKER: 'sk-no' }, { unsetEnv: ['GENAI_ENV_FILE'] });
  assert.equal(env.GENAI_ENV_FILE, undefined);
  assert.equal(env.BRIDGE_SECRET_MARKER, undefined);
  assert.equal(env.PATH, '/usr/bin');
  assert.throws(() => normalizeDeploy({ backup: { files: ['.env'], destination: 'bak' }, branch: 'main', ffOnly: false, restart: { commands: [{ command: 'sh', args: ['-c', 'echo hi'] }] } }, 'demo'), /ffOnly/);
});

test('webhook posts the documented body, hides the key, debounces, and dead-letters', async t => {
  const home = temp(t, 'bridge-notify-');
  const seen = [];
  let fail = true;
  const endpoint = await listen(t, (req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      seen.push({ header: req.headers.authorization, body });
      res.writeHead(fail ? 500 : 204);
      res.end();
    });
  });
  fs.writeFileSync(path.join(home, 'key.txt'), 'super-secret-notify-key\n');
  const config = { home, notify: { webhook: { url: endpoint.url('/hook'), keyFile: path.join(home, 'key.txt'), events: ['plan_completed'] } } };
  const logs = [];
  const original = console.warn;
  console.warn = (...args) => logs.push(args.join(' '));
  t.after(() => { console.warn = original; });
  const notifier = createNotifier(loadConfigShape(config), { delays: [0, 0, 0], debounceMs: 10000 });
  const body = notifyBody({ event: 'plan_completed', planId: 'plan-1', project: 'genai-studio', status: 'completed', at: 100 });
  const failed = await notifier.emit(body, { wait: true });
  assert.equal(failed.ok, false);
  const letter = fs.readFileSync(path.join(home, '.bridge', 'notify-failed.jsonl'), 'utf8');
  assert.equal(letter.includes('super-secret-notify-key'), false);
  assert.equal(logs.join('').includes('super-secret-notify-key'), false);
  fail = false;
  const ok = await notifier.test();
  assert.equal(ok.ok, true);
  const posted = JSON.parse(seen.at(-1).body);
  assert.equal(seen.at(-1).header, 'Bearer super-secret-notify-key');
  assert.deepEqual(Object.keys(posted).sort(), ['at', 'bridgeVersion', 'event', 'planId', 'project', 'reason', 'status', 'taskId']);
  assert.equal(posted.event, 'notify_test');
  assert.equal(posted.bridgeVersion, BRIDGE_VERSION);
  assert.equal(posted.planId, null);
  const again = await notifier.emit(body, { wait: true });
  assert.equal(again.debounced, true);
});

function loadConfigShape(config) {
  config.notify.webhook = { ...config.notify.webhook, keyHeader: 'Authorization', keyPrefix: 'Bearer ', events: config.notify.webhook.events };
  return config;
}

test('usage keeps unknown numbers null and filters the report', t => {
  assert.equal(normalizeUsage({}), null);
  assert.deepEqual(normalizeUsage({ input_tokens: 3, total_cost_usd: 0.25 }), { inputTokens: 3, outputTokens: null, cachedTokens: null, cost: 0.25 });
  assert.equal(normalizeUsage({ prompt_tokens: 'many' }), null);
  const home = temp(t, 'bridge-usage-');
  const log = new UsageLog(path.join(home, '.bridge', 'usage.jsonl'));
  log.append({ at: Date.parse('2026-11-01T00:00:00Z'), planId: 'old', project: 'genai-studio', taskId: 'work', harness: 'claude-code', model: 'sonnet', wallMs: 5,
    inputTokens: null, outputTokens: null, cachedTokens: null, cost: null });
  log.append({ at: Date.parse('2026-11-16T00:00:00Z'), planId: 'new', project: 'genai-studio', taskId: 'work', harness: 'codex-main', model: null, wallMs: 10,
    inputTokens: 4, outputTokens: 6, cachedTokens: 1, cost: null });
  log.append({ at: Date.parse('2026-11-16T01:00:00Z'), planId: 'new', project: 'other', taskId: 'work', harness: 'dsh-sdk', model: 'deepseek-flash', wallMs: 2,
    inputTokens: null, outputTokens: null, cachedTokens: null, cost: null });
  const report = log.report({ since: '2026-11-16', project: 'genai-studio' });
  assert.equal(report.plans.length, 1);
  assert.equal(report.plans[0].planId, 'new');
  assert.equal(report.plans[0].inputTokens, 4);
  assert.equal(report.plans[0].outputTokens, 6);
  assert.equal(report.plans[0].cachedTokens, 1);
  assert.equal(report.plans[0].cost, null);
  assert.deepEqual(summarizeAttempts([{ wallMs: 1, inputTokens: null, outputTokens: null, cachedTokens: null, cost: null }]).inputTokens, null);
});

test('plan status includes usage and deploy history without dropping an old plan file', async t => {
  const home = temp(t, 'bridge-plan-usage-');
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 2, limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 },
    projects: { demo: { root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false } } } }));
  const loaded = loadConfig(home);
  const registry = { config: { budgetPools: {} }, route: () => 'codex', worker: id => ({ id }), resolve: async () => ({}) };
  fs.mkdirSync(path.join(home, '.bridge'));
  fs.writeFileSync(path.join(home, '.bridge', 'plans.json'), JSON.stringify({ version: 1, goals: [{ id: 'legacy', project: 'demo', status: 'completed', tasks: [] }] }));
  const coordinator = new Coordinator(loaded, registry);
  t.after(() => coordinator.shutdown());
  assert.equal(coordinator.get('legacy').status, 'completed');
  const log = coordinator.usageLog;
  log.append({ at: 10, planId: 'legacy', project: 'demo', taskId: 'work', harness: 'claude-code', model: 'sonnet', wallMs: 8,
    inputTokens: 2, outputTokens: null, cachedTokens: null, cost: null });
  const view = coordinator.snapshot('legacy');
  assert.equal(view.usage.inputTokens, 2);
  assert.equal(view.usage.outputTokens, null);
  await assert.rejects(coordinator.deploy({ id: 'legacy' }), /completed|not configured|reviewed/);
});

test('deploy returns immediately, locks the project, and persists a project deploy', async t => {
  const home = temp(t, 'bridge-async-deploy-');
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 2, limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 },
    projects: { demo: { root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false },
      deploy: { backup: { files: ['.env'], destination: 'bak/{project}-{date}' }, branch: 'main', ffOnly: true, restart: { commands: [], unsetEnv: ['GENAI_ENV_FILE'] }, rollback: true } } } }));
  const loaded = loadConfig(home);
  const events = [];
  const registry = { config: { budgetPools: {} }, route: () => 'codex', worker: id => ({ id }), resolve: async () => ({}) };
  const coordinator = new Coordinator(loaded, registry, { notifier: { observe(_goal, type) { events.push(type); } } });
  t.after(() => coordinator.shutdown());
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  coordinator.deployRunner = () => gate;
  const goal = { id: 'done', project: 'demo', status: 'completed', integration: { commit: 'abc1234', reviewedCommit: 'abc1234' }, tasks: [], events: [] };
  coordinator.store.value.goals.push(goal);
  const started = await coordinator.deploy({ id: 'done' });
  assert.equal(started.status, 'running');
  assert.equal(coordinator.deployStatus().deployId, started.deployId);
  await assert.rejects(coordinator.deploy({ project: 'demo', ref: 'abc1234' }), /already running/);
  release({ ok: true, prevHead: 'a', newHead: 'abc1234', backupPath: path.join(home, 'bak'), dryRun: false, verify: [], rolledBack: false });
  const done = await waitForDeploy(() => coordinator.deployStatus(started.deployId), { timeoutMs: 2000, intervalMs: 10 });
  assert.equal(done.status, 'succeeded');
  assert.equal(done.planId, 'done');
  assert.equal(goal.deploy.deployId, started.deployId);
  assert.equal(events.includes('deploy_succeeded'), true);
  const lines = fs.readFileSync(path.join(home, '.bridge', 'deploys.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.at(-1).status, 'succeeded');
  assert.equal(JSON.stringify(lines).includes('GENAI_ENV_FILE'), false);
  coordinator.deployRunner = async () => ({ ok: false, dryRun: false, reason: 'Commit is not a fast-forward of the live branch' });
  const again = await coordinator.deploy({ project: 'demo', ref: 'fff0001' });
  const failed = await waitForDeploy(() => coordinator.deployStatus(again.deployId), { timeoutMs: 2000, intervalMs: 10 });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.planId, null);
  assert.equal(events.includes('deploy_failed'), true);
});

test('a deploy left running does not keep the lock after restart', t => {
  const home = temp(t, 'bridge-deploy-restart-');
  const file = path.join(home, '.bridge', 'deploys.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ deployId: 'd1', project: 'demo', status: 'running', at: 1 }) + '\n');
  const log = new DeployLog(file);
  assert.equal(log.get('d1').status, 'interrupted');
  assert.equal(log.running.size, 0);
  assert.equal(log.start({ deployId: 'd2', project: 'demo', at: 2 }).status, 'running');
});

test('deploy --wait stops when the record leaves running', async () => {
  let n = 0;
  const done = await waitForDeploy(async () => ({ status: ++n < 3 ? 'running' : 'succeeded', ok: true }), { timeoutMs: 2000, intervalMs: 0 });
  assert.equal(done.status, 'succeeded');
  await assert.rejects(waitForDeploy(async () => ({ status: 'running' }), { timeoutMs: 0, intervalMs: 0 }), /timed out/);
});
