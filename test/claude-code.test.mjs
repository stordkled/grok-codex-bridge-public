import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAdapter, claudeArgs } from '../adapters/claude-code/index.mjs';
import { checkAdapter, checkProbe, checkSession, checkEvent } from '../src/harness/contracts.mjs';
import { removeTempDir } from './tmp.mjs';

const config = { runtime: { executable: process.execPath, prefixArgs: [path.resolve('test/fake-claude.mjs')] }, versionPin: 'fixture-claude' };
const subscription = { provider: 'anthropic-account', model: 'sonnet', billing: 'subscription' };
function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-claude-'));
  t.after(() => { assert.ok(path.basename(dir).startsWith('bridge-claude-')); removeTempDir(dir); });
  return dir;
}
async function run(t, overrides = {}, turn = {}) {
  const dir = home(t);
  const adapter = checkAdapter(createAdapter(config));
  const session = checkSession(await adapter.open({ home: dir, cwd: dir, jobId: 'one', attemptId: 'attempt-1', instructions: 'Fixture.',
    model: subscription, deadline: Date.now() + 20000, ...overrides }));
  const events = [];
  const consume = (async () => { for await (const event of session.events()) { checkEvent(event); events.push(event); if (event.type === 'turn.finished') return; } })();
  await session.startTurn({ turnId: 'turn-1', text: 'Inspect fixture', ...turn }); await consume;
  assert.equal((await session.cancel({ reason: 'test', deadlineMs: 2000 })).stopped, true);
  return { dir, events, record: JSON.parse(fs.readFileSync(path.join(dir, 'fake-claude-args.json'), 'utf8')) };
}

test('claude-code probe reports version drift and admits a subscription worker', async () => {
  const probe = await createAdapter(config).probe();
  checkProbe(probe, false); assert.equal(probe.version, 'fixture-claude');
  assert.throws(() => checkProbe(probe, true), /gateway/);
  const updated = await createAdapter({ ...config, versionPin: 'other' }).probe();
  assert.equal(updated.ok, true); assert.equal(updated.version, 'fixture-claude'); assert.equal(updated.pinnedVersion, 'other');
  assert.equal((await createAdapter({ ...config, versionPin: 'other', runtime: { ...config.runtime, strictVersion: true } }).probe()).ok, false);
});

test('claude-code work turn normalizes stream-json and keeps the write policy in the worktree', async t => {
  const { events, record } = await run(t);
  assert.deepEqual(events.map(event => event.type), ['turn.started', 'message.delta', 'message.final', 'turn.finished']);
  assert.equal(events.at(-1).payload.status, 'completed');
  assert.ok(events.every(event => event.jobId === 'one' && event.attemptId === 'attempt-1' && event.turnId === 'turn-1'));
  assert.equal(record.hasApiKey, false);
  assert.ok(record.prompt.startsWith('Fixture.') && record.prompt.endsWith('Inspect fixture'));
  const args = record.args;
  for (const flag of ['-p', '--restricted', '--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  assert.ok(!args.includes('--dangerously-skip-permissions') && !args.includes('bypassPermissions'));
  assert.ok(!args[args.indexOf('--tools') + 1].split(',').includes('Bash'));
  assert.match(args[args.indexOf('--disallowedTools') + 1], /Edit\(\.\/\.git\/\*\*\)/);
});

test('claude-code review turn is read-only and returns the structured verdict', async t => {
  const schema = { type: 'object', properties: { approved: { type: 'boolean' } }, required: ['approved'] };
  const { events, record } = await run(t, { readOnly: true }, { outputSchema: schema });
  assert.deepEqual(JSON.parse(events.find(event => event.type === 'message.final').payload.text), { approved: true, commit: 'abc', issues: [] });
  const args = record.args;
  assert.deepEqual(JSON.parse(args[args.indexOf('--json-schema') + 1]), schema);
  assert.ok(!args[args.indexOf('--tools') + 1].split(',').some(tool => ['Edit', 'Write', 'WebFetch'].includes(tool)));
  const allowed = args[args.indexOf('--allowedTools') + 1];
  assert.match(allowed, /Bash\(git diff:\*\)/); assert.doesNotMatch(allowed, /Bash,|Bash$/);
});

test('claude-code refuses billed routes, runtime access and continuation', async t => {
  const dir = home(t), adapter = createAdapter(config);
  const base = { home: dir, cwd: dir, jobId: 'one', attemptId: 'a', instructions: '', model: subscription };
  await assert.rejects(adapter.open({ ...base, model: { ...subscription, billing: 'api' } }), /subscription/);
  await assert.rejects(adapter.open({ ...base, gateway: { url: 'http://127.0.0.1:1/v1', token: 'x' } }), /gateway/);
  await assert.rejects(adapter.open({ ...base, runtimeAccess: { root: dir } }), /runtime access/);
  await assert.rejects(createAdapter(config, { loginCheck: () => { throw new Error('must use the claude.ai subscription login'); } }).open(base), /claude\.ai/);
  const { events } = await run(t, {}, { text: 'USE_API_KEY' });
  assert.equal(events.at(-1).payload.status, 'failed'); assert.match(events.at(-1).payload.reason, /API-key/);
  const session = await adapter.open(base);
  await session.startTurn({ turnId: 't', text: 'x' });
  await assert.rejects(session.startTurn({ turnId: 't2', text: 'y' }), /one-shot/);
  await session.close();
});

test('claude-code reports subscription rate limits and stops its own hung process', async t => {
  const limited = await run(t, {}, { text: 'RATE_LIMIT' });
  assert.equal(limited.events.at(-1).payload.status, 'failed'); assert.match(limited.events.at(-1).payload.reason, /rate limit/);
  assert.equal(limited.events.at(-1).payload.rateLimit.type, 'five_hour');
  assert.equal(limited.events.at(-1).payload.rateLimit.resetAt, 1793503200 * 1000);
  const dir = home(t), adapter = createAdapter(config);
  const session = await adapter.open({ home: dir, cwd: dir, jobId: 'one', attemptId: 'a', instructions: '', model: subscription });
  await session.startTurn({ turnId: 't', text: 'HANG' });
  await new Promise(resolve => setTimeout(resolve, 500));
  const pid = session.handle.processId; assert.ok(pid);
  assert.equal((await session.cancel({ reason: 'test', deadlineMs: 2000 })).stopped, true);
  assert.throws(() => process.kill(pid, 0));
});