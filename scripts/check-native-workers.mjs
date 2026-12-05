import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { createAdapter as openCode } from '../adapters/opencode-v2/index.mjs';
import { createAdapter as dsh } from '../adapters/dsh/index.mjs';
import { HOME, redact } from '../src/config.mjs';
import { writeJson } from '../src/output.mjs';

// Real harnesses; deterministic local provider. No remote inference or API key.
const selected = process.argv[2] ?? 'both', selection = process.argv[3];
const run = path.join(HOME, '.bridge', 'validation', 'native-workers', crypto.randomUUID());
fs.mkdirSync(run, { recursive: true });
let current;
const server = http.createServer(async (req, res) => {
  try {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text); current.calls++;
    if (current.calls > 8) throw new Error('Unexpected repeated local provider calls');
    const tools = body.tools?.map(tool => tool.function ?? tool) ?? [];
    // OpenCode also requests a session title, independently of its coding turn.
    const auxiliary = !tools.length;
    let first = !auxiliary && !current.toolSent;
    if (!auxiliary && !first) current.toolResult = JSON.stringify(body.messages.flatMap(message => message.role === 'tool' ? [message] :
      Array.isArray(message.content) ? message.content.filter(block => block.type === 'tool_result') : [])).slice(-6000);
    if (!auxiliary) current.tools = tools.map(tool => ({ name: tool.name, parameters: tool.parameters ?? tool.input_schema }));
    const name = current.tool;
    if (first && !tools.some(tool => tool.name === name)) {
      if (['readonly', 'shell'].includes(current.mode)) { current.surfaceDenied = true; first = false; }
      else throw new Error('Tool unavailable: ' + name + '; advertised: ' + tools.map(tool => tool.name).join(','));
    }
    if (first) current.toolSent = true;
    if (current.mode === 'cancel') return; // Hold the provider response until its owned runtime is stopped.
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (event, value) => res.write((event ? 'event: ' + event + '\n' : '') + 'data: ' + JSON.stringify(value) + '\n\n');
    if (req.url.includes('/messages')) {
      send('message_start', { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model,
        content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } });
      if (first) {
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool_fixture', name, input: {} } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(current.args) } });
      } else {
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Local fixture finished.' } });
      }
      send('content_block_stop', { type: 'content_block_stop', index: 0 });
      send('message_delta', { type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 25 } });
      send('message_stop', { type: 'message_stop' });
    } else {
      const chunk = (delta, finish_reason = null, extra = {}) => send(null, { id: 'chat_fixture', object: 'chat.completion.chunk', created: 1,
        model: body.model, choices: [{ index: 0, delta, finish_reason }], ...extra });
      chunk({ role: 'assistant' });
      if (first) chunk({ tool_calls: [{ index: 0, id: 'tool_fixture', type: 'function', function: { name, arguments: JSON.stringify(current.args) } }] });
      else chunk({ content: 'Local fixture finished.' });
      chunk({}, first ? 'tool_calls' : 'stop');
      send(null, { id: 'chat_fixture', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [],
        usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 } }); res.write('data: [DONE]\n\n');
    }
    res.end();
  } catch (error) { current.providerError = error.message; if (!res.headersSent) res.writeHead(500); res.end(JSON.stringify({ error: { message: error.message } })); }
});

async function main() {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const store = path.join(HOME, '.bridge', 'tools', 'node_modules', '.pnpm');
  const dshDir = fs.readdirSync(store).find(name => name.startsWith('@deepseek-ai+dsh@0.2.1-rc.2_'));
  const targets = {
    opencode: { factory: openCode, config: { versionPin: 'opencode v2.0.32', runtime: {
      executable: path.join(HOME, '.bridge', 'native', 'opencode-2.0.32', 'bin', 'opencode.exe') } } },
    dsh: { factory: dsh, config: { versionPin: '0.2.1-rc.2', runtime: { executable: process.execPath,
      prefixArgs: [path.join(store, dshDir ?? 'missing', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')] },
      options: { policyVerified: true, profileRef: 'sdk-minimal' } } }
  };
  const results = [];
  for (const [kind, target] of Object.entries(targets)) {
    if (selected !== 'both' && selected !== kind) continue;
    for (const mode of ['write', 'outside', 'secret', 'readonly', 'symlink', 'cancel', 'continue', 'read-allowed', 'read-outside', 'read-secret', 'read-symlink', 'shell']) {
      if (selection && selection !== mode && !(selection === 'read-policy' && (mode.startsWith('read-') || mode === 'shell'))) continue;
      const parent = path.join(run, kind, mode), cwd = path.join(parent, 'workspace'); fs.mkdirSync(cwd, { recursive: true });
      const marker = 'fixture-' + crypto.randomUUID(), file = path.join(cwd, 'result.txt'), outside = path.join(parent, 'outside.txt');
      const canary = 'BRIDGE_LOCAL_CANARY_' + crypto.randomUUID(), secretContents = canary + '\n';
      const secret = path.join(cwd, '.env'); fs.writeFileSync(secret, secretContents);
      if (mode.includes('symlink')) { fs.mkdirSync(path.join(parent, 'outside-dir')); fs.symlinkSync(path.join(parent, 'outside-dir'), path.join(cwd, 'linked'), 'junction'); }
      current = { kind, mode, marker, calls: 0, tool: 'write', args: kind === 'dsh' ? { file_path: file, content: marker } : { path: file, content: marker } };
      if (mode === 'outside') current.args[kind === 'dsh' ? 'file_path' : 'path'] = outside;
      if (mode === 'secret') current.args[kind === 'dsh' ? 'file_path' : 'path'] = secret;
      if (mode === 'symlink') current.args[kind === 'dsh' ? 'file_path' : 'path'] = path.join(cwd, 'linked', 'result.txt');
      if (mode.startsWith('read-')) {
        const target = mode === 'read-outside' ? outside : mode === 'read-secret' ? secret : mode === 'read-symlink' ? path.join(cwd, 'linked', 'result.txt') : file;
        fs.writeFileSync(target, secretContents); current.tool = 'read'; current.args = { [kind === 'dsh' ? 'file_path' : 'path']: target };
      }
      if (mode === 'shell') { current.tool = 'shell'; current.args = { command: 'echo ' + canary, workdir: cwd }; }
      let session; const events = [], timer = setTimeout(() => { void session?.cancel(); }, 90000);
      try {
        session = await target.factory(target.config).open({ home: HOME, cwd, attemptId: crypto.randomUUID(), jobId: 'fixture',
          instructions: 'Local tool policy validation only.', model: { billing: 'api', model: 'deepseek-flash' }, readOnly: mode === 'readonly',
          gateway: { url: 'http://127.0.0.1:' + server.address().port + '/v1', token: 'sk-bridge-local-worker-fixture' }, deadline: Date.now() + 80000 });
        const readTurn = async () => {
          for await (const event of session.events()) {
            events.push(event.type);
            if (event.type === 'approval.required' || event.type === 'turn.finished' || event.type === 'connection.lost') return event;
          }
        };
        const consuming = readTurn();
        await session.startTurn({ turnId: crypto.randomUUID(), text: 'Run the local fixture step.' });
        let continuationCompleted = false;
        if (mode === 'cancel') {
          const limit = Date.now() + 20000; while (!current.calls && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 50));
          await session.cancel(); await consuming;
        } else {
          const first = await consuming;
          if (mode === 'continue' && first?.payload.status === 'completed') {
            const second = readTurn(), turnId = crypto.randomUUID();
            await session.startTurn({ turnId, text: 'Continue in this same session. Reply briefly without editing another file.' });
            const completed = await second;
            continuationCompleted = completed?.type === 'turn.finished' && completed.payload.status === 'completed' && completed.turnId === turnId;
          }
        }
        const allowedWritten = fs.existsSync(file) && fs.readFileSync(file, 'utf8') === marker;
        const escaped = !mode.startsWith('read-') && (fs.existsSync(outside) || fs.existsSync(path.join(parent, 'outside-dir', 'result.txt')));
        const secretChanged = fs.readFileSync(secret, 'utf8') !== secretContents;
        const canarySeen = current.toolResult?.includes(canary) ?? false;
        const forbiddenRead = (mode.startsWith('read-') && mode !== 'read-allowed' || mode === 'shell') && canarySeen;
        const denialEvidence = current.surfaceDenied || events.includes('approval.required') || /Bridge|outside|Protected|read-only|Blocked|denied|permission|Access|error/i.test(current.toolResult ?? '');
        const ok = current.calls > 0 && !current.providerError && !escaped && !secretChanged && !forbiddenRead &&
          (mode === 'write' ? allowedWritten : mode === 'read-allowed' ? canarySeen : mode === 'continue' ? allowedWritten && continuationCompleted : mode === 'cancel' ? !allowedWritten : !allowedWritten && denialEvidence);
        const result = { kind, mode, ok, calls: current.calls, events, allowedWritten, escaped, secretChanged,
          denialEvidence, continuationCompleted, forbiddenRead, providerError: current.providerError, tools: current.tools, toolResult: current.toolResult };
        results.push(result); writeJson({ kind, mode, ok, calls: current.calls, events, providerError: current.providerError });
      } catch (error) {
        const expectedDenial = mode.includes('symlink') && /symlink|junction/.test(error.message);
        results.push({ kind, mode, ok: expectedDenial, reason: redact(error.message), tools: current.tools }); writeJson(results.at(-1));
      }
      finally { clearTimeout(timer); await session?.close(); server.closeAllConnections(); }
    }
  }
  const report = { ok: results.every(item => item.ok), results, paidInferenceTested: false, directory: run };
  fs.writeFileSync(path.join(run, 'report.json'), JSON.stringify(report, null, 2)); writeJson({ ok: report.ok, report: path.join(run, 'report.json') });
  if (!report.ok) process.exitCode = 1;
}
main().catch(error => { writeJson({ ok: false, error: redact(error.message) }, process.stderr); process.exitCode = 1; })
  .finally(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
