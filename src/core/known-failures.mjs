import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCheckEnvironment } from './check-env.mjs';
import { redact } from '../config.mjs';
import { workerEnvironment } from '../harness/contracts.mjs';
import { FULL_OUTPUT_REPORT, runCommand } from '../publish.mjs';
import { git } from './workspaces.mjs';
import { hasAccessViolation, isEnvironmentCrash } from './classify-check.mjs';
import { writeJsonAtomic } from '../json-file.mjs';

const TEST_FILE = /^(.*\.(?:test|spec)\.[cm]?[jt]sx?|.*_test\.py)$/i;

export function normalizeKnownFailures(list, name) {
  if (list == null) return undefined;
  if (!Array.isArray(list) || list.length > 200 || list.some(item => typeof item !== 'string' || !item.trim() || item.length > 500 || /[\r\n]/.test(item))) {
    throw new Error(name + ' must be an array of test ids or file paths');
  }
  return list.map(item => item.trim().replace(/\\/g, '/'));
}

// TAP writes a literal backslash as \\ and a literal hash as \#.
const unescapeTap = text => String(text ?? '').replace(/\\([\\#])/g, '$1');
// A leading // is kept because it marks a Windows UNC path.
const normalizeSlashes = text => String(text ?? '').replace(/\\/g, '/').replace(/(?<=[^/])\/{2,}/g, '/');

function stripLocation(raw) {
  let text = unescapeTap(String(raw ?? '').trim().replace(/^['"]|['"]$/g, ''));
  text = text.replace(/^file:\/\//i, '');
  try { text = decodeURIComponent(text); } catch { /* keep the raw location */ }
  if (/^\/[A-Za-z]:/.test(text)) text = text.slice(1);
  return text.replace(/:\d+:\d+$/, '').replace(/:\d+$/, '');
}

function toRelative(file, root) {
  const norm = normalizeSlashes(stripLocation(file));
  if (!root) return norm;
  const rootNorm = normalizeSlashes(root).replace(/\/+$/, '');
  const left = process.platform === 'win32' ? norm.toLowerCase() : norm;
  const right = process.platform === 'win32' ? rootNorm.toLowerCase() : rootNorm;
  if (left === right || left.startsWith(right + '/')) return norm.slice(rootNorm.length).replace(/^\/+/, '');
  return norm;
}

function failureId(file, name) {
  const normFile = file ? file.replace(/\\/g, '/') : '';
  const normName = name ? name.trim() : '';
  if (normFile && normName && normName.replace(/\\/g, '/') !== normFile) return normFile + ' :: ' + normName;
  return normFile || normName;
}

export function parseFailingTests(output, root) {
  const failures = [];
  let current = null;
  const flush = () => {
    if (!current) return;
    const rawName = current.name.replace(/\s+#.*$/, '').trim();
    let name = unescapeTap(rawName);
    let file = current.file ? toRelative(current.file, root) : '';
    // File-level failures are named by path. Make that name root-relative so
    // the same failure compares equal across different worktrees.
    if (TEST_FILE.test(name)) {
      name = toRelative(rawName, root);
      file ||= name;
    }
    const id = failureId(file, name);
    if (id) failures.push({ id, file, name });
    current = null;
  };
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const failed = line.match(/^\s*not ok\s+\d+\s+(?:-\s+)?(.+?)\s*$/i);
    if (failed) {
      flush();
      current = { name: failed[1], file: '' };
      continue;
    }
    if (!current || current.file) continue;
    const location = line.match(/^\s*location:\s*(.+?)\s*$/i);
    if (location) current.file = location[1];
  }
  flush();
  if (!failures.length) return { parsed: false, failures: [] };
  return { parsed: true, failures };
}

// A runner summary proves completion only when it follows the last test point,
// adds up, reports no cancelled tests, and agrees with the points in the stream.
function summaryProvesCompletion(summary, allPoints, notOk) {
  const { tests, pass, fail, cancelled = 0, skipped = 0, todo = 0 } = summary;
  if (![tests, pass, fail].every(Number.isInteger)) return false;
  return cancelled === 0 && fail > 0 && fail <= notOk && tests <= allPoints && pass + fail + skipped + todo === tests;
}

// A run counts as finished only with a top-level plan that matches its test
// points, or a runner summary that proves it. Exit code 1 alone cannot separate
// a finished run from a runner that died partway through.
export function tapStreamComplete(output) {
  let plan = null, points = 0, allPoints = 0, notOk = 0, nestedPlan = false, summary = {};
  for (const line of String(output ?? '').split(/\r?\n/)) {
    if (/^\s*Bail out!/i.test(line)) return false;
    const top = line.match(/^1\.\.(\d+)/);
    if (top) { plan = Number(top[1]); continue; }
    if (/^\s+1\.\.\d+/.test(line)) { nestedPlan = true; continue; }
    const point = line.match(/^(\s*)(not )?ok\s+\d+/i);
    if (point) {
      allPoints++;
      if (point[2]) notOk++;
      if (!point[1]) points++;
      summary = {};
      continue;
    }
    const count = line.match(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\s*$/);
    if (count) summary[count[1]] = Number(count[2]);
  }
  if (plan !== null) return points === plan;
  return !nestedPlan && summaryProvesCompletion(summary, allPoints, notOk);
}

export function analyzeTestOutput(output, root) {
  return { ...parseFailingTests(redact(output), root), complete: tapStreamComplete(output), environmentCrash: hasAccessViolation(output) };
}

// Failures may be judged only from a run that ended by itself with the normal
// test-failure exit code and whose whole output was parsed.
export function failureEvidence(result, root) {
  if (!result || result.ok || result.timedOut || result.aborted || result.code !== 1) return null;
  // A crashed runner says nothing about the code, so it is never known-failure
  // evidence and is never cached as a baseline.
  if (isEnvironmentCrash(result)) return null;
  const report = result[FULL_OUTPUT_REPORT];
  if (report) return report.complete && report.parsed ? report : null;
  if (result.truncated) return null;
  const analyzed = analyzeTestOutput(result.output, root);
  return analyzed.complete && analyzed.parsed && !analyzed.environmentCrash ? analyzed : null;
}

function foldPath(value) {
  const norm = String(value ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\.?\//, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function pathCovers(have, want) {
  const left = foldPath(have);
  const right = foldPath(want);
  if (!left || !right) return false;
  return left === right || left.endsWith('/' + right) || right.endsWith('/' + left);
}

export function failureMatches(failure, entry) {
  const want = String(entry ?? '').trim().replace(/\\/g, '/');
  if (!want || !failure) return false;
  if (failure.id === want) return true;
  const split = want.indexOf(' :: ');
  if (split >= 0) return pathCovers(failure.file, want.slice(0, split)) && failure.name === want.slice(split + 4);
  if (failure.file && pathCovers(failure.file, want)) return true;
  return failure.name === want;
}

export function sameFailure(left, right) {
  if (!left || !right) return false;
  return left.id === right.id || (Boolean(left.file && right.file) && pathCovers(left.file, right.file) && left.name === right.name);
}

export function judgeFailures(attempt, { baselineFailures = [], allowlist = [], exactIds = [] } = {}) {
  if (!attempt?.parsed) return { parsed: false, known: [], novel: [] };
  const known = [], novel = [], exact = new Set(exactIds);
  for (const failure of attempt.failures) {
    if (exact.has(failure.id) || allowlist.some(entry => failureMatches(failure, entry)) || baselineFailures.some(base => sameFailure(failure, base))) known.push(failure);
    else novel.push(failure);
  }
  return { parsed: true, known, novel, pass: novel.length === 0 && known.length > 0 };
}

function cacheFile(home, projectId, baseSha, check, project) {
  // Version 5 ignores older records, which may describe plan-less incomplete
  // runs, hold paths with unnormalized TAP escapes, or store a green run as unparsed.
  const key = crypto.createHash('sha256').update(JSON.stringify({
    version: 5, project: projectId, base: baseSha, command: check.command, args: check.args ?? [],
    prepare: project?.prepare ?? [], checkEnv: project?.checkEnv ?? null
  })).digest('hex');
  return { key, file: path.join(home, '.bridge', 'check-baseline', key + '.json') };
}

function writeCache(file, record) {
  writeJsonAtomic(file, record);
}

const inFlightBaselines = new Map();

export async function baselineCheck({ home, projectId, project, baseSha, check, options, worktreeRoot, gitImpl = git, run = runCommand } = {}) {
  if (!home || !project?.root || !/^[0-9a-f]{7,64}$/i.test(String(baseSha ?? ''))) throw new Error('Baseline check needs a project base commit');
  const { key, file } = cacheFile(home, projectId, baseSha, check, project);
  if (fs.existsSync(file)) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* recompute a torn cache */ }
  }
  const canDedup = gitImpl === git && run === runCommand && !options?.signal;
  if (canDedup && inFlightBaselines.has(file)) return inFlightBaselines.get(file);
  const compute = async () => {
    const inside = path.resolve(project.root);
    // Parallel tasks can need the same baseline, so each run owns its directory.
    const runDir = key.slice(0, 16) + '-' + crypto.randomBytes(6).toString('hex');
    let dir = worktreeRoot ? path.join(worktreeRoot, 'check-baseline', runDir) : path.join(home, '.bridge', 'check-baseline', 'wt', runDir);
    const relative = path.relative(inside, path.resolve(dir));
    if (!(relative.startsWith('..') || path.isAbsolute(relative))) dir = path.join(os.tmpdir(), 'bridge-baseline-' + runDir);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    await gitImpl(project.root, ['worktree', 'add', '--detach', dir, baseSha], options);
    try {
      const isolated = openCheckEnvironment(project.checkEnv);
      const identity = { project: projectId, base: baseSha, command: check.command, args: check.args ?? [] };
      const incomplete = { ...identity, parsed: false, failures: [], incomplete: true };
      try {
        for (const command of project.prepare ?? []) {
          const prepared = await run(command, dir, { ...options, env: workerEnvironment() });
          if (!prepared.ok) return incomplete;
        }
        const result = await run(check, dir, { ...options, env: isolated.env ?? workerEnvironment(),
          analyzeOutput: text => analyzeTestOutput(text, dir) });
        // A green base is complete evidence that no test failed there.
        const evidence = result.ok ? { parsed: true, failures: [] } : failureEvidence(result, dir);
        if (!evidence) return incomplete;
        const record = { ...identity, parsed: evidence.parsed, failures: evidence.failures };
        writeCache(file, record);
        return record;
      } finally { isolated.cleanup(); }
    } finally {
      const removed = await gitImpl(project.root, ['worktree', 'remove', '--force', dir], { allowFailure: true }).catch(() => null);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      // Prune only after a failed removal, so it cannot race a parallel worktree add.
      if (!removed?.ok) await gitImpl(project.root, ['worktree', 'prune'], { allowFailure: true }).catch(() => {});
    }
  };
  const promise = compute();
  if (canDedup) {
    inFlightBaselines.set(file, promise);
    promise.finally(() => { if (inFlightBaselines.get(file) === promise) inFlightBaselines.delete(file); });
  }
  return promise;
}
