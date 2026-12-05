import readline from 'node:readline';
import fs from 'node:fs';
const kind = process.argv[2];
if (process.argv.includes('--version')) { process.stdout.write('fixture-' + kind + '\n'); process.exit(0); }
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
let lastPrompt, promptRequest;
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', line => {
  const message = JSON.parse(line);
  if (!message.method || message.id === undefined) return;
  const reply = result => send({ id: message.id, result });
  if (message.method === 'initialize') {
    if (kind === 'dsh') {
      const patches = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8'));
      const guard = patches.flatMap(patch => patch.insert ?? []).find(item => item.id === 'bridge-path-guard').config;
      fs.writeFileSync(guard.readyFile, JSON.stringify({ nonce: guard.nonce, pid: process.pid }));
    }
    return reply(kind === 'dsh' ? { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } } : { protocolVersion: 1 });
  }
  if (message.method === 'account/read') return reply({ account: { type: 'chatgpt' } });
  if (message.method === 'thread/start') return reply({ thread: { id: 'stored-thread' } });
  if (message.method === 'session/new') return reply({ sessionId: 'acp-session' });
  if (message.method === 'session/set_config_option') return reply({ configOptions: [] });
  if (message.method === 'turn/interrupt' || message.method === 'shutdown') return reply({});
  if (message.method === 'turn/start') {
    reply({ turn: { id: 'remote-turn' } });
    setTimeout(() => {
      send({ method: 'item/agentMessage/delta', params: { threadId: 'stored-thread', delta: 'Codex fixture output' } });
      send({ method: 'turn/completed', params: { threadId: 'stored-thread', turn: { id: 'remote-turn', status: 'completed' } } });
    }, 10); return;
  }
  if (message.method === 'session/prompt') {
    if (kind === 'dsh') { lastPrompt = message.params; return reply({ messageId: 'accepted-not-completed' }); }
    promptRequest = message;
    if (message.params.prompt[0].text.includes('HANG')) return;
    setTimeout(() => {
      send({ method: 'session/update', params: { sessionId: 'acp-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OpenCode fixture output' } } } });
      send({ id: promptRequest.id, result: { stopReason: 'end_turn' } });
    }, 10); return;
  }
  if (message.method === 'session/wait') {
    setTimeout(() => {
      send({ method: 'session.event', params: { sessionId: lastPrompt.sessionId, event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'DSH fixture output' }] } } } } });
      send({ method: 'session.event', params: { sessionId: lastPrompt.sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } });
      reply({});
    }, 10); return;
  }
  send({ id: message.id, error: { code: -32601, message: 'Unknown fixture method' } });
});
lines.on('close', () => process.exit(0));
