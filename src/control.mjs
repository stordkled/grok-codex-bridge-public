import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { endpoint } from './config.mjs';

export const controlFile = home => path.join(home, '.bridge', 'control.json');
export function authenticated(provided, expected) {
  const a = Buffer.from(typeof provided === 'string' ? provided : '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function send(home, op, args = {}, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let control;
    try { control = JSON.parse(fs.readFileSync(controlFile(home), 'utf8')); } catch {
      reject(new Error('Bridge is not running. Run bridge.cmd start first.')); return;
    }
    const socket = net.createConnection(endpoint(home));
    let buffer = '', settled = false;
    const done = (error, value) => {
      if (settled) return; settled = true; clearTimeout(timer); socket.destroy();
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => done(new Error('Bridge request timed out')), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify({ token: control.token, op, args }) + '\n'));
    socket.on('error', error => done(new Error('Bridge connection failed: ' + error.message)));
    socket.on('end', () => { if (!settled) done(new Error('Bridge closed before replying')); });
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 4 * 1024 * 1024) { done(new Error('Bridge response too large')); return; }
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try {
        const reply = JSON.parse(buffer.slice(0, end));
        reply.ok ? done(null, reply.result) : done(new Error(reply.error ?? 'Bridge request failed'));
      } catch (error) { done(error); }
    });
  });
}
