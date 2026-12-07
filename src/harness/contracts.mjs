import crypto from 'node:crypto';
import { redact } from '../config.mjs';
export const API_VERSION = 'bridge.harness/v1';
export const requiredCapabilities = ['turnCompletion', 'stopOwnedJob', 'modelSelection'];
export function checkAdapter(adapter) {
  if (adapter?.apiVersion !== API_VERSION || !adapter.id || !adapter.adapterVersion ||
      typeof adapter.probe !== 'function' || typeof adapter.open !== 'function') throw new Error('Invalid harness adapter contract');
  return adapter;
}
export function checkProbe(probe, paid = false) {
  if (!probe?.ok) throw new Error(probe?.reason ?? 'Harness preflight failed');
  for (const name of requiredCapabilities) {
    if (probe.capabilities?.[name] !== 'supported') throw new Error('Required harness capability unavailable: ' + name);
  }
  if (paid && probe.capabilities?.meteredGateway !== 'supported') throw new Error('Paid harness requires the metered gateway');
}
export function checkSession(session) {
  if (!session?.handle || typeof session.handle.sessionId !== 'string' || !session.handle.sessionId ||
      ['startTurn', 'events', 'cancel', 'close'].some(method => typeof session[method] !== 'function')) throw new Error('Invalid harness session contract');
  return session;
}
export function checkEvent(event) {
  const types = ['turn.started', 'message.delta', 'message.final', 'artifact.available', 'approval.required', 'usage.recorded', 'turn.finished', 'connection.lost'];
  if (event.apiVersion !== API_VERSION || typeof event.eventId !== 'string' || !event.eventId || event.eventId.length > 128 ||
      !Number.isSafeInteger(event.sequence) || event.sequence < 1 || !types.includes(event.type) || !event.payload || typeof event.payload !== 'object') {
    throw new Error('Invalid harness event contract');
  }
  if (event.type.startsWith('message.') && typeof event.payload.text !== 'string') throw new Error('Invalid harness message payload');
  if (event.type === 'turn.finished' && !['completed', 'failed', 'cancelled'].includes(event.payload.status)) throw new Error('Invalid harness completion payload');
  return event;
}
export class EventQueue {
  constructor(context) { this.context = context; this.queue = []; this.waiters = []; this.ended = false; this.sequence = 0; }
  push(type, payload = {}, turnId = this.turnId) {
    if (this.ended) return;
    const value = { apiVersion: API_VERSION, eventId: crypto.randomUUID(), jobId: this.context.jobId,
      attemptId: this.context.attemptId, turnId, sequence: ++this.sequence, type, payload };
    if (this.waiters.length) this.waiters.shift()({ value, done: false });
    else {
      if (this.queue.length >= 1000) {
        // A broken/overactive adapter must stop its own job, not throw from a
        // process stdout callback and crash every other job in the daemon.
        this.queue = [{ ...value, type: 'connection.lost', payload: { reason: 'Harness event queue overflow' } }];
        this.end(); return;
      }
      this.queue.push(value);
    }
  }
  end() { this.ended = true; for (const resolve of this.waiters.splice(0)) resolve({ done: true }); }
  [Symbol.asyncIterator]() { return this; }
  next() {
    if (this.queue.length) return Promise.resolve({ value: this.queue.shift(), done: false });
    if (this.ended) return Promise.resolve({ done: true });
    return new Promise(resolve => this.waiters.push(resolve));
  }
}
export const WORKER_ENV_ALLOW = /^(?:PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|LANG|LC_ALL|TERM)$/i;
export function workerEnvironment(extra = {}) {
  // API credentials and control tokens are not inherited by a worker.
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => WORKER_ENV_ALLOW.test(key))),
    GIT_TERMINAL_PROMPT: '0', ...extra };
}
export function safeError(error) { return redact(error?.message ?? error).slice(0, 1000); }
