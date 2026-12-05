import fs from 'node:fs';
import crypto from 'node:crypto';
import { appendLog, readLogLines, DEFAULT_LOG_MAX_BYTES, DEFAULT_LOG_KEEP } from './maintenance.mjs';

const ACKNOWLEDGE_USAGE = 'Use deploy acknowledge DEPLOY_ID --reason TEXT';
const UNRESOLVED_REASON = 'Daemon stopped before the deploy finished. The checkout and database may be mid-deploy or mid-rollback.';

// Append-only history. The latest line for an id is the current record.
// A deploy still marked running when the process starts was killed with the
// previous daemon, so it is closed as interrupted and the project lock drops.
// The exception is a deploy the daemon was still draining at shutdown: its state
// is unknown, so its project stays locked until an operator acknowledges it.
// Those locks live in a sidecar file because log rotation can drop old records.
export class DeployLog {
  constructor(file, { now = () => Date.now(), maxBytes = DEFAULT_LOG_MAX_BYTES, keep = DEFAULT_LOG_KEEP } = {}) {
    this.file = file; this.now = now; this.maxBytes = maxBytes; this.keep = keep;
    this.byId = new Map(); this.order = []; this.running = new Map();
    this.lockFile = file + '.locks.json'; this.held = new Map();
    this.load();
  }
  load() {
    if (fs.existsSync(this.lockFile)) {
      // Unreadable lock state must stop startup rather than admit a deploy.
      try { this.held = new Map(Object.entries(JSON.parse(fs.readFileSync(this.lockFile, 'utf8')))); }
      catch { throw new Error('Deploy lock file is unreadable: ' + this.lockFile); }
    }
    for (const line of readLogLines(this.file, this.keep)) {
      try { this.remember(JSON.parse(line)); } catch { /* ignore a torn final line */ }
    }
    for (const id of [...this.running.values()]) {
      if (this.byId.get(id).shutdownPending) { this.hold(id); continue; }
      this.update(id, { status: 'interrupted', ok: false, reason: 'Daemon restarted before the deploy finished', finishedAt: this.now() });
    }
  }
  remember(record) {
    if (!record?.deployId) return;
    this.byId.set(record.deployId, record);
    if (!this.order.includes(record.deployId)) this.order.push(record.deployId);
    if (record.status === 'running') this.running.set(record.project, record.deployId);
    else if (this.running.get(record.project) === record.deployId) this.running.delete(record.project);
  }
  append(record) {
    appendLog(this.file, JSON.stringify(record), { maxBytes: this.maxBytes, keep: this.keep });
    this.remember(record);
  }
  writeLocks() {
    const temp = this.lockFile + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(this.held)), { mode: 0o600 });
    try { fs.renameSync(temp, this.lockFile); } finally { fs.rmSync(temp, { force: true }); }
  }
  // The lock is written first, so a crash here can only leave the project locked.
  hold(id, reason = UNRESOLVED_REASON) {
    const current = this.byId.get(id);
    if (!current) throw new Error('Unknown deploy');
    this.held.set(current.project, id);
    this.writeLocks();
    return this.update(id, { status: 'interrupted', ok: false, reason, needsManual: true, manualReason: current.manualReason ?? reason,
      lockHeld: true, finishedAt: this.now() });
  }
  release(id, reason) {
    const entry = [...this.held].find(([, heldId]) => heldId === id);
    if (!entry) throw new Error('Deploy does not hold a project lock: ' + id);
    const record = this.byId.has(id)
      ? this.update(id, { lockHeld: false, lockReleasedAt: this.now(), lockReleaseReason: reason })
      : { deployId: id, project: entry[0], lockHeld: false };
    this.held.delete(entry[0]);
    this.writeLocks();
    return record;
  }
  start(record) {
    if (this.held.has(record.project)) {
      const deployId = this.held.get(record.project);
      const error = new Error('Project is locked by interrupted deploy ' + deployId + '. Inspect it, then run: deploy acknowledge ' + deployId + ' --reason TEXT');
      error.deployId = deployId;
      throw error;
    }
    if (this.running.has(record.project)) {
      const error = new Error('A deploy is already running for this project');
      error.deployId = this.running.get(record.project);
      throw error;
    }
    this.append({ ...record, status: 'running' });
    return this.byId.get(record.deployId);
  }
  update(id, patch) {
    const current = this.byId.get(id);
    if (!current) throw new Error('Unknown deploy');
    const next = { ...current, ...patch, deployId: id };
    this.append(next);
    return next;
  }
  get(id) { return this.byId.get(id) ?? null; }
  latest() { const id = this.order.at(-1); return id ? this.byId.get(id) : null; }
}

export function parseDeployAcknowledge(list) {
  const [id, flag, reason, ...rest] = list;
  if (!id || id.startsWith('--') || flag !== '--reason' || !reason?.trim() || reason.startsWith('--') || rest.length) throw new Error(ACKNOWLEDGE_USAGE);
  return { id, reason };
}

export async function waitForDeploy(read, { timeoutMs = 30 * 60 * 1000, intervalMs = 1000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const start = Date.now();
  for (;;) {
    const record = await read();
    if (record && record.status && record.status !== 'running') return record;
    if (Date.now() - start >= timeoutMs) throw new Error('Deploy wait timed out');
    await sleep(intervalMs);
  }
}
