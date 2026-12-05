import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { serve } from '../src/service.mjs';
import { send } from '../src/control.mjs';
import { git } from '../src/core/workspaces.mjs';
import { removeTempDir } from './tmp.mjs';

test('registered external adapter completes a plan through the authenticated service endpoints', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ipc-plan-')), root = path.join(home, 'repo'); fs.mkdirSync(root);
  let service;
  t.after(async () => {
    await service?.stop(); assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('bridge-ipc-plan-')); removeTempDir(home);
  });
  await git(root, ['init', '-b', 'main']); await git(root, ['config', 'user.name', 'Test']); await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(root, 'source.txt'), 'before'); await git(root, ['add', '.']); await git(root, ['commit', '-m', 'baseline']);
  fs.mkdirSync(path.join(home, 'adapters'));
  const contracts = pathToFileURL(path.resolve('src/harness/contracts.mjs')).href;
  const moduleText = `import fs from 'node:fs';import path from 'node:path';import {EventQueue} from ${JSON.stringify(contracts)};
export function createAdapter(){return {apiVersion:'bridge.harness/v1',id:'external-test',adapterVersion:'1',
async probe(){return {ok:true,version:'1',capabilities:{turnCompletion:'supported',stopOwnedJob:'supported',modelSelection:'supported'}}},
async open(context){const q=new EventQueue(context);return {handle:{sessionId:'fixture'},events:()=>q,
async startTurn(request){q.turnId=request.turnId;q.push('turn.started');
if(context.readOnly){const commit=request.text.match(/Candidate: ([a-f0-9]+)/)[1];q.push('message.final',{text:JSON.stringify({approved:true,commit,issues:[]})})}
else fs.writeFileSync(path.join(context.cwd,'source.txt'),'after');q.push('turn.finished',{status:'completed'});return {turnId:request.turnId}},
async cancel(){q.end();return {stopped:true}},async close(){q.end()}}}}}\n`;
  fs.writeFileSync(path.join(home, 'adapters', 'fixture.mjs'), moduleText);
  fs.writeFileSync(path.join(home, 'harnesses.json'), JSON.stringify({ schemaVersion: 'bridge.registry/v1',
    harnesses: { external: { enabled: true, module: './adapters/fixture.mjs', versionPin: '1' } },
    models: { local: { billing: 'free' } }, workers: { external: { harness: 'external', modelProfile: 'local' } },
    roles: { complex: { default: 'external' }, review: { default: 'external' }, integrate: { default: 'external' } }, budgetPools: {} }));
  fs.writeFileSync(path.join(home, 'bridge.config.json'), JSON.stringify({ maxConcurrent: 5,
    limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 60 }, codex: { executable: 'auto' }, projects: {
      project: { root, checks: [{ command: '$node', args: ['-e', 'process.exit(0)'] }], publish: { enabled: false } } } }));
  service = await serve(home);
  assert.equal((await send(home, 'ping')).multiHarness, true);
  const goal = await send(home, 'plan-submit', { project: 'project', requestId: 'ipc-plan', goal: 'Update source.txt to after' });
  let state;
  const waitFor = async accept => {
    const deadline = Date.now() + 60000;
    do {
      state = await send(home, 'plan-status', { id: goal.id });
      if (accept(state.status)) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    } while (Date.now() < deadline);
  };
  await waitFor(status => status === 'awaiting_review' || status === 'needs_attention');
  assert.equal(state.status, 'awaiting_review', JSON.stringify(state));
  assert.equal(fs.readFileSync(path.join(root, 'source.txt'), 'utf8'), 'before');
  await send(home, 'plan-review', { id: goal.id, decision: 'complete', expectedRevision: state.reviewToken, message: 'Requested change checked and reviewed' });
  await waitFor(status => ['completed', 'needs_attention'].includes(status));
  assert.equal(state.status, 'completed', JSON.stringify(state));
  assert.equal(fs.readFileSync(path.join(root, 'source.txt'), 'utf8'), 'after');
});
