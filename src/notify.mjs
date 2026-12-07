import fs from 'node:fs';
import path from 'node:path';
import { redact } from './config.mjs';
import { appendLog, DEFAULT_LOG_MAX_BYTES, DEFAULT_LOG_KEEP } from './maintenance.mjs';

export const BRIDGE_VERSION = '0.2.0';
export const DEFAULT_NOTIFY_EVENTS = ['plan_started', 'task_awaiting_review', 'plan_awaiting_complete', 'needs_attention',
  'paused_rate_limit', 'resumed', 'plan_completed', 'plan_cancelled', 'deploy_succeeded', 'deploy_failed', 'daemon_restarted', 'auto_continue'];

const EVENT_MAP = {
  prepared: 'plan_started', ready_for_completion: 'plan_awaiting_complete', changes_requested: 'task_awaiting_review',
  task_awaiting_review: 'task_awaiting_review', rate_limit_scheduled: 'paused_rate_limit', rate_limit_resumed: 'resumed',
  supervisor_resume_attention: 'resumed', followup_extended: 'resumed', completed: 'plan_completed',
  auto_continue: 'auto_continue',
  deploy_succeeded: 'deploy_succeeded', deploy_failed: 'deploy_failed', application_failed: 'needs_attention',
  shutdown_unconfirmed: 'needs_attention'
};

export function webhookEventName(goal, type) {
  if (type === 'stopped') return goal?.status === 'cancelled' ? 'plan_cancelled' : 'needs_attention';
  return EVENT_MAP[type] ?? null;
}

export function notifyBody({ event, planId = null, project = null, status = null, taskId = null, reason = null, at = Date.now() }) {
  return { event, planId, project, status, taskId, reason: reason == null ? null : redact(String(reason)).slice(0, 500), at, bridgeVersion: BRIDGE_VERSION };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function normalizeWebhook(input) {
  if (input == null) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('notify.webhook must be an object');
  if (typeof input.url !== 'string' || !/^https?:\/\//.test(input.url)) throw new Error('notify.webhook.url must be an http(s) URL');
  let parsed;
  try { parsed = new URL(input.url); } catch { throw new Error('notify.webhook.url must be an http(s) URL'); }
  if (parsed.username || parsed.password) throw new Error('notify.webhook.url must not embed credentials');
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('notify.webhook.url must use https:// for non-loopback hosts');
  }
  if (input.keyFile !== undefined && (typeof input.keyFile !== 'string' || !input.keyFile || /[\r\n]/.test(input.keyFile))) throw new Error('notify.webhook.keyFile must be a path');
  if (input.keyEnv !== undefined && (typeof input.keyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(input.keyEnv))) throw new Error('notify.webhook.keyEnv must be an environment variable name');
  if (!input.keyFile && !input.keyEnv) throw new Error('notify.webhook requires keyFile or keyEnv');
  const keyHeader = input.keyHeader ?? 'Authorization';
  const keyPrefix = input.keyPrefix ?? 'Bearer ';
  if (typeof keyHeader !== 'string' || !keyHeader || /[\r\n:]/.test(keyHeader)) throw new Error('notify.webhook.keyHeader is invalid');
  if (typeof keyPrefix !== 'string' || /[\r\n]/.test(keyPrefix)) throw new Error('notify.webhook.keyPrefix is invalid');
  const events = input.events ?? DEFAULT_NOTIFY_EVENTS;
  if (!Array.isArray(events) || events.some(name => typeof name !== 'string' || !name)) throw new Error('notify.webhook.events must be an array of names');
  return { url: input.url, keyFile: input.keyFile, keyEnv: input.keyEnv, keyHeader, keyPrefix, events };
}

function readKey(webhook, env, home) {
  if (webhook.keyFile) {
    try {
      const target = path.isAbsolute(webhook.keyFile) ? webhook.keyFile : path.resolve(home, webhook.keyFile);
      const text = fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '').trim();
      if (!text) throw new Error('empty');
      return text;
    } catch { throw new Error('notify key file could not be read'); }
  }
  const text = env[webhook.keyEnv];
  if (typeof text !== 'string' || !text.trim()) throw new Error('notify key env is empty');
  return text.trim();
}

function hideKey(text, key) {
  const hidden = key ? String(text).split(key).join('[REDACTED]') : String(text);
  return redact(hidden).slice(0, 300);
}

export function createNotifier(config, { fetchImpl = globalThis.fetch, env = process.env, delays = [200, 800, 2000], debounceMs = 2000, timeoutMs = 15000, now = () => Date.now() } = {}) {
  const webhook = config?.notify?.webhook ?? null;
  const file = path.join(config.home, '.bridge', 'notify-failed.jsonl');
  const recent = new Map();
  const pending = new Set();
  const noop = { observe() {}, emit() {}, drain() { return Promise.resolve(); },
    test() { return Promise.resolve({ ok: false, skipped: true, reason: 'notify.webhook is not configured' }); } };
  if (!webhook) return noop;
  const allowed = new Set(webhook.events);
  function pruneRecent(stamp) {
    if (recent.size < 200) return;
    for (const [k, ts] of recent) {
      if (stamp - ts >= debounceMs) recent.delete(k);
    }
  }
  function deadLetter(body, error, key) {
    const line = JSON.stringify({ at: now(), event: body.event, planId: body.planId, error: hideKey(error?.message ?? error, key), attempts: 3 });
    appendLog(file, line, { maxBytes: config.maintenance?.logMaxBytes ?? DEFAULT_LOG_MAX_BYTES, keep: config.maintenance?.logKeep ?? DEFAULT_LOG_KEEP });
  }
  async function deliver(body, { force = false } = {}) {
    if (!force && !allowed.has(body.event)) return { skipped: true };
    const keyId = [body.event, body.planId, body.taskId, body.status].join('\0');
    const stamp = now();
    if (!force && recent.has(keyId) && stamp - recent.get(keyId) < debounceMs) return { debounced: true };
    pruneRecent(stamp);
    recent.set(keyId, stamp);
    let key;
    try { key = readKey(webhook, env, config.home); }
    catch (error) { deadLetter(body, error, null); return { ok: false }; }
    const headers = { 'content-type': 'application/json', [webhook.keyHeader]: webhook.keyPrefix + key };
    const payload = JSON.stringify(body);
    let last;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetchImpl(webhook.url, { method: 'POST', headers, body: payload, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        if (response.ok) return { ok: true };
        last = new Error('notify webhook status ' + response.status);
      } catch (error) { last = error; }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, delays[attempt] ?? 0));
    }
    deadLetter(body, last, key);
    return { ok: false };
  }
  return {
    observe(goal, type, detail = {}) {
      const name = webhookEventName(goal, type);
      if (!name) return;
      this.emit(notifyBody({ event: name, planId: goal?.id ?? null, project: goal?.project ?? null, status: goal?.status ?? null,
        taskId: detail.task ?? null, reason: detail.reason ?? goal?.reason ?? null }));
    },
    emit(body, options = {}) {
      const run = deliver(body, options).catch(error => { deadLetter(body, error, null); return { ok: false }; });
      if (options.wait) return run;
      pending.add(run); void run.finally(() => pending.delete(run));
      return run;
    },
    drain() { return Promise.all([...pending]).then(() => {}); },
    test() { return this.emit(notifyBody({ event: 'notify_test', status: 'test' }), { wait: true, force: true }); }
  };
}
