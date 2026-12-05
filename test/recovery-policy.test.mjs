import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { parseRateLimit } from '../src/core/rate-limit.mjs';
import { classifyCheckFailure, porcelainChanges } from '../src/core/classify-check.mjs';
import { checkProject, runCommand } from '../src/publish.mjs';
import { serve } from '../src/service.mjs';
import { inspectDaemon, reclaimStaleDaemon, writeHeartbeat, lockFile, heartbeatFile } from '../src/daemon-liveness.mjs';
import { removeTempDir } from './tmp.mjs';

test('rate-limit text keeps the reset time and drops the surrounding output', () => {
  const now = Date.parse('2026-11-16T00:00:00.000Z');
  const five = parseRateLimit('Claude subscription rate limit reached (five_hour); resets at 2026-11-16T05:00:00.000Z', now);
  assert.equal(five.type, 'five_hour');
  assert.equal(five.resetAt, Date.parse('2026-11-16T05:00:00.000Z'));
  assert.equal(parseRateLimit('too many requests; retry in 15 minutes', now).resetAt, now + 15 * 60000);
  assert.equal(parseRateLimit('rate limit resetsAt: 1793503200', now).resetAt, 1793503200 * 1000);
  assert.equal(parseRateLimit('ordinary compiler error', now), null);
});

test('check failures classify new tests, regressions, and infrastructure separately', () => {
  const files = porcelainChanges(' M src/app.mjs\0?? added.test.mjs\0');
  assert.deepEqual(files, { added: ['added.test.mjs'], modified: ['src/app.mjs'] });
  const fresh = classifyCheckFailure({ ok: false, results: [{ ok: false, code: 1, output: 'FAIL added.test.mjs\nAssertionError: expected 1' }] }, files);
  assert.equal(fresh.class, 'new_test');
  const regression = classifyCheckFailure({ ok: false, results: [{ ok: false, code: 1, output: 'FAIL src/app.test.mjs\nAssertionError: expected 2' }] }, files);
  assert.equal(regression.class, 'regression');
  const infra = classifyCheckFailure({ ok: false, results: [{ ok: false, code: 1, timedOut: true, output: 'check timed out' }] }, files);
  assert.equal(infra.class, 'infra'); assert.equal(infra.rateLimit, null);
  const limited = classifyCheckFailure({ ok: false, results: [{ ok: false, code: 1, output: 'rate limit five_hour; resets at 2026-11-16T05:00:00.000Z' }] }, files);
  assert.equal(limited.class, 'infra'); assert.equal(limited.rateLimit.type, 'five_hour');
  const unknown = classifyCheckFailure({ ok: false, results: [{ ok: false, code: 1, output: 'Quality failure' }] }, files);
  assert.equal(unknown.class, 'unknown');
});

test('project checks and the following command do not share checkEnv or read secret values', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-check-env-'));
  t.after(() => { delete process.env.BRIDGE_CHECK_PARENT; delete process.env.GENAI_ENV_FILE; delete process.env.GENAI_SECRET; removeTempDir(root); });
  process.env.BRIDGE_CHECK_PARENT = 'parent-only';
  process.env.GENAI_SECRET = 'sk-fixtureonlynotarealsecret000111';
  const script = 'const fs=require("fs"); const p=process.env.GENAI_ENV_FILE; const size=p&&fs.existsSync(p)?fs.statSync(p).size:-1; const marker=process.env.BRIDGE_CHECK_PARENT?"yes":"no"; const secret=process.env.GENAI_SECRET?"yes":"no"; process.stdout.write(["size="+size,"marker="+marker,"secret="+secret,"node="+process.env.NODE_ENV].join(" "));';
  const checked = await checkProject({ root, checks: [{ command: '$node', args: ['-e', script] }],
    checkEnv: { GENAI_ENV_FILE: { emptyFile: true }, NODE_ENV: 'test' } });
  assert.equal(checked.ok, true, checked.results?.[0]?.output);
  assert.match(checked.results[0].output, /size=0 marker=no secret=no node=test/);
  assert.doesNotMatch(checked.results[0].output, /sk-fixture|parent-only/);
  assert.equal(process.env.GENAI_ENV_FILE, undefined);
  assert.equal(process.env.BRIDGE_CHECK_PARENT, 'parent-only');
  const after = await runCommand({ command: '$node', args: ['-e', 'process.stdout.write((process.env.GENAI_ENV_FILE||"")+"|"+(process.env.BRIDGE_CHECK_PARENT||""))'] }, root);
  assert.equal(after.output, '|parent-only');
  delete process.env.GENAI_SECRET;
});

function homeWithProject(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-policy-'));
  t.after(() => removeTempDir(home));
  fs.mkdirSync(path.join(home, 'repo'));
  const config = { maxConcurrent: 2, limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 60 },
    codex: { executable: 'auto' }, projects: { demo: { root: './repo', checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false } } } };
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify(config));
  return { home, file: path.join(home, 'bridge.config.json'), config };
}

test('new limit and daemon keys default, and secret-like checkEnv values are refused without echoing them', t => {
  const { home, file, config } = homeWithProject(t);
  const loaded = loadConfig(home);
  assert.equal(loaded.limits.maxFollowupExtensions, 2);
  assert.equal(loaded.limits.followupExtension, 3);
  assert.equal(loaded.limits.maxRateLimitResumes, 3);
  assert.equal(loaded.limits.maxRateLimitWaitMinutes, 360);
  assert.equal(loaded.limits.maxCheckAutoContinues, 2);
  assert.equal(loaded.daemon.heartbeatMs, 15000);
  assert.equal(loaded.daemon.staleMs, 90000);
  assert.equal(loaded.daemon.autoRestart, true);
  config.projects.demo.checkEnv = { GENAI_ENV_FILE: 'sk-abcdefghijklmnopqrstuvwxyz' };
  fs.writeFileSync(file, JSON.stringify(config));
  assert.throws(() => loadConfig(home), error => {
    assert.match(error.message, /GENAI_ENV_FILE/);
    assert.doesNotMatch(error.message, /sk-abc/);
    return true;
  });
  config.projects.demo.checkEnv = { GENAI_ENV_FILE: { emptyFile: true } };
  config.daemon = { heartbeatMs: 1000, staleMs: 90000, autoRestart: true };
  fs.writeFileSync(file, JSON.stringify(config));
  assert.throws(() => loadConfig(home), /heartbeatMs/);
});

test('a stale bridge lock can be reclaimed once and an unrelated pid is left alone', async t => {
  const { home } = homeWithProject(t);
  fs.mkdirSync(path.join(home, '.bridge'));
  fs.writeFileSync(lockFile(home), '4242');
  writeHeartbeat(home, { pid: 4242, at: Date.now() - 1000000, seq: 4 });
  const seen = inspectDaemon(home, { alive: () => false, staleMs: 90000 });
  assert.equal(seen.stale, true); assert.equal(seen.restartable, true); assert.equal(seen.heartbeat, 'stale');
  const killed = [];
  await assert.rejects(reclaimStaleDaemon(home, { alive: pid => pid === 4242, commandLine: () => 'notepad.exe',
    kill: pid => { killed.push(pid); } }), /does not look like this Bridge/);
  assert.equal(killed.length, 0); assert.equal(fs.readFileSync(lockFile(home), 'utf8'), '4242');
  let alive = true;
  const result = await reclaimStaleDaemon(home, {
    alive: () => alive,
    commandLine: () => 'node ' + path.join(home, 'src', 'service.mjs') + ' ' + home,
    kill: () => { alive = false; }
  });
  assert.equal(result.reclaimed, true); assert.equal(fs.existsSync(lockFile(home)), false);
  assert.equal(fs.existsSync(heartbeatFile(home)), false);
  fs.writeFileSync(lockFile(home), '7');
  const held = fs.openSync(path.join(home, '.bridge', 'daemon.claim'), 'wx');
  fs.writeFileSync(held, String(process.pid));
  await assert.rejects(reclaimStaleDaemon(home, { alive: pid => pid === process.pid || pid === 7 }), /already reclaiming/);
  fs.closeSync(held); removeTempDir(path.join(home, '.bridge', 'daemon.claim'));
});

test('the running daemon publishes a heartbeat and refuses a second process', async t => {
  const { home } = homeWithProject(t);
  const first = await serve(home);
  t.after(() => first.stop());
  const beat = JSON.parse(fs.readFileSync(heartbeatFile(home), 'utf8'));
  assert.equal(beat.pid, process.pid); assert.equal(typeof beat.at, 'number');
  const live = inspectDaemon(home);
  assert.equal(live.running, true); assert.equal(live.heartbeat, 'fresh'); assert.equal(live.stale, false);
  await assert.rejects(serve(home), /already running/);
  await first.stop();
  assert.equal(fs.existsSync(lockFile(home)), false);
  assert.equal(fs.existsSync(heartbeatFile(home)), false);
});
