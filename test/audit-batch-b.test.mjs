import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { git } from '../src/core/workspaces.mjs';
import { normalizeDeploy, runDeploy } from '../src/deploy.mjs';
import { loadConfig } from '../src/config.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { waitForDeploy } from '../src/deploy-log.mjs';
import { removeTempDir } from './tmp.mjs';

const head = async root => (await git(root, ['rev-parse', 'HEAD'])).output.trim();
const amount = file => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT SUM(amount) AS s FROM cost_events').get().s; } finally { db.close(); }
};

async function fixture(t, { restart = {}, files = ['app.db', 'app.db-wal', 'app.db-shm'] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-batch-b-'));
  t.after(() => removeTempDir(home));
  const root = path.join(home, 'app');
  fs.mkdirSync(root);
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(root, '.gitignore'), '*.db\n*.db-wal\n*.db-shm\n*.db-journal\n*.bridge-restore\n');
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'base']);
  const base = await head(root);
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 2;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'merged plan']);
  const target = await head(root);
  const dbFile = path.join(root, 'app.db');
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE cost_events (amount INTEGER)');
  db.exec('INSERT INTO cost_events VALUES (5)');
  db.close();
  const project = { root, checks: [], publish: { enabled: false }, deploy: normalizeDeploy({
    backup: { files, destination: path.join(home, 'bak') }, branch: 'main', ffOnly: true, preChecks: true,
    restart: { commands: [], ...restart }, verify: { timeoutMs: 500, retries: 1, http: [], sqlite: [] }, rollback: true
  }, 'demo') };
  const plan = { id: 'plan', status: 'completed', baseHead: base, integration: { commit: target, reviewedCommit: target } };
  return { home, root, dbFile, project, plan, base, target };
}

test('#2 a pre-check failure leaves the live database and app alone', async t => {
  const { root, dbFile, project, plan, base } = await fixture(t, { restart: { commands: [{ command: 'restart', args: [] }] } });
  const calls = [];
  const record = await runDeploy({ project, projectId: 'demo', plan,
    check: async () => {
      const db = new DatabaseSync(dbFile);
      db.exec('UPDATE cost_events SET amount = 7');
      db.close();
      return { ok: false };
    },
    restartCommand: async spec => { calls.push(spec.command); return { ok: true, code: 0 }; } });
  assert.equal(record.rolledBack, true, JSON.stringify(record));
  assert.equal(amount(dbFile), 7);
  assert.equal(record.dbRestore.needed, false);
  assert.deepEqual(calls, []);
  assert.equal(await head(root), base);
});

test('#2 rollback stops the app, then restores DB, WAL and SHM as a set before restarting', async t => {
  const { dbFile, project, plan } = await fixture(t, { restart: {
    stopCommands: [{ command: 'stop', args: [] }], commands: [{ command: 'start', args: [] }]
  } });
  fs.writeFileSync(dbFile + '-wal', 'backup-wal');
  fs.writeFileSync(dbFile + '-shm', 'backup-shm');
  const backupDb = fs.readFileSync(dbFile);
  const order = [];
  let starts = 0;
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: true }),
    querySqlite: async () => 0,
    restartCommand: async spec => {
      order.push(spec.command);
      if (spec.command === 'start' && ++starts === 1) {
        fs.writeFileSync(dbFile, 'bad-db');
        fs.writeFileSync(dbFile + '-wal', 'bad-wal');
        fs.writeFileSync(dbFile + '-shm', 'bad-shm');
        return { ok: false, code: 1 };
      }
      if (spec.command === 'start') {
        assert.deepEqual(fs.readFileSync(dbFile), backupDb);
        assert.equal(fs.readFileSync(dbFile + '-wal', 'utf8'), 'backup-wal');
        assert.equal(fs.readFileSync(dbFile + '-shm', 'utf8'), 'backup-shm');
      }
      return { ok: true, code: 0 };
    } });
  assert.deepEqual(order, ['start', 'stop', 'start']);
  assert.equal(record.rolledBack, true, JSON.stringify(record));
  assert.equal(record.dbRestore.restored, true);
  assert.equal(fs.readFileSync(path.join(record.dbRestore.preservedPath, 'app.db-wal'), 'utf8'), 'bad-wal');
  assert.equal(fs.existsSync(dbFile + '.bridge-restore'), false);
});

test('#2 a WAL created after the backup is removed so it cannot mix with the restored DB', async t => {
  const { dbFile, project, plan } = await fixture(t, { restart: {
    stopCommands: [{ command: 'stop', args: [] }], commands: [{ command: 'start', args: [] }]
  } });
  let starts = 0;
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: true }),
    restartCommand: async spec => {
      if (spec.command === 'start' && ++starts === 1) {
        fs.writeFileSync(dbFile + '-wal', 'new-wal');
        fs.writeFileSync(dbFile + '-shm', 'new-shm');
        return { ok: false, code: 1 };
      }
      return { ok: true, code: 0 };
    } });
  assert.equal(record.dbRestore.restored, true, JSON.stringify(record));
  assert.equal(fs.existsSync(dbFile + '-wal'), false);
  assert.equal(fs.existsSync(dbFile + '-shm'), false);
  assert.equal(amount(dbFile), 5);
});

test('#2 without a stop command an in-use database is not overwritten or reported as rolled back', async t => {
  const { dbFile, project, plan, root, base } = await fixture(t, { restart: { commands: [{ command: 'start', args: [] }] } });
  let starts = 0;
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: true }),
    restartCommand: async () => {
      if (++starts === 1) { fs.writeFileSync(dbFile + '-wal', 'live-wal'); return { ok: false, code: 1 }; }
      return { ok: true, code: 0 };
    } });
  assert.equal(record.rolledBack, false);
  assert.match(record.rollbackError, /stopCommands/);
  assert.equal(fs.readFileSync(dbFile + '-wal', 'utf8'), 'live-wal');
  assert.equal(await head(root), base);
});

test('#2 a failed stop command blocks the database restore', async t => {
  const { dbFile, project, plan } = await fixture(t, { restart: {
    stopCommands: [{ command: 'stop', args: [] }], commands: [{ command: 'start', args: [] }]
  } });
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: true }),
    restartCommand: async spec => {
      if (spec.command === 'stop') return { ok: false, code: 1 };
      fs.writeFileSync(dbFile, 'current-db');
      return { ok: false, code: 1 };
    } });
  assert.equal(record.rolledBack, false);
  assert.equal(record.dbRestore.restored, false);
  assert.equal(fs.readFileSync(dbFile, 'utf8'), 'current-db');
});

test('#5 rollback of an already merged plan returns to baseHead', async t => {
  const { root, project, plan, base, target } = await fixture(t);
  assert.equal(await head(root), target);
  const record = await runDeploy({ project, projectId: 'demo', plan, check: async () => ({ ok: false }) });
  assert.equal(record.prevHead, target);
  assert.equal(record.rollbackHead, base);
  assert.equal(record.rolledBack, true, JSON.stringify(record));
  assert.equal(record.newHead, base);
  assert.equal(await head(root), base);
});

test('#5 a merged plan without a usable baseHead is refused before anything changes', async t => {
  const { home, root, project, plan, target } = await fixture(t);
  await assert.rejects(runDeploy({ project, projectId: 'demo', plan: { ...plan, baseHead: undefined } }), /baseHead/);
  assert.equal(await head(root), target);
  assert.equal(fs.existsSync(path.join(home, 'bak')), false);
});

test('#5 rolledBack stays false when the git reset fails', async t => {
  const { root, project, plan, target } = await fixture(t);
  const gitImpl = (cwd, args, options) => args[0] === 'reset' ? Promise.resolve({ ok: false, output: '' }) : git(cwd, args, options);
  const record = await runDeploy({ project, projectId: 'demo', plan, gitImpl, check: async () => ({ ok: false }) });
  assert.equal(record.rolledBack, false);
  assert.equal(record.rollbackError, 'code rollback failed');
  assert.equal(await head(root), target);
});

test('#15 a running deploy holds the project lock and queued work resumes afterwards', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-batch-b-lock-'));
  t.after(() => removeTempDir(home));
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 2, limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 },
    projects: { demo: { root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false },
      deploy: { backup: { files: ['.env'], destination: 'bak/{project}-{date}' }, branch: 'main', ffOnly: true, restart: { commands: [] }, rollback: true } } } }));
  const registry = { config: { budgetPools: {} }, route: () => 'codex', worker: id => ({ id }), resolve: async () => ({}) };
  const coordinator = new Coordinator(loadConfig(home), registry);
  t.after(() => coordinator.shutdown());
  let release;
  coordinator.deployRunner = () => new Promise(resolve => { release = resolve; });
  let prepared = 0, woken = 0;
  coordinator.prepare = async goal => { prepared++; goal.status = 'needs_attention'; };
  coordinator.onDeployFinished = () => { woken++; };
  const started = await coordinator.deploy({ project: 'demo', ref: 'abc1234' });
  assert.equal(coordinator.hasProjectLock(root), true);
  assert.equal(coordinator.hasProjectLock(path.join(root, 'nested')), true);
  await assert.rejects(coordinator.deploy({ project: 'demo', ref: 'abc1234' }), /already running/);
  coordinator.store.value.goals.push({ id: 'queued', project: 'demo', status: 'queued', deadline: Date.now() + 60000, tasks: [], events: [] });
  await coordinator.pump();
  assert.equal(prepared, 0);
  assert.equal(coordinator.get('queued').status, 'queued');
  await new Promise(resolve => setImmediate(resolve));
  release({ ok: true, dryRun: true, verify: [], rolledBack: false });
  await waitForDeploy(() => coordinator.deployStatus(started.deployId), { timeoutMs: 2000, intervalMs: 5 });
  for (let i = 0; i < 100 && !prepared; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(prepared, 1);
  assert.equal(woken, 1);
});
