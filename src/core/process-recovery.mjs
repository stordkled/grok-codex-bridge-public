import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';

const run = (command, args, env) => new Promise((resolve, reject) => {
  execFile(command, args, { windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', ...(env ? { env } : {}) },
    (error, stdout) => { if (error) reject(error); else resolve(stdout); });
});

const WINDOWS_LIST = "Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId,$_.ParentProcessId,$_.CreationDate.ToUniversalTime().ToString('o') } }";

export function parseProcessList(text) {
  const list = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const time = Date.parse(match[3]);
    if (!Number.isFinite(time)) continue;
    list.push({ pid: Number(match[1]), ppid: Number(match[2]), startedAt: new Date(time).toISOString() });
  }
  return list;
}

const WINDOWS_COMMANDS = "Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { ($_.ProcessId,$_.ParentProcessId,$_.CreationDate.ToUniversalTime().ToString('o'),($_.CommandLine -replace '[\\r\\n\\t]',' ')) -join [char]9 } }";

// An empty command line means the OS did not let us read it, so it is null.
export function parseCommandList(text) {
  const list = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = line.match(/^(\d+)\t(\d+)\t([^\t]+)\t?(.*)$/) ??
      line.trim().match(/^(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s*(.*)$/);
    if (!match) continue;
    const time = Date.parse(match[3]);
    if (!Number.isFinite(time)) continue;
    list.push({ pid: Number(match[1]), ppid: Number(match[2]), startedAt: new Date(time).toISOString(), commandLine: match[4].trim() || null });
  }
  return list;
}

export const processTools = {
  async list() {
    const text = process.platform === 'win32'
      ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', WINDOWS_LIST])
      : await run('ps', ['-A', '-o', 'pid=,ppid=,lstart='], { ...process.env, LC_ALL: 'C' });
    const list = parseProcessList(text);
    // An empty table cannot prove that a worker has exited.
    if (!list.length) throw new Error('Process list is unavailable');
    return list;
  },
  async commands() {
    const text = process.platform === 'win32'
      ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', WINDOWS_COMMANDS])
      : await run('ps', ['-A', '-ww', '-o', 'pid=,ppid=,lstart=,args='], { ...process.env, LC_ALL: 'C' });
    const list = parseCommandList(text);
    if (!list.length) throw new Error('Process list is unavailable');
    return list;
  },
  async startTime(pid) {
    if (!Number.isInteger(pid) || pid < 1) return null;
    if (process.platform === 'win32') {
      const cmd = `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId,$_.ParentProcessId,$_.CreationDate.ToUniversalTime().ToString('o') } }`;
      const text = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', cmd]);
      return parseProcessList(text).find(item => item.pid === pid)?.startedAt ?? null;
    }
    const text = await run('ps', ['-p', String(pid), '-o', 'pid=,ppid=,lstart='], { ...process.env, LC_ALL: 'C' });
    return parseProcessList(text).find(item => item.pid === pid)?.startedAt ?? null;
  },
  async kill(pid) {
    if (process.platform === 'win32') await run('taskkill.exe', ['/PID', String(pid), '/F']);
    else process.kill(pid, 'SIGKILL');
  }
};

export async function processStartTime(pid, tools = processTools) {
  if (!Number.isInteger(pid) || pid < 1) return null;
  try {
    if (typeof tools.startTime === 'function') return await tools.startTime(pid);
    return (await tools.list()).find(item => item.pid === pid)?.startedAt ?? null;
  } catch { return null; }
}

const at = value => Date.parse(value);

// Children must start after their parent. This rejects a child whose recorded
// parent PID has since been reused by another process.
function descendants(list, parent, upperBound, found) {
  for (const child of list) {
    if (child.ppid !== parent.pid || found.has(child.pid)) continue;
    if (at(child.startedAt) < at(parent.startedAt) || at(child.startedAt) >= upperBound) continue;
    found.set(child.pid, child);
    descendants(list, child, Infinity, found);
  }
}

export function workerTree(list, pid, startedAt) {
  const found = new Map();
  const root = list.find(item => item.pid === pid);
  if (root && root.startedAt === startedAt) {
    found.set(root.pid, root);
    descendants(list, root, Infinity, found);
  } else {
    // The worker is gone or its PID was reused. Only children that started
    // before the reuse can belong to the original worker.
    descendants(list, { pid, startedAt }, root ? at(root.startedAt) : Infinity, found);
  }
  return [...found.values()];
}

// The token is random and identifies one launch. It carries no credential.
export const newSpawnToken = () => 'bridge-spawn-' + crypto.randomBytes(16).toString('hex');

// The token goes in argv[0] because harness CLIs reject unknown arguments and
// Windows cannot read another process's environment. The path still ends in
// the real program name, for tools that dispatch on it.
export const spawnArgv0 = (executable, token) => token + '/../' + path.basename(String(executable));

const hasSpawnToken = (commandLine, token) => String(commandLine ?? '').replace(/^"/, '').startsWith(token + '/../');
const CLOCK_SKEW_MS = 1000;

// Settles a launch that was recorded but never got a saved PID. `gone` means
// the full table proves no such process exists; `killed` means it was found by
// token and its exit confirmed. Anything else must stay quarantined.
export async function resolveSpawnMarker(marker, { tools = processTools, ...options } = {}) {
  if (!marker?.token || !Number.isFinite(marker.intentAt) || typeof tools.commands !== 'function') return { outcome: 'unverified' };
  let list;
  try { list = await tools.commands(); } catch { return { outcome: 'unconfirmed' }; }
  if (!list.length) return { outcome: 'unconfirmed' };
  const earliest = marker.intentAt - CLOCK_SKEW_MS;
  const matches = list.filter(item => hasSpawnToken(item.commandLine, marker.token));
  if (matches.some(item => at(item.startedAt) < earliest)) return { outcome: 'unverified' };
  if (!matches.length) {
    // An unreadable child of the old daemon could be this worker.
    const unreadable = list.some(item => item.commandLine === null && item.ppid === marker.daemonPid && at(item.startedAt) >= earliest);
    return { outcome: unreadable ? 'unverified' : 'gone' };
  }
  for (const item of matches) {
    const result = await terminateWorkerTree({ pid: item.pid, startedAt: item.startedAt }, { tools, ...options });
    if (!['gone', 'killed'].includes(result.outcome)) return result;
  }
  return { outcome: 'killed' };
}

// Waits between ownership rechecks. The last value repeats.
export const RECOVERY_RETRY_MS = Object.freeze([5000, 15000, 30000, 60000, 300000]);

// Reruns a recovery check after a transient failure. `run` resolves to true
// when another attempt is needed. Each key has at most one timer or run.
export class RecoveryRetries {
  constructor(delays = RECOVERY_RETRY_MS) {
    this.delays = delays; this.entries = new Map(); this.active = new Set(); this.closed = false;
  }
  schedule(key, run) {
    if (this.closed || this.entries.has(key)) return;
    const entry = { attempt: 0, timer: null };
    this.entries.set(key, entry);
    this.arm(key, entry, run);
  }
  arm(key, entry, run) {
    const delay = this.delays[Math.min(entry.attempt, this.delays.length - 1)];
    entry.attempt++;
    entry.timer = setTimeout(() => {
      const pass = Promise.resolve().then(run).catch(() => true).then(again => {
        if (this.closed || this.entries.get(key) !== entry) return;
        if (again) this.arm(key, entry, run); else this.entries.delete(key);
      }).finally(() => this.active.delete(pass));
      this.active.add(pass);
    }, delay);
    entry.timer.unref?.();
  }
  async close() {
    this.closed = true;
    for (const entry of this.entries.values()) clearTimeout(entry.timer);
    this.entries.clear();
    await Promise.all([...this.active]);
  }
}

// Finds the live processes a finished command left behind. A process counts
// only if it names a known parent and started while that parent was known to
// hold the PID, so a reused PID cannot pull in an unrelated process.
export function ownedProcesses(root, snapshots) {
  const key = item => item.pid + '@' + item.startedAt;
  const rootEntry = { pid: root.pid, startedAt: new Date(root.from).toISOString(), startedMs: root.from, until: root.until };
  const known = new Map();
  const byPid = new Map([[rootEntry.pid, [rootEntry]]]);
  const indexEntry = entry => {
    let bucket = byPid.get(entry.pid);
    if (!bucket) { bucket = []; byPid.set(entry.pid, bucket); }
    bucket.push(entry);
  };
  for (const { at: seenAt, list } of snapshots) {
    for (const item of list) {
      const entry = known.get(key(item));
      if (entry) entry.until = Math.max(entry.until, seenAt);
    }
    for (let grew = true; grew;) {
      grew = false;
      for (const item of list) {
        if (item.pid === root.pid || known.has(key(item))) continue;
        const candidates = byPid.get(item.ppid);
        if (!candidates) continue;
        const started = at(item.startedAt);
        const parent = candidates.find(entry => started >= entry.startedMs && started <= entry.until);
        if (!parent) continue;
        const entry = { pid: item.pid, startedAt: item.startedAt, startedMs: started, until: seenAt };
        known.set(key(item), entry);
        indexEntry(entry);
        grew = true;
      }
    }
  }
  const last = snapshots.at(-1)?.list ?? [];
  return last.filter(item => known.has(key(item))).map(item => ({ pid: item.pid, startedAt: item.startedAt }));
}

// Stops a worker only when its PID and recorded start time both match.
// `gone` and `killed` mean exit was confirmed. Other outcomes keep the lease.
export async function terminateWorkerTree({ pid, startedAt }, { tools = processTools, timeoutMs = 10000, pollMs = 200, selfPid = process.pid } = {}) {
  if (!Number.isInteger(pid) || pid < 1 || pid === selfPid || !Number.isFinite(at(startedAt))) return { outcome: 'unverified' };
  const deadline = Date.now() + timeoutMs;
  const tracked = new Map();
  let killed = false;
  for (;;) {
    let list;
    try { list = await tools.list(); } catch { return { outcome: 'unconfirmed' }; }
    for (const item of workerTree(list, pid, startedAt)) tracked.set(item.pid, item);
    for (const item of [...tracked.values()]) {
      const current = list.find(entry => entry.pid === item.pid);
      if (!current || current.startedAt !== item.startedAt) { tracked.delete(item.pid); continue; }
      const found = new Map();
      descendants(list, current, Infinity, found);
      for (const child of found.values()) tracked.set(child.pid, child);
    }
    if (tracked.has(selfPid)) return { outcome: 'unverified' };
    if (!tracked.size) return { outcome: killed ? 'killed' : 'gone' };
    if (Date.now() >= deadline) return { outcome: 'unconfirmed', remaining: [...tracked.keys()] };
    await Promise.all([...tracked.keys()].reverse().map(item => Promise.resolve().then(() => tools.kill(item)).catch(() => {})));
    killed = true;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}
