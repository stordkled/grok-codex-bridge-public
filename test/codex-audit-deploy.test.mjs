import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { git } from '../src/core/workspaces.mjs';
import { normalizeDeploy, runDeploy } from '../src/deploy.mjs';
import { publishProject } from '../src/publish.mjs';
import { loadConfig } from '../src/config.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { removeTempDir } from './tmp.mjs';

const head = async root => (await git(root, ['rev-parse', 'HEAD'])).output.trim();
const amount = file => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT SUM(amount) AS s FROM cost_events').get().s; } finally { db.close(); }
};
const writeAmount = (file, value) => {
  const db = new DatabaseSync(file);
  try { db.exec('UPDATE cost_events SET amount = ' + value); } finally { db.close(); }
};

async function fixture(t, { restart = {}, files = ['app.db'], sqlite = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-codex-deploy-'));
  t.after(() => removeTempDir(home));
  const root = path.join(home, 'app');
  fs.mkdirSync(root);
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(root, '.gitignore'), '*.db\n*.db-wal\n*.db-shm\n*.db-journal\n*.bridge-restore\n');
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(root, 'removed.txt'), 'tracked at base\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'base']);
  const base = await head(root);
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 2;\n');
  fs.rmSync(path.join(root, 'removed.txt'));
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'candidate']);
  const target = await head(root);
  await git(root, ['reset', '--hard', base]);
  const dbFile = path.join(root, 'app.db');
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE cost_events (amount INTEGER)');
  db.exec('INSERT INTO cost_events VALUES (5)');
  db.close();
  const project = { root, checks: [], publish: { enabled: false }, deploy: normalizeDeploy({
    backup: { files, destination: path.join(home, 'bak') }, branch: 'main', ffOnly: true, preChecks: true,
    restart: { commands: [{ command: 'start', args: [] }], stopCommands: [{ command: 'stop', args: [] }], ...restart },
    verify: { timeoutMs: 500, retries: 1, http: [], sqlite }, rollback: true
  }, 'demo') };
  return { home, root, dbFile, project, base, target };
}

const options = { check: async () => ({ ok: true }), databaseInUse: () => false, releaseWaitMs: 300 };
const badStart = (dbFile, calls = []) => {
  let starts = 0;
  return async spec => {
    calls.push(spec.command);
    if (spec.command === 'start' && ++starts === 1) { writeAmount(dbFile, 9); return { ok: false, code: 1 }; }
    return { ok: true, code: 0 };
  };
};

test('#3 an exception from a SQLite invariant after the merge rolls code and DB back', async t => {
  const { root, dbFile, project, base, target } = await fixture(t, { sqlite: [{ file: 'app.db', query: 'SELECT SUM(amount) FROM cost_events' }] });
  const calls = [];
  let queries = 0;
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    querySqlite: async () => { if (++queries === 2) throw new Error('no such table: cost_events'); return 5; },
    restartCommand: async spec => { calls.push(spec.command); if (calls.length === 1) writeAmount(dbFile, 9); return { ok: true, code: 0 }; } });
  assert.equal(record.ok, false);
  assert.match(record.reason, /after merge.*no such table/);
  assert.equal(record.rolledBack, true, JSON.stringify(record));
  assert.equal(await head(root), base);
  assert.equal(amount(dbFile), 5);
  assert.deepEqual(calls, ['start', 'stop', 'start']);
});

test('#3 an exception from a restart command rolls back', async t => {
  const { root, dbFile, project, base, target } = await fixture(t);
  let starts = 0;
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    restartCommand: async spec => {
      if (spec.command === 'start' && ++starts === 1) { writeAmount(dbFile, 9); throw new Error('spawn failed'); }
      return { ok: true, code: 0 };
    } });
  assert.equal(record.rolledBack, true, JSON.stringify(record));
  assert.equal(await head(root), base);
  assert.equal(amount(dbFile), 5);
});

test('#3 a rollback that throws is recorded as needing manual repair', async t => {
  const { project, target, dbFile } = await fixture(t);
  const calls = [];
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    restartCommand: async spec => {
      calls.push(spec.command);
      if (spec.command === 'stop') throw new Error('stop crashed');
      writeAmount(dbFile, 9);
      return { ok: false, code: 1 };
    } });
  assert.equal(record.ok, false);
  assert.equal(record.rolledBack, false);
  assert.equal(record.needsManual, true);
  assert.match(record.rollbackError, /rollback failed: stop crashed/);
  assert.deepEqual(calls, ['start', 'stop']);
});

test('#12 deploy publish.verify gets a scrubbed env without checkEnv', async t => {
  const { project, target } = await fixture(t, { restart: { commands: [], stopCommands: [] } });
  process.env.BRIDGE_AUDIT_SECRET = 'fixture-secret';
  t.after(() => { delete process.env.BRIDGE_AUDIT_SECRET; });
  project.publish.verify = { command: 'verify', args: [] };
  let seen;
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    command: async (_spec, _cwd, opts) => { seen = opts.env; return { ok: true, code: 0 }; } });
  assert.equal(record.ok, true, JSON.stringify(record));
  assert.ok(seen, 'verify must receive an explicit env');
  assert.equal(seen.BRIDGE_AUDIT_SECRET, undefined);
  assert.ok(Object.keys(seen).some(name => name.toUpperCase() === 'PATH'));
});

test('#12 publishProject verify does not inherit daemon secrets', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-codex-publish-'));
  t.after(() => removeTempDir(home));
  const root = path.join(home, 'repo'), remote = path.join(home, 'remote.git');
  fs.mkdirSync(root);
  await git(home, ['init', '--bare', remote]);
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'base']);
  await git(root, ['remote', 'add', 'origin', remote]);
  process.env.BRIDGE_AUDIT_SECRET = 'fixture-secret';
  t.after(() => { delete process.env.BRIDGE_AUDIT_SECRET; });
  const marker = path.join(home, 'verify.txt');
  const project = { root, publish: { enabled: true, branch: 'main', remote: 'origin', paths: ['a.txt'],
    verify: { command: '$node', args: ['-e', 'require("fs").writeFileSync(process.argv[1], process.env.BRIDGE_AUDIT_SECRET ? "leaked" : "clean")', marker] } } };
  await publishProject(project, { job: { id: 'job', baseHead: await head(root) }, record: () => {} });
  assert.equal(fs.readFileSync(marker, 'utf8'), 'clean');
});

test('#12 coordinator post-deploy verify does not inherit daemon secrets', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-codex-apply-'));
  t.after(() => removeTempDir(home));
  const root = path.join(home, 'repo'), remote = path.join(home, 'remote.git');
  fs.mkdirSync(root);
  await git(home, ['init', '--bare', remote]);
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'base']);
  await git(root, ['remote', 'add', 'origin', remote]);
  process.env.BRIDGE_AUDIT_SECRET = 'fixture-secret';
  t.after(() => { delete process.env.BRIDGE_AUDIT_SECRET; });
  const marker = path.join(home, 'verify.txt');
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 1, limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 },
    projects: { demo: { root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: true, branch: 'main', remote: 'origin', paths: ['a.txt'],
      verify: { command: '$node', args: ['-e', 'require("fs").writeFileSync(process.argv[1], process.env.BRIDGE_AUDIT_SECRET ? "leaked" : "clean")', marker] } } } } }));
  const registry = { config: { budgetPools: {} }, route: () => 'codex', worker: id => ({ id }), resolve: async () => ({}) };
  const coordinator = new Coordinator(loadConfig(home), registry);
  t.after(() => coordinator.shutdown());
  const commit = await head(root);
  coordinator.workspaces.assert = async () => {};
  coordinator.workspaces.apply = async () => ({ commit });
  const { fingerprint } = await import('../src/publish.mjs');
  const goal = { id: 'apply', project: 'demo', status: 'applying', branch: 'main', publication: [], deadline: Date.now() + 60000, tasks: [], events: [],
    integration: { commit, reviewedCommit: commit, workspace: { path: root }, checkedFingerprint: await fingerprint(root) } };
  coordinator.store.value.goals.push(goal);
  await coordinator.apply(goal);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'clean');
  assert.ok(goal.publication.some(item => item.step === 'verified'));
});

test('#3 the coordinator passes the deploy id and surfaces needsManual', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-codex-coord-'));
  t.after(() => removeTempDir(home));
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 1, limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 },
    projects: { demo: { root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false },
      deploy: { backup: { files: ['app.db'], destination: 'bak' }, branch: 'main', ffOnly: true, restart: { commands: [] }, rollback: true } } } }));
  const events = [];
  const registry = { config: { budgetPools: {} }, route: () => 'codex', worker: id => ({ id }), resolve: async () => ({}) };
  const coordinator = new Coordinator(loadConfig(home), registry, { notifier: { observe(_goal, type, data) { events.push({ type, data }); } } });
  t.after(() => coordinator.shutdown());
  let received;
  coordinator.deployRunner = async input => { received = input.deployId; return { ok: false, dryRun: false, rolledBack: false, needsManual: true, manualReason: 'manual repair' }; };
  const started = await coordinator.deploy({ project: 'demo', ref: 'abc1234' });
  for (let i = 0; i < 100 && coordinator.deployStatus(started.deployId).status === 'running'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(received, started.deployId);
  assert.equal(coordinator.deployStatus(started.deployId).needsManual, true);
  const failed = events.find(event => event.type === 'deploy_failed');
  assert.equal(failed.data.needsManual, true);
  assert.equal(failed.data.manualReason, 'manual repair');
});

test('#2 a failed sidecar swap puts the old set back and does not restart', async t => {
  const { root, dbFile, project, base, target } = await fixture(t);
  fs.writeFileSync(dbFile + '-wal', 'backup-wal');
  const calls = [];
  let starts = 0, failed = false;
  const restoreOps = { copyFileSync: fs.copyFileSync, renameSync(from, to) {
    if (!failed && to === dbFile + '-wal' && from.includes('.bridge-restore') && !from.includes('displaced')) { failed = true; throw new Error('locked'); }
    fs.renameSync(from, to);
  } };
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options, restoreOps,
    restartCommand: async spec => {
      calls.push(spec.command);
      if (spec.command === 'start' && ++starts === 1) {
        fs.writeFileSync(dbFile, 'candidate-db');
        fs.writeFileSync(dbFile + '-wal', 'candidate-wal');
        return { ok: false, code: 1 };
      }
      return { ok: true, code: 0 };
    } });
  assert.equal(failed, true);
  assert.equal(record.rolledBack, false);
  assert.equal(record.needsManual, true);
  assert.equal(record.dbRestore.reverted, true);
  assert.equal(fs.readFileSync(dbFile, 'utf8'), 'candidate-db');
  assert.equal(fs.readFileSync(dbFile + '-wal', 'utf8'), 'candidate-wal');
  assert.deepEqual(calls, ['start', 'stop']);
  assert.equal(record.rollbackRestart.skipped, true);
  assert.equal(await head(root), base);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.includes('bridge-restore')), []);
});

test('#2 when the undo also fails the record says the set may be mixed', async t => {
  const { dbFile, project, target } = await fixture(t);
  fs.writeFileSync(dbFile + '-wal', 'backup-wal');
  const calls = [];
  let starts = 0;
  const restoreOps = {
    copyFileSync() { throw new Error('disk error'); },
    renameSync(from, to) {
      if (to === dbFile + '-wal' || (to === dbFile && from.includes('displaced'))) throw new Error('locked');
      fs.renameSync(from, to);
    }
  };
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options, restoreOps,
    restartCommand: async spec => {
      calls.push(spec.command);
      if (spec.command === 'start' && ++starts === 1) {
        fs.writeFileSync(dbFile, 'candidate-db');
        fs.writeFileSync(dbFile + '-wal', 'candidate-wal');
        return { ok: false, code: 1 };
      }
      return { ok: true, code: 0 };
    } });
  assert.equal(record.rolledBack, false);
  assert.equal(record.needsManual, true);
  assert.equal(record.dbRestore.reverted, false);
  assert.match(record.dbRestore.reason, /may be mixed/);
  assert.equal(fs.readFileSync(path.join(record.dbRestore.preservedPath, 'app.db'), 'utf8'), 'candidate-db');
  assert.deepEqual(calls, ['start', 'stop']);
});

test('#9 a stop command that returns while the DB is held blocks restore and restart', async t => {
  const { dbFile, project, target } = await fixture(t);
  const calls = [];
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options, databaseInUse: () => true,
    restartCommand: badStart(dbFile, calls) });
  assert.equal(record.rolledBack, false);
  assert.equal(record.needsManual, true);
  assert.match(record.dbRestore.reason, /still in use after the stop commands/);
  assert.equal(amount(dbFile), 9);
  assert.deepEqual(calls, ['start', 'stop']);
});

test('#9 a DB released shortly after the stop command is restored', async t => {
  const { dbFile, project, target } = await fixture(t);
  let probes = 0;
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options, releaseWaitMs: 3000,
    databaseInUse: () => ++probes < 3, restartCommand: badStart(dbFile) });
  assert.equal(record.rolledBack, true, JSON.stringify(record));
  assert.equal(amount(dbFile), 5);
  assert.ok(probes >= 5);
});

test('#9 a probe that throws counts as in use', async t => {
  const { dbFile, project, target } = await fixture(t);
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    databaseInUse: () => { throw new Error('probe failed'); }, restartCommand: badStart(dbFile) });
  assert.equal(record.rolledBack, false);
  assert.equal(amount(dbFile), 9);
});

test('#9 with neither a stop command nor ownership, a DB without sidecars is not restored', async t => {
  const { dbFile, project, target } = await fixture(t, { restart: { commands: [{ command: 'start', args: [] }], stopCommands: [] } });
  const calls = [];
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options, restartCommand: badStart(dbFile, calls) });
  assert.equal(record.rolledBack, false);
  assert.match(record.rollbackError, /could not prove/);
  assert.equal(amount(dbFile), 9);
  assert.deepEqual(calls, ['start']);
});

test('#10 a tracked edit made during the deploy stops the reset and survives', async t => {
  const { root, project, target } = await fixture(t);
  const calls = [];
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    restartCommand: async spec => {
      calls.push(spec.command);
      fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = "operator edit";\n');
      return { ok: false, code: 1 };
    } });
  assert.equal(record.rolledBack, false);
  assert.equal(record.needsManual, true);
  assert.equal(record.codeRollback.refused, true);
  assert.match(record.rollbackError, /uncommitted changes: a\.mjs/);
  assert.equal(await head(root), target);
  assert.match(fs.readFileSync(path.join(root, 'a.mjs'), 'utf8'), /operator edit/);
  assert.deepEqual(calls, ['start']);
});

test('#10 an edit made while the app is stopping is caught by the second check', async t => {
  const { root, dbFile, project, target } = await fixture(t);
  const calls = [];
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    restartCommand: async spec => {
      calls.push(spec.command);
      if (spec.command === 'stop') { fs.writeFileSync(path.join(root, 'a.mjs'), 'late edit\n'); return { ok: true, code: 0 }; }
      writeAmount(dbFile, 9);
      return { ok: false, code: 1 };
    } });
  assert.equal(record.codeRollback.refused, true);
  assert.equal(fs.readFileSync(path.join(root, 'a.mjs'), 'utf8'), 'late edit\n');
  assert.equal(record.rollbackRestart.skipped, true);
  assert.match(record.manualReason, /stopped and not restarted/);
  assert.equal(amount(dbFile), 9);
  assert.deepEqual(calls, ['start', 'stop']);
});

test('#10 a commit made during the deploy is not discarded', async t => {
  const { root, project, target } = await fixture(t);
  let extra;
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    check: async () => {
      await git(root, ['commit', '--allow-empty', '-m', 'operator commit']);
      extra = await head(root);
      return { ok: false };
    } });
  assert.equal(record.rolledBack, false);
  assert.match(record.rollbackError, /HEAD moved/);
  assert.equal(await head(root), extra);
});

test('#10 an untracked file at a path the reset would recreate is protected', async t => {
  const { root, project, target } = await fixture(t);
  const file = path.join(root, 'removed.txt');
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    check: async () => { fs.writeFileSync(file, 'new local work\n'); return { ok: false }; } });
  assert.equal(record.rolledBack, false);
  assert.match(record.rollbackError, /untracked files would be overwritten: removed\.txt/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new local work\n');
});

test('#10 an unrelated untracked file does not block the rollback and stays', async t => {
  const { root, dbFile, project, base, target } = await fixture(t);
  const note = path.join(root, 'note.txt');
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    restartCommand: (() => {
      const start = badStart(dbFile);
      return async spec => { fs.writeFileSync(note, 'keep me\n'); return start(spec); };
    })() });
  assert.equal(record.rolledBack, true, JSON.stringify(record));
  assert.equal(await head(root), base);
  assert.equal(fs.readFileSync(note, 'utf8'), 'keep me\n');
});

test('#7 same-named databases in different directories keep separate copies', async t => {
  const { root, project, target } = await fixture(t, { files: ['one/app.db', 'two/app.db', 'one__app.db'] });
  fs.mkdirSync(path.join(root, 'one'));
  fs.mkdirSync(path.join(root, 'two'));
  const a = path.join(root, 'one', 'app.db'), b = path.join(root, 'two', 'app.db'), flat = path.join(root, 'one__app.db');
  fs.writeFileSync(a, 'backup-one');
  fs.writeFileSync(b, 'backup-two');
  fs.writeFileSync(flat, 'backup-flat');
  let starts = 0;
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    restartCommand: async spec => {
      if (spec.command === 'start' && ++starts === 1) {
        fs.writeFileSync(a, 'live-one');
        fs.writeFileSync(b, 'live-two');
        fs.writeFileSync(flat, 'live-flat');
        return { ok: false, code: 1 };
      }
      return { ok: true, code: 0 };
    } });
  assert.equal(record.rolledBack, true, JSON.stringify(record));
  assert.equal(fs.readFileSync(a, 'utf8'), 'backup-one');
  assert.equal(fs.readFileSync(b, 'utf8'), 'backup-two');
  assert.equal(fs.readFileSync(flat, 'utf8'), 'backup-flat');
  assert.equal(fs.readFileSync(path.join(record.backupPath, 'one', 'app.db'), 'utf8'), 'backup-one');
  assert.equal(fs.readFileSync(path.join(record.backupPath, 'one__app.db'), 'utf8'), 'backup-flat');
  const preserved = record.dbRestore.preservedPath;
  assert.equal(fs.readFileSync(path.join(preserved, 'one', 'app.db'), 'utf8'), 'live-one');
  assert.equal(fs.readFileSync(path.join(preserved, 'two', 'app.db'), 'utf8'), 'live-two');
});

test('#7 repeated deploys to one destination never overwrite an earlier snapshot', async t => {
  const { root, dbFile, project, base, target } = await fixture(t);
  const first = await runDeploy({ project, projectId: 'demo', deployId: 'same-id', now: 1000, ref: target, ...options, restartCommand: badStart(dbFile) });
  assert.equal(first.rolledBack, true, JSON.stringify(first));
  assert.equal(await head(root), base);
  const firstCopy = fs.readFileSync(path.join(first.backupPath, 'app.db'));
  const firstPreserved = fs.readFileSync(path.join(first.dbRestore.preservedPath, 'app.db'));
  writeAmount(dbFile, 6);
  const second = await runDeploy({ project, projectId: 'demo', deployId: 'same-id', now: 1000, ref: target, ...options, restartCommand: badStart(dbFile) });
  assert.equal(second.rolledBack, true, JSON.stringify(second));
  assert.notEqual(second.backupPath, first.backupPath);
  assert.notEqual(second.dbRestore.preservedPath, first.dbRestore.preservedPath);
  assert.deepEqual(fs.readFileSync(path.join(first.backupPath, 'app.db')), firstCopy);
  assert.deepEqual(fs.readFileSync(path.join(first.dbRestore.preservedPath, 'app.db')), firstPreserved);
  assert.equal(amount(dbFile), 6);
});

test('#7 overlapping backup patterns do not fail on a duplicate file', async t => {
  const { project, target } = await fixture(t, { files: ['app.db', '*.db'], restart: { commands: [], stopCommands: [] } });
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options });
  assert.equal(record.ok, true, JSON.stringify(record));
  assert.deepEqual(record.backedUp, ['app.db']);
});

test('#8 a write committed during prechecks survives a failed candidate', async t => {
  const { dbFile, project, target } = await fixture(t);
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    check: async () => { writeAmount(dbFile, 7); return { ok: true }; }, restartCommand: badStart(dbFile) });
  assert.equal(record.rolledBack, true, JSON.stringify(record));
  assert.equal(amount(dbFile), 7);
});

test('#8 a precheck failure takes no snapshot and leaves the database alone', async t => {
  const { dbFile, project, target } = await fixture(t);
  const record = await runDeploy({ project, projectId: 'demo', ref: target, ...options,
    check: async () => { writeAmount(dbFile, 7); return { ok: false }; } });
  assert.equal(record.rolledBack, true, JSON.stringify(record));
  assert.deepEqual(record.backedUp, []);
  assert.equal(fs.existsSync(path.join(record.backupPath, 'app.db')), false);
  assert.equal(amount(dbFile), 7);
});
