import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { archivePlansFile, findArchivedPlan, appendArchive, appendLog, readLogLines, rotateLog } from '../src/maintenance.mjs';
import { UsageLog } from '../src/usage.mjs';
import { DeployLog } from '../src/deploy-log.mjs';
import { cleanChildEnv } from '../src/deploy.mjs';
import { runDetachedCommand } from '../src/restart.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { loadConfig } from '../src/config.mjs';
import { removeTempDir } from './tmp.mjs';

function temp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => removeTempDir(dir));
  return dir;
}

test('terminal plans older than the cutoff are archived once and stay readable', t => {
  const home = temp(t, 'bridge-ｓｓｓ-archive-');
  const bridge = path.join(home, '.bridge');
  fs.mkdirSync(bridge);
  const now = Date.parse('2026-11-17T00:00:00Z');
  const day = 24 * 60 * 60 * 1000;
  const goals = [
    { id: 'old-done', project: 'genai-studio', status: 'completed', updatedAt: now - 8 * day, goal: 'done', tasks: [] },
    { id: 'old-cancelled', project: 'genai-studio', status: 'cancelled', updatedAt: now - 40 * day, goal: 'stop', tasks: [] },
    { id: 'fresh-done', project: 'genai-studio', status: 'completed', updatedAt: now - day, goal: 'fresh', tasks: [] },
    { id: 'old-attention', project: 'genai-studio', status: 'needs_attention', updatedAt: now - 30 * day, goal: 'wait', tasks: [] },
    { id: 'paused', project: 'genai-studio', status: 'paused', updatedAt: now - 30 * day, goal: 'hold', tasks: [] },
    { id: 'running', project: 'genai-studio', status: 'running', updatedAt: now - 30 * day, goal: 'live', tasks: [] }
  ];
  const file = path.join(bridge, 'plans.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, goals }));
  const preview = archivePlansFile({ file, now, olderThanMs: 7 * day, dryRun: true });
  assert.deepEqual(preview.ids, ['old-done', 'old-cancelled']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).goals.length, 6);
  const first = archivePlansFile({ file, now, olderThanMs: 7 * day });
  assert.deepEqual(first.ids, ['old-done', 'old-cancelled']);
  const live = JSON.parse(fs.readFileSync(file, 'utf8')).goals.map(goal => goal.id);
  assert.deepEqual(live, ['fresh-done', 'old-attention', 'paused', 'running']);
  assert.ok(fs.existsSync(file + '.bak'));
  const archived = findArchivedPlan(path.join(bridge, 'archive'), 'old-done');
  assert.equal(archived.status, 'completed');
  assert.equal(archived.archived, true);
  const second = archivePlansFile({ file, now, olderThanMs: 7 * day });
  assert.deepEqual(second.ids, []);
  const lines = fs.readFileSync(path.join(bridge, 'archive', 'plans-2026-11.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(findArchivedPlan(path.join(bridge, 'archive'), 'old-cancelled').status, 'cancelled');
  assert.equal(fs.readFileSync(path.join(bridge, 'archive', 'plans-2026-10.jsonl'), 'utf8').trim().split('\n').length, 1);
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 2, limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 },
    projects: { demo: { root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false } } } }));
  const registry = { config: { budgetPools: {} }, route: () => 'codex', worker: id => ({ id }), resolve: async () => ({}) };
  const coordinator = new Coordinator(loadConfig(home), registry);
  t.after(() => coordinator.shutdown());
  assert.equal(coordinator.get('old-done').archived, true);
  assert.equal(coordinator.get('fresh-done').status, 'completed');
  coordinator.store.value.goals.push({ id: 'later-old', project: 'demo', status: 'completed', updatedAt: now - 8 * day, goal: 'later', tasks: [] });
  coordinator.save();
  const moved = coordinator.archivePlans({ now, olderThanMs: 7 * day });
  assert.deepEqual(moved.ids, ['later-old']);
  coordinator.save();
  assert.equal(coordinator.store.value.goals.some(goal => goal.id === 'later-old'), false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).goals.some(goal => goal.id === 'later-old'), false);
  assert.equal(findArchivedPlan(path.join(bridge, 'archive'), 'later-old').archived, true);
  assert.equal(fs.readFileSync(path.join(bridge, 'archive', 'plans-2026-11.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('jsonl rotation keeps old usage and deploy rows readable', t => {
  const home = temp(t, 'bridge-rotate-');
  const usageFile = path.join(home, 'usage.jsonl');
  const usage = new UsageLog(usageFile, { maxBytes: 80, keep: 2 });
  usage.append({ at: 1, planId: 'p1', project: 'demo', taskId: 'work', harness: 'codex', model: null, wallMs: 1, inputTokens: 1, outputTokens: null, cachedTokens: null, cost: null });
  usage.append({ at: 2, planId: 'p2', project: 'demo', taskId: 'work', harness: 'codex', model: null, wallMs: 1, inputTokens: 9, outputTokens: null, cachedTokens: null, cost: null });
  assert.equal(usage.report({}).plans.reduce((sum, plan) => sum + plan.inputTokens, 0), 10);
  assert.ok(fs.existsSync(usageFile + '.1') || fs.existsSync(usageFile));
  const deployFile = path.join(home, 'deploys.jsonl');
  fs.writeFileSync(deployFile + '.1', JSON.stringify({ deployId: 'old', project: 'demo', status: 'succeeded', at: 1 }) + '\n');
  fs.writeFileSync(deployFile, JSON.stringify({ deployId: 'new', project: 'demo', status: 'succeeded', at: 2 }) + '\n');
  const log = new DeployLog(deployFile, { maxBytes: 10 * 1024 * 1024, keep: 5 });
  assert.equal(log.get('old').status, 'succeeded');
  assert.equal(log.get('new').status, 'succeeded');
  rotateLog(path.join(home, 'notify-failed.jsonl'), 2);
  appendLog(path.join(home, 'notify-failed.jsonl'), '{"event":"x"}', { maxBytes: 1, keep: 2 });
  assert.ok(readLogLines(path.join(home, 'notify-failed.jsonl'), 2).some(line => line.includes('"x"')));
});

test('an interrupted archive append does not lose or duplicate a plan', t => {
  const home = temp(t, 'bridge-archive-crash-');
  const bridge = path.join(home, '.bridge');
  const file = path.join(bridge, 'plans.json');
  const now = Date.parse('2026-11-17T00:00:00Z');
  const plan = { id: 'crash-done', project: 'demo', status: 'completed', updatedAt: now - 10 * 24 * 60 * 60 * 1000, goal: 'old' };
  fs.mkdirSync(bridge);
  fs.writeFileSync(file, JSON.stringify({ version: 1, goals: [plan, { id: 'live', status: 'running', updatedAt: now, goal: 'stay' }] }));
  appendArchive(path.join(bridge, 'archive'), [plan]);
  const result = archivePlansFile({ file, now, olderThanMs: 7 * 24 * 60 * 60 * 1000 });
  assert.deepEqual(result.ids, ['crash-done']);
  const again = archivePlansFile({ file, now, olderThanMs: 7 * 24 * 60 * 60 * 1000 });
  assert.deepEqual(again.ids, []);
  const stored = fs.readFileSync(path.join(bridge, 'archive', 'plans-2026-11.jsonl'), 'utf8').trim().split('\n');
  assert.equal(stored.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).goals.map(goal => goal.id).join(','), 'live');
});

test('bridge archive runs locally when the daemon is down', async t => {
  const home = temp(t, 'bridge-archive-cli-');
  const root = path.join(home, 'repo');
  fs.mkdirSync(path.join(home, '.bridge'));
  fs.mkdirSync(root);
  const now = Date.now();
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 2, limits: { maxFollowups: 2, maxNoProgress: 2, maxMinutes: 30 },
    projects: { demo: { root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false } } } }));
  fs.writeFileSync(path.join(home, '.bridge', 'plans.json'), JSON.stringify({ version: 1, goals: [
    { id: 'old', project: 'demo', status: 'completed', updatedAt: now - 10 * 24 * 60 * 60 * 1000, goal: 'old' },
    { id: 'fresh', project: 'demo', status: 'needs_attention', updatedAt: now - 30 * 24 * 60 * 60 * 1000, goal: 'keep' }
  ] }));
  const cli = (...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('bin/bridge.mjs'), '--home', home, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
  const preview = await cli('archive', '--dry-run', '--older-than', '7d');
  assert.equal(preview.code, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout).ids, ['old']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.bridge', 'plans.json'), 'utf8')).goals.length, 2);
  const applied = await cli('archive', '--older-than', '7d');
  assert.equal(applied.code, 0, applied.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.bridge', 'plans.json'), 'utf8')).goals.map(goal => goal.id), ['fresh']);
});

test('a restart command is detached and killing its parent leaves this process alive', async t => {
  const dir = temp(t, 'bridge-restart-');
  const infoFile = path.join(dir, 'info.json');
  const exitFile = path.join(dir, 'logs', 'exit');
  const script = `
const fs = require('fs');
function chain(pid) {
  const seen = [];
  let current = pid;
  for (let i = 0; i < 30 && current > 1; i++) {
    let text;
    try { text = fs.readFileSync('/proc/' + current + '/status', 'utf8'); } catch (e) { break; }
    const match = text.match(/^PPid:\\s+(\\d+)/m);
    if (!match) break;
    current = Number(match[1]);
    seen.push(current);
  }
  return seen;
}
const info = { ppid: process.ppid, chain: chain(process.pid), marker: process.env.BRIDGE_SECRET_MARKER || null, genai: process.env.GENAI_ENV_FILE || null, visible: process.env.BRIDGE_VISIBLE || null };
fs.writeFileSync(process.argv[1], JSON.stringify(info));
console.log('restart-ok');
fs.writeFileSync(process.argv[2], '0');
const daemon = Number(process.env.BRIDGE_TEST_PID);
if (process.ppid > 1 && process.ppid !== daemon) { try { process.kill(process.ppid, 'SIGTERM'); } catch (e) {} }
`;
  process.env.BRIDGE_SECRET_MARKER = 'secret-marker';
  process.env.GENAI_ENV_FILE = 'C:\\secret\\.env';
  t.after(() => { delete process.env.BRIDGE_SECRET_MARKER; delete process.env.GENAI_ENV_FILE; });
  const env = cleanChildEnv(process.env, { unsetEnv: ['GENAI_ENV_FILE'] });
  env.BRIDGE_VISIBLE = 'yes';
  env.BRIDGE_TEST_PID = String(process.pid);
  let spawned;
  const result = await runDetachedCommand({ command: process.execPath, args: ['-e', script, infoFile, exitFile] }, dir, {
    env, timeoutMs: 8000, logDir: path.join(dir, 'logs'),
    onSpawn: options => { spawned = options; }
  });
  assert.equal(spawned.detached, true);
  assert.equal(spawned.windowsHide, true);
  assert.equal(spawned.stdio, 'ignore');
  const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
  assert.ok(info.ppid > 1);
  assert.notEqual(info.ppid, process.pid);
  assert.equal(info.chain.includes(process.pid), false);
  assert.equal(info.marker, null);
  assert.equal(info.genai, null);
  assert.equal(info.visible, 'yes');
  assert.match(result.output, /restart-ok/);
  assert.equal(result.output.includes('secret-marker'), false);
  assert.equal(result.detached, true);
  assert.equal(result.ok, true);
  assert.doesNotThrow(() => process.kill(process.pid, 0));
});
