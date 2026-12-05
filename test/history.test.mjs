import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { HistoryReader, historyText, summarizeTurns } from '../src/history.mjs';
import { removeTempDir } from './tmp.mjs';

function setup(t, responses) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-history-test-'));
  const root = path.join(home, 'project'), other = path.join(home, 'other');
  fs.mkdirSync(root); fs.mkdirSync(other);
  t.after(() => {
    assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('bridge-history-test-'));
    removeTempDir(home);
  });
  const calls = [];
  const rpc = new EventEmitter();
  rpc.initialize = async () => { calls.push({ method: 'initialize' }); };
  rpc.request = async (method, params) => {
    calls.push({ method, params });
    return responses(method, params, { root, other, rpc });
  };
  rpc.write = message => calls.push({ method: 'reply', message });
  rpc.close = async () => calls.push({ method: 'close' });
  const reader = new HistoryReader({ codex: { executable: 'auto' }, projects: { project: { root } } },
    { rpcFactory: () => rpc });
  return { reader, root, other, calls };
}

test('history list filters registered roots and includes app-server threads without starting turns', async t => {
  const { reader, calls, root } = setup(t, (method, params, context) => {
    assert.equal(method, 'thread/list');
    assert.ok(params.sourceKinds.includes('appServer'));
    assert.ok(params.cwd.includes(context.root));
    assert.equal(params.useStateDbOnly, true);
    return { data: [{ id: 'allowed', cwd: context.root, name: 'example-app fix' },
      { id: 'forbidden', cwd: context.other, name: 'Other private project' }], nextCursor: 'opaque-page-2' };
  });
  const result = await reader.list('project');
  assert.equal(result.readOnly, true);
  assert.deepEqual(result.threads.map(thread => thread.id), ['allowed']);
  assert.equal(result.nextCursor, 'opaque-page-2');
  assert.deepEqual(calls.map(call => call.method), ['initialize', 'thread/list', 'close']);
  assert.ok(root);
  await assert.rejects(reader.list('not-registered'), /registered project/);
  await assert.rejects(reader.list('project', { limit: 51 }), /limit/);
});

test('history rejects cross-project reads before requesting message contents and still closes', async t => {
  const { reader, calls } = setup(t, (method, params, context) => {
    assert.equal(method, 'thread/read');
    assert.equal(params.includeTurns, false);
    return { thread: { id: 'other', cwd: context.other } };
  });
  await assert.rejects(reader.read('project', 'other'), /does not belong/);
  assert.deepEqual(calls.map(call => call.method), ['initialize', 'thread/read', 'close']);
});

test('history pages only requested turns and omits command/tool secrets and hidden reasoning', async t => {
  const secret = 'sk-' + 'a'.repeat(25);
  const { reader, calls } = setup(t, (method, params, context) => {
    if (method === 'thread/read') return { thread: { id: 'stored', cwd: context.root, name: 'Saved work' } };
    assert.equal(method, 'thread/turns/list');
    assert.equal(params.cursor, 'older');
    assert.equal(params.limit, 2);
    return { data: [{ id: 'turn-1', status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: 'Fix page. api_key=' + secret }] },
      { type: 'agentMessage', text: 'Updated the page and checked it.' },
      { type: 'fileChange', changes: [{ path: 'public/app.js', kind: { type: 'update' }, diff: 'UNEXPOSED_DIFF' }] },
      { type: 'commandExecution', command: 'echo COMMAND_SECRET', aggregatedOutput: 'OUTPUT_SECRET', status: 'completed' },
      { type: 'mcpToolCall', arguments: { apiKey: 'TOOL_SECRET' } },
      { type: 'reasoning', summary: ['PRIVATE_REASONING'] }
    ] }], nextCursor: 'next' };
  });
  const result = await reader.read('project', 'stored', { limit: 2, cursor: 'older' });
  const text = JSON.stringify(result);
  for (const forbidden of [secret, 'COMMAND_SECRET', 'OUTPUT_SECRET', 'TOOL_SECRET', 'PRIVATE_REASONING', 'UNEXPOSED_DIFF']) {
    assert.ok(!text.includes(forbidden));
  }
  assert.match(text, /REDACTED/);
  assert.equal(result.turns[0].commands.completed, 1);
  assert.equal(result.turns[0].fileChanges[0].path, 'public/app.js');
  assert.equal(result.nextCursor, 'next');
  assert.ok(!calls.some(call => /thread\/(start|resume)|turn\/start/.test(call.method)));
});

test('history masks common credentials, drops ambient browser context and bounds returned text', () => {
  const value = '<in-app-browser-context>private browsing</in-app-browser-context>\nFix button. ' +
    'AQ.' + 'a'.repeat(40) + '\n-----BEGIN PRIVATE KEY-----\nprivate\n-----END PRIVATE KEY-----';
  const clean = historyText(value);
  assert.ok(!clean.includes('private browsing'));
  assert.ok(!clean.includes('a'.repeat(40)));
  assert.ok(!clean.includes('\nprivate\n'));
  const turns = summarizeTurns(Array.from({ length: 20 }, (_, i) => ({ id: String(i), items:
    Array.from({ length: 50 }, () => ({ type: 'agentMessage', text: 'x'.repeat(10000) })) })));
  assert.ok(turns.reduce((sum, turn) => sum + turn.assistantMessages.join('').length, 0) <= 48000);
  assert.ok(turns.some(turn => turn.truncated));
});

test('history rejects unexpected server requests without approvals or execution', async t => {
  const { reader, calls } = setup(t, (method, params, context) => {
    context.rpc.emit('request', { id: 99, method: 'item/commandExecution/requestApproval' });
    return { data: [] };
  });
  await reader.list('project');
  const reply = calls.find(call => call.method === 'reply').message;
  assert.equal(reply.id, 99);
  assert.equal(reply.error.code, -32601);
  assert.match(reply.error.message, /read-only/);
});
