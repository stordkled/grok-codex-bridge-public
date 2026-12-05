import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { BudgetLedger } from '../src/core/budget.mjs';
import { MeteredGateway } from '../src/core/gateway.mjs';
import { Capacity } from '../src/core/store.mjs';
import { Workspaces, git, gitText } from '../src/core/workspaces.mjs';
import { workerEnvironment, EventQueue } from '../src/harness/contracts.mjs';
import { removeTempDir } from './tmp.mjs';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-core-'));
  t.after(() => {
    assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('bridge-core-')); removeTempDir(home);
  });
  return home;
}
const pools = { deepseek: { currency: 'USD', amount: 5, autoTopUp: false, timezone: 'Asia/Tokyo' } };
test('one monthly pool reserves concurrent requests and persists uncertain requests across restart', t => {
  const home = fixture(t), file = path.join(home, 'usage.json');
  const ledger = new BudgetLedger(file, pools, { now: () => Date.UTC(2026, 9, 31, 16) });
  assert.equal(ledger.period(), '2026-11');
  const first = ledger.reserve('deepseek', 'opencode', 3);
  ledger.reserve('deepseek', 'dsh', 2);
  assert.throws(() => ledger.reserve('deepseek', 'third', 0.001), /exhausted/);
  ledger.settle(first, { prompt_tokens: 1000000, completion_tokens: 1000000 }, { input: .3, output: 1.2 });
  assert.equal(ledger.status('deepseek').chargedOrReserved, 3.5);
  const restarted = new BudgetLedger(file, pools, { now: () => Date.UTC(2026, 9, 31, 16) });
  assert.equal(restarted.status('deepseek').uncertain, 1);
  assert.throws(() => restarted.reserve('deepseek', 'next', .01), /Uncertain/);
});
test('private gateway enforces model, authenticates, meters provider usage and hides provider key from workers', async t => {
  const home = fixture(t), ledger = new BudgetLedger(path.join(home, 'budget.json'), pools);
  let calls = 0;
  const gateway = await new MeteredGateway(ledger, { providerKey: 'real-key-not-for-worker', pool: 'deepseek', jobId: 'job',
    fetchFn: async (url, request) => {
      calls++; assert.equal(request.headers.authorization, 'Bearer real-key-not-for-worker');
      const body = JSON.parse(request.body); assert.equal(body.max_tokens, 999999);
      return new Response(JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 20 } }), { headers: { 'content-type': 'application/json' } });
    } }).start();
  t.after(() => gateway.close());
  const request = body => fetch(gateway.url + '/chat/completions', { method: 'POST', headers: {
    authorization: 'Bearer ' + gateway.token }, body: JSON.stringify(body) });
  assert.equal((await request({ model: 'wrong', messages: [] })).status, 502);
  assert.equal(calls, 0);
  const reply = await request({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'Hello' }], max_tokens: 999999 });
  assert.equal(reply.status, 200); await reply.text();
  assert.equal(calls, 1); assert.equal(ledger.status('deepseek').uncertain, 0);
  assert.ok(ledger.status('deepseek').chargedOrReserved > 0);
  assert.equal(ledger.store.value.reservations[0].model, 'deepseek-flash');
  assert.equal(ledger.store.value.reservations[0].providerReportedCost, null);
  assert.equal(ledger.store.value.reservations[0].costSource, 'conservative-token-rate-estimate');
  assert.equal((await fetch(gateway.url + '/chat/completions', { method: 'POST', body: '{}' })).status, 403);
});
test('gateway marks missing usage uncertain and prevents any further provider calls', async t => {
  const home = fixture(t), ledger = new BudgetLedger(path.join(home, 'budget.json'), pools); let calls = 0;
  const gateway = await new MeteredGateway(ledger, { providerKey: 'test-key', pool: 'deepseek', jobId: 'job', fetchFn: async () => {
    calls++; return new Response(JSON.stringify({ choices: [] }));
  } }).start(); t.after(() => gateway.close());
  const request = () => fetch(gateway.url + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + gateway.token },
    body: JSON.stringify({ model: 'deepseek-flash', messages: [] }) });
  await (await request()).text();
  assert.equal((await request()).status, 502); assert.equal(calls, 1); assert.equal(ledger.status('deepseek').uncertain, 1);
});
test('five slots include stop-pending leases and worker environment excludes API credentials', () => {
  const capacity = new Capacity(5); for (let i = 0; i < 5; i++) assert.equal(capacity.acquire(String(i)), true);
  assert.equal(capacity.acquire('extra'), false); capacity.release('0'); assert.equal(capacity.acquire('extra'), true);
  process.env.BRIDGE_TEST_SECRET_KEY = 'private';
  assert.equal(workerEnvironment().BRIDGE_TEST_SECRET_KEY, undefined); delete process.env.BRIDGE_TEST_SECRET_KEY;
});
test('DSH Messages streams merge input/output usage while removing private session uploads', async t => {
  const home = fixture(t), ledger = new BudgetLedger(path.join(home, 'usage.json'), pools);
  const gateway = await new MeteredGateway(ledger, { providerKey: 'real-key', pool: 'deepseek', jobId: 'dsh',
    fetchFn: async (url, request) => {
      assert.match(url, /\/anthropic\/v1\/messages$/); assert.equal(request.headers['x-api-key'], 'real-key');
      assert.equal(JSON.parse(request.body).dsh_session_log, undefined);
      const stream = 'data: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":1}}}\n\n' +
        'data: {"type":"message_delta","usage":{"output_tokens":25}}\n\n' +
        'data: {"type":"message_stop"}\n\n';
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    } }).start(); t.after(() => gateway.close());
  const reply = await fetch(gateway.url.replace(/\/v1$/, '') + '/anthropic/v1/messages', { method: 'POST',
    headers: { 'x-api-key': gateway.token }, body: JSON.stringify({ model: 'deepseek-flash', messages: [], stream: true, dsh_session_log: 'PRIVATE' }) });
  assert.equal(reply.status, 200); await reply.text();
  assert.equal(ledger.status('deepseek').uncertain, 0);
  assert.equal(ledger.store.value.reservations[0].usage.output, 25);
  assert.equal(ledger.store.value.reservations[0].usage.input, 12);
});
test('two isolated worktrees can edit in parallel, integrate, preserve baseline and refuse dirty originals', async t => {
  const home = fixture(t), root = path.join(home, 'repo'); fs.mkdirSync(root);
  const project = { root, publish: { enabled: false } };
  await git(root, ['init', '-b', 'main']); await git(root, ['config', 'user.name', 'Test']); await git(root, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(root, 'a.txt'), 'a'); fs.writeFileSync(path.join(root, 'b.txt'), 'b');
  await git(root, ['add', '.']); await git(root, ['commit', '-m', 'initial']);
  const manager = new Workspaces(home), goal = { id: 'goal', ...await manager.preflight(project) };
  const a = await manager.create(project, goal, 'a'), b = await manager.create(project, goal, 'b');
  fs.writeFileSync(path.join(a.path, 'a.txt'), 'A'); fs.writeFileSync(path.join(b.path, 'b.txt'), 'B');
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'a');
  const ca = await manager.seal(a, goal.id, 'first'), cb = await manager.seal(b, goal.id, 'second');
  const merged = await manager.create(project, goal, 'integration');
  assert.equal((await manager.integrateCandidate(merged, ca.commit)).ok, true);
  assert.equal((await manager.integrateCandidate(merged, cb.commit)).ok, true);
  const candidate = await manager.seal(merged, goal.id, 'integrated');
  await manager.apply(project, goal, candidate.commit);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'B');
  assert.equal(await gitText(root, ['rev-parse', 'refs/bridge/backups/goal']), goal.baseHead);
  fs.writeFileSync(path.join(root, 'a.txt'), 'personal change');
  await assert.rejects(manager.preflight(project), /uncommitted changes/);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'personal change');
});

test('incomplete or errored provider streams retain uncertain billing even when partial usage exists', async t => {
  const cases = [
    { messages: true, stream: 'data: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":0}}}\n\n' },
    { messages: true, stream: 'data: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":0}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":25}}\n\n' },
    { messages: false, stream: 'data: {"usage":{"prompt_tokens":12,"completion_tokens":25}}\n\n' },
    { messages: false, stream: 'data: {"usage":{"prompt_tokens":12,"completion_tokens":25}}\n\ndata: {"error":{"message":"lost stream"}}\n\ndata: [DONE]\n\n' }
  ];
  for (const item of cases) {
    const home = fixture(t), ledger = new BudgetLedger(path.join(home, 'budget.json'), pools); let calls = 0;
    const gateway = await new MeteredGateway(ledger, { providerKey: 'test-key', pool: 'deepseek', jobId: 'stream-test',
      fetchFn: async () => { calls++; return new Response(item.stream, { headers: { 'content-type': 'text/event-stream' } }); } }).start();
    const request = () => fetch(item.messages ? gateway.url.replace(/\/v1$/, '') + '/anthropic/v1/messages' : gateway.url + '/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer ' + gateway.token }, body: JSON.stringify({ model: 'deepseek-flash', messages: [], stream: true }) });
    try {
      await (await request()).text();
      assert.equal(ledger.status('deepseek').uncertain, 1, JSON.stringify(item));
      assert.equal((await request()).status, 502); assert.equal(calls, 1);
    } finally { await gateway.close(); }
  }
});

test('Chat final usage and stream terminator settle successfully without requiring a trailing newline', async t => {
  const home = fixture(t), ledger = new BudgetLedger(path.join(home, 'budget.json'), pools);
  const gateway = await new MeteredGateway(ledger, { providerKey: 'test-key', pool: 'deepseek', jobId: 'complete-stream', fetchFn: async () =>
    new Response('data: {"usage":{"prompt_tokens":12,"completion_tokens":25}}\n\ndata: [DONE]', { headers: { 'content-type': 'text/event-stream' } }) }).start();
  t.after(() => gateway.close());
  await (await fetch(gateway.url + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + gateway.token },
    body: JSON.stringify({ model: 'deepseek-flash', messages: [], stream: true }) })).text();
  assert.equal(ledger.status('deepseek').uncertain, 0); assert.equal(ledger.store.value.reservations[0].state, 'settled');
});
