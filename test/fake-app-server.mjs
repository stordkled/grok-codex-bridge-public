import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
let turn = 0;
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', line => {
  const m = JSON.parse(line);
  if (!m.method || m.id === undefined) return;
  if (m.method === 'initialize') send({ id: m.id, result: { userAgent: 'fake' } });
  else if (m.method === 'account/read') send({ id: m.id, result: { account: { type: 'chatgpt', planType: 'test' } } });
  else if (m.method === 'thread/start') send({ id: m.id, result: { thread: { id: 'fake-thread' } } });
  else if (m.method === 'turn/interrupt') send({ id: m.id, result: {} });
  else if (m.method === 'turn/start') {
    const id = 'turn-' + (++turn);
    send({ id: m.id, result: { turn: { id, status: 'inProgress' } } });
    setTimeout(() => {
      const text = m.params.input[0].text;
      if (text.includes('FAKE_FIX')) fs.writeFileSync(path.join(process.cwd(), 'sum.mjs'), 'export const sum = (a,b) => a+b;\n');
      send({ method: 'item/agentMessage/delta', params: { threadId: 'fake-thread', delta: 'Worker report: inspect actual checks.' } });
      send({ method: 'turn/completed', params: { threadId: 'fake-thread', turn: { id, status: 'completed' } } });
    }, 20);
  } else send({ id: m.id, error: { message: 'unknown method' } });
});
lines.on('close', () => process.exit(0));
