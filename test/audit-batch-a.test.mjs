import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkProject, fingerprint, runCommand } from '../src/publish.mjs';
import { baselineCheck, failureEvidence } from '../src/core/known-failures.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { git, gitText } from '../src/core/workspaces.mjs';
import { removeTempDir } from './tmp.mjs';

const TEST_FILE = 'tests/a.test.mjs';
const point = (name, n = 1) => ['not ok ' + n + ' - ' + name, '  ---', '  location: ' + JSON.stringify(TEST_FILE + ':1:1'), '  ...'].join('\n');
const failure = name => ({ id: TEST_FILE + ' :: ' + name, file: TEST_FILE, name });

async function makeRepo(t, files) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-batch-a-'));
  t.after(() => removeTempDir(home));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), content);
  }
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.email', 'test@example.invalid']);
  await git(repo, ['config', 'user.name', 'Test']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'base']);
  return { home, repo, base: (await gitText(repo, ['rev-parse', 'HEAD'])).trim() };
}

function makeCoordinator(t, home, repo, checks, check, extra = {}) {
  const config = { home, maxConcurrent: 2, limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 60 },
    policy: { autoContinue: { enabled: true, maxPerTask: 4, maxPerPlan: 12, sameFailureLimit: 2 } },
    projects: { demo: { root: repo, checks, publish: { enabled: false }, knownFailures: [TEST_FILE + ' :: known'], ...extra } } };
  const registry = { config: { budgetPools: {}, workers: {} }, route: () => 'codex-main', worker: id => ({ id }), resolve: async () => ({}) };
  const coordinator = new Coordinator(config, registry, check ? { check } : {});
  coordinator.pump = async () => {};
  t.after(() => coordinator.shutdown());
  return { coordinator, project: { ...config.projects.demo, root: repo, checks } };
}

const planFor = () => ({ id: 'plan', project: 'demo', knownFailures: [], status: 'running', deadline: Date.now() + 60000, events: [] });

test('#1 timed out, aborted, crashed, and truncated runs are never absorbed', async t => {
  const { home, repo, base } = await makeRepo(t, { 'x.txt': 'x' });
  const checks = [{ command: '$node', args: ['-e', '0'] }];
  const { coordinator, project } = makeCoordinator(t, home, repo, checks);
  const output = point('known');
  const incomplete = [{ timedOut: true, code: null }, { aborted: true, code: 1 }, { code: 3221225477 }, { code: null },
    { code: 1, truncated: true }, { code: 1, output: output + '\nBail out! crashed' }, { code: 1, output: '1..2\n' + output }];
  for (const fields of incomplete) {
    const result = { command: '$node', args: ['-e', '0'], ok: false, timedOut: false, aborted: false, output, ...fields };
    const judged = await coordinator.absorbKnownFailures({ ...planFor(), baseHead: base }, { id: 'work', phase: 'work' }, project,
      { ok: false, results: [result] }, { abort: new AbortController() });
    assert.equal(judged.ok, false, JSON.stringify(fields));
  }
});

test('#1 a new failure beyond the display cap is found from the full output', async t => {
  const { home, repo, base } = await makeRepo(t, { 'x.txt': 'x' });
  // The extra failure appears only when new.txt exists, so the base commit lacks it.
  const script = 'const extra=require("fs").existsSync("new.txt");if(extra)console.log(' + JSON.stringify(point('hidden-new', 1)) +
    ');console.log("x".repeat(40000));console.log(' + JSON.stringify(point('known', 2)) +
    '.replace("not ok 2","not ok "+(extra?2:1)));console.log("1.."+(extra?2:1));process.exit(1)';
  const checks = [{ command: '$node', args: ['-e', script] }];
  const { coordinator, project } = makeCoordinator(t, home, repo, checks);
  fs.writeFileSync(path.join(repo, 'new.txt'), 'worker change');
  const checked = await coordinator.check(project);
  assert.equal(checked.results[0].truncated, true);
  assert.doesNotMatch(checked.results[0].output, /hidden-new/);
  assert.equal(failureEvidence(checked.results[0], repo).failures.length, 2);
  const goal = { ...planFor(), baseHead: base, knownFailures: [TEST_FILE + ' :: hidden-new'] };
  const allowed = await coordinator.absorbKnownFailures(goal, { id: 'work', phase: 'work' }, project, checked, { abort: new AbortController() });
  assert.equal(allowed.ok, true);
  const strict = await coordinator.absorbKnownFailures({ ...goal, knownFailures: [] }, { id: 'work', phase: 'work' }, project, checked, { abort: new AbortController() });
  assert.equal(strict.ok, false);
  // The script text in args names the test; the stored result must not carry the report.
  assert.equal(JSON.stringify({ ...checked.results[0], args: [] }).includes('hidden-new'), false);
});

test('#1 capture files are removed after a run', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-capture-'));
  // A private temp directory keeps parallel test files out of this count.
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    removeTempDir(root);
  });
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = root;
  const list = () => fs.readdirSync(root).filter(name => name.startsWith('bridge-check-output-'));
  let during = 0;
  const result = await runCommand({ command: '$node', args: ['-e', 'console.log("not ok 1 - a");process.exit(1)'] }, root, {
    analyzeOutput: text => { during = list().length; return { complete: true, parsed: true, failures: [{ id: text.trim() }] }; } });
  assert.equal(result.ok, false);
  assert.equal(during, 2);
  assert.deepEqual(list(), []);
});

test('#3 checks and workspace preparation do not inherit daemon secrets', async t => {
  const { home, repo, base } = await makeRepo(t, { 'x.txt': 'x' });
  process.env.BRIDGE_BATCH_A_SECRET = 'fixture-value';
  t.after(() => { delete process.env.BRIDGE_BATCH_A_SECRET; });
  const print = { command: '$node', args: ['-e', 'process.stdout.write(process.env.BRIDGE_BATCH_A_SECRET ? "leaked" : "clean")'] };
  const checked = await checkProject({ root: repo, checks: [print] });
  assert.equal(checked.results[0].output, 'clean');
  const marker = path.join(home, 'prepare-env.txt');
  const prepare = { command: '$node', args: ['-e', 'require("fs").writeFileSync(' + JSON.stringify(marker) + ', process.env.BRIDGE_BATCH_A_SECRET ? "leaked" : "clean")'] };
  const { coordinator } = makeCoordinator(t, home, repo, [print], null, { prepare: [prepare] });
  const goal = { ...planFor(), baseHead: base, tasks: [] };
  const workspace = { path: repo, prepared: false, baseHead: base };
  coordinator.workspaces = { create: async () => workspace, assert: async () => {} };
  await coordinator.workspaceFor(goal, { id: 'work', dependsOn: [] }, { abort: new AbortController() });
  assert.equal(fs.readFileSync(marker, 'utf8'), 'clean');
});

test('#6 fingerprint sees early files in a long file list and fails on overflow', async t => {
  const files = {};
  for (let i = 0; i < 320; i++) files['directory-with-a-long-name/file-with-a-long-name-' + String(i).padStart(4, '0') + '.txt'] = 'v' + i;
  const { repo } = await makeRepo(t, files);
  const before = await fingerprint(repo);
  fs.writeFileSync(path.join(repo, 'directory-with-a-long-name', 'file-with-a-long-name-0000.txt'), 'changed');
  assert.notEqual(await fingerprint(repo), before);
  await assert.rejects(fingerprint(repo, { listMaxBuffer: 64 }), /too large to fingerprint/);
});

test('#13 baselines run prepare, use unique directories, and cache only complete runs', async t => {
  const { home, repo, base } = await makeRepo(t, { 'x.txt': 'x' });
  const cacheDir = path.join(home, '.bridge', 'check-baseline');
  const cached = () => fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter(name => name.endsWith('.json')) : [];
  const check = { command: '$node', args: ['check.mjs'] };
  const prepare = { command: '$node', args: ['prepare.mjs'] };
  const dirs = [];
  const calls = [];
  const complete = async (spec, dir) => {
    calls.push(spec === prepare ? 'prepare' : 'check');
    if (spec === prepare) return { ok: true, code: 0, output: '' };
    dirs.push(dir);
    await new Promise(resolve => setTimeout(resolve, 50));
    return { ok: false, code: 1, timedOut: false, aborted: false, output: point('known') + '\n1..1' };
  };
  const project = { root: repo, prepare: [prepare] };
  const input = { home, projectId: 'demo', project, baseSha: base, check, options: {} };
  const parallel = await Promise.all([baselineCheck({ ...input, run: complete }), baselineCheck({ ...input, run: complete })]);
  assert.deepEqual(parallel.map(item => item.parsed), [true, true]);
  assert.equal(new Set(dirs).size, 2);
  assert.deepEqual(calls.slice().sort(), ['check', 'check', 'prepare', 'prepare']);
  assert.equal(cached().length, 1);

  for (const name of cached()) fs.rmSync(path.join(cacheDir, name));
  const timedOut = await baselineCheck({ ...input, run: async spec => spec === prepare ? { ok: true, code: 0, output: '' }
    : { ok: false, code: null, timedOut: true, aborted: false, output: point('known') } });
  assert.equal(timedOut.incomplete, true);
  assert.equal(cached().length, 0);
  let ranCheck = false;
  const prepFailed = await baselineCheck({ ...input, run: async spec => {
    if (spec === prepare) return { ok: false, code: 1, output: 'prepare failed' };
    ranCheck = true; return { ok: true, code: 0, output: '' };
  } });
  assert.equal(prepFailed.incomplete, true);
  assert.equal(ranCheck, false);
  assert.equal(cached().length, 0);
});

test('#14 the absorbed result replaces task.checks and reaches the reviewer data', async t => {
  const { home, repo, base } = await makeRepo(t, { 'x.txt': 'x' });
  const checks = [{ command: '$node', args: ['-e', '0'] }];
  const { coordinator, project } = makeCoordinator(t, home, repo, checks);
  const failed = { ok: false, results: [{ command: '$node', args: ['-e', '0'], ok: false, code: 1, timedOut: false, aborted: false, output: point('known') + '\n1..1' }] };
  const task = { id: 'work', phase: 'work', checks: failed };
  const passed = await coordinator.noteFailedChecks({ ...planFor(), baseHead: base }, task, { abort: new AbortController() }, failed, project);
  assert.equal(passed.ok, true);
  assert.equal(passed.status, 'passed_with_known_failures');
  assert.equal(task.checks.ok, true);
  assert.equal(task.checks.status, 'passed_with_known_failures');
  assert.equal(task.checks.results[0].status, 'passed_with_known_failures');
  assert.deepEqual(task.checks.results[0].knownFailures, [failure('known').id]);
});

test('#16 an infra recheck goes through known-failure absorption', async t => {
  const { home, repo, base } = await makeRepo(t, { 'x.txt': 'x' });
  const checks = [{ command: '$node', args: ['-e', '0'] }];
  let calls = 0;
  const check = async () => {
    calls++;
    return { ok: false, results: [{ command: '$node', args: ['-e', '0'], ok: false, code: 1, timedOut: false, aborted: false, output: point('known') + '\n1..1' }] };
  };
  const { coordinator, project } = makeCoordinator(t, home, repo, checks, check);
  const infra = { ok: false, results: [{ command: '$node', args: ['-e', '0'], ok: false, code: null, timedOut: true, aborted: false, output: 'check timed out' }] };
  const task = { id: 'work', phase: 'work' };
  const passed = await coordinator.noteFailedChecks({ ...planFor(), baseHead: base }, task, { abort: new AbortController() }, infra, project);
  assert.equal(calls, 1);
  assert.equal(passed.ok, true);
  assert.equal(task.checks.status, 'passed_with_known_failures');
});
