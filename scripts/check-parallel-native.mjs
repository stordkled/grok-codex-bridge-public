import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { HOME, redact } from '../src/config.mjs';
import { Registry } from '../src/harness/registry.mjs';
import { Coordinator } from '../src/core/coordinator.mjs';
import { MeteredGateway } from '../src/core/gateway.mjs';
import { git, gitText } from '../src/core/workspaces.mjs';
import { writeJson } from '../src/output.mjs';

// Live Codex subscription + real OpenCode binary with LOCAL fixture inference.
// Paid validation must instead use the registered demo and shared budget.
const home = path.join(HOME, '.bridge', 'validation', 'parallel-native', crypto.randomUUID());
const root = path.join(home, 'repo'); fs.mkdirSync(root, { recursive: true });
let toolSent = false, fixtureCalls = 0, coordinator, timer;
const server = http.createServer(async (req, res) => {
  let text = ''; for await (const chunk of req) text += chunk;
  const body = JSON.parse(text), tools = body.tools ?? []; fixtureCalls++;
  if (fixtureCalls > 12) { res.writeHead(500); res.end(); return; }
  const call = tools.some(tool => tool.function?.name === 'write') && !toolSent;
  if (call) toolSent = true;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id: 'local-parallel-fixture', object: 'chat.completion.chunk',
    created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
  chunk({ role: 'assistant' });
  if (call) chunk({ tool_calls: [{ index: 0, id: 'local-write', type: 'function', function: { name: 'write',
    arguments: JSON.stringify({ path: 'README.md', content: 'Parallel OpenCode fixture completed.\n' }) } }] });
  else chunk({ content: 'Local fixture finished.' });
  chunk({}, call ? 'tool_calls' : 'stop');
  res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 } }) + '\n\n');
  res.end('data: [DONE]\n\n');
});
async function main() {
  if (process.argv.includes('--paid')) throw new Error('Use the registered demo and shared production budget for paid validation; this script is local-provider only');
  await git(root, ['init', '-b', 'main']); await git(root, ['config', 'user.name', 'Bridge validation']); await git(root, ['config', 'user.email', 'bridge@localhost']);
  fs.writeFileSync(path.join(root, 'sum.mjs'), 'export const sum = (a, b) => a - b;\n');
  fs.writeFileSync(path.join(root, 'sum.test.mjs'), "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { sum } from './sum.mjs'; test('sum', () => assert.equal(sum(2,3), 5));\n");
  fs.writeFileSync(path.join(root, 'README.md'), 'Pending OpenCode fixture.\n');
  await git(root, ['add', '.']); await git(root, ['commit', '-m', 'Isolated validation baseline']);
  const registryConfig = JSON.parse(fs.readFileSync(path.join(HOME, 'harnesses.json'), 'utf8'));
  Object.assign(registryConfig.harnesses['opencode-v2'], { enabled: true, versionPin: 'opencode v2.0.32',
    runtime: { executable: path.join(HOME, '.bridge', 'native', 'opencode-2.0.32', 'bin', 'opencode.exe') } });
  const config = { home, maxConcurrent: 5, limits: { maxFollowups: 10, maxNoProgress: 3, maxMinutes: 15 }, projects: {
    demo: { root, checks: [{ command: '$node', args: ['--test', 'sum.test.mjs'] }],
      checkProfiles: { docs: [{ command: '$node', args: ['--check', 'sum.mjs'] }] }, publish: { enabled: false } }
  } };
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  coordinator = new Coordinator(config, new Registry(HOME, registryConfig), {
    credential: async () => 'local-fixture-only',
    gatewayFactory: (ledger, options) => new MeteredGateway(ledger, { ...options, upstream: 'http://127.0.0.1:' + server.address().port })
  });
  const goal = coordinator.submit({ project: 'demo', requestId: 'native-parallel-' + crypto.randomUUID(),
    goal: 'Fix sum.mjs to add two values, leave sum.test.mjs unchanged, and set README.md to exactly "Parallel OpenCode fixture completed." followed by a newline. Make no other changes.',
    tasks: [{ id: 'logic', role: 'complex', goal: 'Change sum.mjs so sum(a,b) returns a+b. Do not modify README.md or the tests.' },
      { id: 'docs', role: 'light', checkProfile: 'docs', goal: 'Set README.md to exactly "Parallel OpenCode fixture completed." followed by a newline. Do not change sum.mjs or sum.test.mjs.' }] });
  let last = '', maxSlots = 0, supervisorRetries = 0;
  timer = setInterval(() => {
    maxSlots = Math.max(maxSlots, coordinator.capacity.held.size);
    const state = goal.status + ':' + goal.tasks.map(task => task.id + '=' + task.status + '/' + task.phase).join(',');
    if (state !== last) { last = state; writeJson({ state, slots: coordinator.capacity.held.size }); }
  }, 1000);
  const deadline = Date.now() + 12 * 60000;
  while (Date.now() < deadline) {
    if (goal.status === 'awaiting_review') {
      await coordinator.review({ id: goal.id, decision: 'complete', expectedRevision: goal.reviewToken, message: 'Native validation: both isolated task commits and integrated tests have independent Codex approval.' });
    }
    const waiting = goal.tasks.find(task => task.status === 'awaiting_review');
    if (waiting && ['review', 'integration_review'].includes(waiting.phase) && /verdict|Reviewer transport/.test(waiting.reason ?? '') && supervisorRetries < 2) {
      supervisorRetries++;
      await coordinator.review({ id: goal.id, taskId: waiting.id, decision: 'continue', expectedRevision: waiting.attemptId,
        message: 'Retry review of the existing candidate without editing source. Return the exact candidate commit and the required JSON schema.' });
    } else if (goal.status === 'completed' || goal.status === 'needs_attention' || waiting) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const report = { ok: goal.status === 'completed', status: goal.status, reason: goal.reason, home, fixtureCalls, maxSlots, supervisorRetries,
    codex: 'actual subscription inference', opencode: 'actual binary, local fixture inference', paidDeepSeekTested: false,
    tasks: goal.tasks.map(({ id, status, reason, commit, reviewedCommit, checks, response, workerSnapshot, reviewerSnapshot }) =>
      ({ id, status, reason, commit, reviewedCommit, checks, response, workerSnapshot, reviewerSnapshot })),
    publication: goal.publication, head: await gitText(root, ['rev-parse', 'HEAD']) };
  fs.writeFileSync(path.join(home, 'report.json'), JSON.stringify(report, null, 2)); writeJson(report);
  if (!report.ok) process.exitCode = 1;
}
main().catch(error => { writeJson({ ok: false, error: redact(error.message), home }, process.stderr); process.exitCode = 1; })
  .finally(async () => { clearInterval(timer); await coordinator?.shutdown(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
