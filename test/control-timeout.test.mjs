import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { bindControlSocket } from '../src/service.mjs';

test('a control request keeps its socket while the handler runs past the idle timeout', async t => {
  const token = 'idle-token';
  const server = net.createServer(socket => bindControlSocket(socket, {
    token, idleMs: 200,
    dispatch: () => new Promise(resolve => setTimeout(() => resolve({ slow: true }), 500))
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => new Promise(resolve => server.close(resolve)));
  const started = Date.now();
  const reply = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('error', reject);
    socket.on('data', chunk => { buffer += chunk; });
    socket.on('connect', () => socket.write(JSON.stringify({ token, op: 'slow' }) + '\n'));
    socket.on('end', () => { try { resolve(JSON.parse(buffer)); } catch (error) { reject(error); } });
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.result.slow, true);
  assert.ok(Date.now() - started >= 450);
});
