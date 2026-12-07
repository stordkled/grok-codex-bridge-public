import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { redact } from './config.mjs';
import { killTree } from './publish.mjs';
import { spawnArgv0 } from './core/process-recovery.mjs';
import { resolveHarnessRuntime } from './harness/runtime-resolve.mjs';
import { BRIDGE_VERSION } from './notify.mjs';

export const CODEX_CANDIDATES = process.platform === 'win32' ?
  ['%LOCALAPPDATA%\\OpenAI\\Codex\\bin\\*\\codex.exe', 'PATH:codex'] : ['PATH:codex'];
// 'auto' picks the newest working Codex among the desktop app's hash
// directories and PATH, so a Codex update never leaves a stale path behind.
export function findCodex(configured = 'auto') {
  if (configured && configured !== 'auto') return configured;
  const resolved = resolveHarnessRuntime({ runtime: { candidates: CODEX_CANDIDATES } });
  return resolved.ok ? resolved.executable : 'codex';
}

export class CodexRpc extends EventEmitter {
  constructor({ executable = 'auto', args, cwd, timeoutMs = 30000, env, spawnToken } = {}) {
    super();
    this.nextId = 1;
    this.pending = new Map();
    this.timeoutMs = timeoutMs;
    this.buffer = '';
    this.stderr = '';
    this.closed = false;
    const file = findCodex(executable);
    this.child = spawn(file, args ?? ['app-server', '--listen', 'stdio://'], {
      cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      ...(spawnToken ? { argv0: spawnArgv0(file, spawnToken) } : {})
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => this.consume(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => { this.stderr = redact((this.stderr + chunk).slice(-4000)); });
    this.child.stdin.on('error', error => this.fail(error));
    this.child.on('error', error => this.fail(error));
    this.child.on('exit', (code, signal) => {
      this.closed = true;
      this.fail(new Error('Codex exited (' + code + '/' + signal + '): ' + this.stderr));
      this.emit('closed', { code, signal });
    });
  }
  fail(error) {
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear();
    this.emit('fault', error);
  }
  consume(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > 16 * 1024 * 1024) {
      this.fail(new Error('Codex protocol message exceeded limit')); this.close(); return;
    }
    let start = 0, end;
    while ((end = this.buffer.indexOf('\n', start)) >= 0) {
      const line = this.buffer.slice(start, end);
      start = end + 1;
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { this.fail(new Error('Invalid Codex JSON message')); continue; }
      if (message.method) {
        // A listener fault must stop this connection, never escape the stdout callback and crash the daemon.
        try { this.emit(message.id === undefined ? 'notification' : 'request', message); } catch (error) { this.fail(error); }
      } else if (this.pending.has(message.id)) {
        const request = this.pending.get(message.id); this.pending.delete(message.id);
        clearTimeout(request.timer);
        message.error ? request.reject(new Error(redact(message.error.message))) : request.resolve(message.result);
      }
    }
    if (start > 0) this.buffer = this.buffer.slice(start);
  }
  write(message) {
    if (this.closed || this.child.stdin.destroyed) throw new Error('Codex connection is closed');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }
  notify(method, params = {}) { this.write({ method, params }); }
  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('Codex connection is closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id); reject(new Error('Codex request timed out: ' + method));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ method, params, id }); } catch (error) {
        clearTimeout(timer); this.pending.delete(id); reject(error);
      }
    });
  }
  // Answering a peer request is best effort: after the worker exits (or while stdout is still draining)
  // there is nobody to answer, so drop it and return false instead of throwing out of an event handler.
  respond(message) {
    if (this.closed || this.child.stdin.destroyed) return false;
    try { this.write(message); return true; } catch { return false; }
  }
  reply(id, result) { return this.respond({ id, result }); }
  async initialize() {
    const result = await this.request('initialize', {
      clientInfo: { name: 'grok_codex_bridge', title: 'Grok Codex Bridge', version: BRIDGE_VERSION }
    });
    this.notify('initialized');
    return result;
  }
  async close() {
    if (this.closing) return this.closing;
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.closed = true;
    this.fail(new Error('Codex connection closed'));
    this.child.stdin.end();
    this.closing = new Promise(resolve => {
      const timer = setTimeout(() => { if (this.child.exitCode === null) killTree(this.child); }, 2000);
      const finish = () => { clearTimeout(timer); resolve(); };
      this.child.once('exit', finish);
      this.child.once('error', finish);
      if (!this.child.pid) finish();
    });
    return this.closing;
  }
}
