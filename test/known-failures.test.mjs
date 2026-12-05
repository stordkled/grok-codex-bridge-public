import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseFailingTests, failureMatches, judgeFailures, normalizeKnownFailures } from '../src/core/known-failures.mjs';
import { parsePlanQuick } from '../src/core/plan-template.mjs';
import { loadConfig } from '../src/config.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { git, gitText } from '../src/core/workspaces.mjs';
import { removeTempDir } from './tmp.mjs';

const root = 'C:/Users/example/project';
const file = root + '/tests/video-analysis-archive.test.mjs';

function tap(name, location) {
  return ['# Subtest: ' + name, 'not ok 1 - ' + name, '  ---', '  location: ' + JSON.stringify(location), '  ...'].join('\n');
}

test('TAP failures keep the file and test name and drop line numbers', () => {
  const first = parseFailingTests(tap('archives a session', file + ':103:1'), root);
  const moved = parseFailingTests(tap('archives a session', file + ':200:8'), root);
  assert.equal(first.parsed, true);
  assert.equal(first.failures[0].id, 'tests/video-analysis-archive.test.mjs :: archives a session');
  assert.deepEqual(first.failures, moved.failures);
  assert.equal(parseFailingTests('Quality failure\nAssertionError: expected 1', root).parsed, false);
  assert.equal(failureMatches(first.failures[0], 'tests/video-analysis-archive.test.mjs'), true);
  assert.equal(failureMatches(first.failures[0], 'tests/video-analysis-archive.test.mjs :: archives a session'), true);
  assert.equal(failureMatches(first.failures[0], 'tests/other.test.mjs'), false);
  const known = judgeFailures(first, { baselineFailures: moved.failures, allowlist: [] });
  assert.equal(known.pass, true);
  const novel = judgeFailures(parseFailingTests(tap('archives a session', file + ':103:1') + '\n' + tap('new archive row', file + ':140:1'), root), { baselineFailures: moved.failures });
  assert.equal(novel.pass, false);
  assert.deepEqual(novel.novel.map(failure => failure.name), ['new archive row']);
  assert.throws(() => normalizeKnownFailures(['ok', 1], 'demo.knownFailures'), /knownFailures/);
  const quick = parsePlanQuick(['--project', 'demo', '--goal', 'Ship', '--known-failure', 'tests/video-analysis-archive.test.mjs', '--dry-run']);
  assert.deepEqual(quick.knownFailures, ['tests/video-analysis-archive.test.mjs']);
});

test('failures that already fail on the base commit do not burn auto-continue', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-known-fail-'));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  t.after(() => removeTempDir(home));
  const script = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const names = fs.readFileSync(path.join(process.cwd(), 'status.txt'), 'utf8').split(/\\r?\\n/).filter(Boolean);",
    "const file = path.join(process.cwd(), 'tests', 'video-analysis-archive.test.mjs').replace(/\\\\/g, '/');",
    "for (let i = 0; i < names.length; i++) {",
    "  console.log('# Subtest: ' + names[i]);",
    "  console.log('not ok ' + (i + 1) + ' - ' + names[i]);",
    "  console.log('  ---');",
    "  console.log('  location: ' + JSON.stringify(file + ':103:1'));",
    "  console.log('  ...');",
    "}",
    "console.log('1..' + names.length);",
    "process.exit(names.length ? 1 : 0);"
  ].join('\n');
  fs.writeFileSync(path.join(repo, 'check-tap.mjs'), script);
  fs.writeFileSync(path.join(repo, 'status.txt'), 'known-test\n');
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.email', 'test@example.invalid']);
  await git(repo, ['config', 'user.name', 'Test']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'baseline']);
  const base = (await gitText(repo, ['rev-parse', 'HEAD'])).trim();
  const checks = [{ command: '$node', args: ['check-tap.mjs'] }, { command: '$node', args: ['-e', 'process.exit(0)'] }];
  const config = { home, maxConcurrent: 2, limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 60 },
    policy: { autoContinue: { enabled: true, maxPerTask: 4, maxPerPlan: 12, sameFailureLimit: 2 } },
    projects: { demo: { root: repo, checks, publish: { enabled: false }, knownFailures: [] } } };
  const registry = { config: { budgetPools: {}, workers: {} }, route: () => 'codex-main', worker: id => ({ id }), resolve: async () => ({}) };
  const coordinator = new Coordinator(config, registry);
  coordinator.pump = async () => {};
  t.after(() => coordinator.shutdown());
  const project = { ...config.projects.demo, root: repo, checks };
  const goal = { id: 'plan', project: 'demo', baseHead: base, knownFailures: [], status: 'running', deadline: Date.now() + 60000, events: [] };
  const task = { id: 'work', phase: 'work' };
  const failed = await coordinator.check(project);
  assert.equal(failed.ok, false);
  const passed = await coordinator.noteFailedChecks(goal, task, { abort: new AbortController() }, failed, project);
  assert.equal(passed.ok, true);
  assert.equal(passed.results[0].passedWithKnownFailures, true);
  assert.deepEqual(passed.results[0].knownFailures, ['tests/video-analysis-archive.test.mjs :: known-test']);
  assert.equal(passed.results[1].ok, true);
  assert.equal(goal.events.filter(event => event.type === 'known_failures_ignored').length, 1);
  assert.equal(goal.events.some(event => event.type === 'auto_continue'), false);
  assert.equal(goal.policyContinues ?? 0, 0);
  const cache = fs.readdirSync(path.join(home, '.bridge', 'check-baseline')).find(name => name.endsWith('.json'));
  const cached = JSON.parse(fs.readFileSync(path.join(home, '.bridge', 'check-baseline', cache), 'utf8'));
  cached.failures = [];
  fs.writeFileSync(path.join(home, '.bridge', 'check-baseline', cache), JSON.stringify(cached));
  const again = await coordinator.absorbKnownFailures(goal, task, project, failed, { abort: new AbortController() });
  assert.equal(again.ok, false);
  assert.deepEqual(again.results[0].novelFailures, ['tests/video-analysis-archive.test.mjs :: known-test']);

  fs.writeFileSync(path.join(repo, 'status.txt'), 'known-test\nnovel-test\n');
  fs.writeFileSync(path.join(home, '.bridge', 'check-baseline', cache), JSON.stringify({ ...cached, failures: [{ id: 'tests/video-analysis-archive.test.mjs :: known-test', file: 'tests/video-analysis-archive.test.mjs', name: 'known-test' }] }));
  const mixed = await coordinator.check(project);
  await assert.rejects(coordinator.noteFailedChecks(goal, task, { abort: new AbortController() }, mixed, project), error => {
    assert.equal(error.policyCheck.raw, 'tests/video-analysis-archive.test.mjs :: novel-test');
    return true;
  });

  goal.knownFailures = ['tests/video-analysis-archive.test.mjs'];
  const allowed = await coordinator.noteFailedChecks(goal, task, { abort: new AbortController() }, mixed, project);
  assert.equal(allowed.ok, true);
  assert.ok(allowed.results[0].knownFailures.includes('tests/video-analysis-archive.test.mjs :: novel-test'));
  const worktrees = path.join(home, '.bridge', 'check-baseline', 'wt');
  assert.deepEqual(fs.existsSync(worktrees) ? fs.readdirSync(worktrees) : [], []);
});

test('knownFailures is optional and rejected when it is not a list of paths', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-known-config-'));
  t.after(() => removeTempDir(home));
  fs.mkdirSync(path.join(home, 'repo'));
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 2, limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 },
    projects: { demo: { root: './repo', checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false },
      knownFailures: ['tests/video-analysis-archive.test.mjs'] } } }));
  assert.deepEqual(loadConfig(home).projects.demo.knownFailures, ['tests/video-analysis-archive.test.mjs']);
  const raw = JSON.parse(fs.readFileSync(path.join(home, 'bridge.config.json'), 'utf8'));
  raw.projects.demo.knownFailures = [1];
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify(raw));
  assert.throws(() => loadConfig(home), /knownFailures/);
});
