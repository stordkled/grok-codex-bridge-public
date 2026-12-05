import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const DEFAULT_HEARTBEAT_MS = 15000;
export const DEFAULT_STALE_MS = 90000;

export const heartbeatFile = home => path.join(home, '.bridge', 'heartbeat.json');
export const lockFile = home => path.join(home, '.bridge', 'daemon.lock');
export const claimFile = home => path.join(home, '.bridge', 'daemon.claim');
const controlPath = home => path.join(home, '.bridge', 'control.json');

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

export function commandLine(pid) {
  if (!Number.isInteger(pid) || pid < 1) return '';
  if (process.platform === 'win32') {
    try {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '").CommandLine'],
        { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      return result.stdout ?? '';
    } catch { return ''; }
  }
  try { return fs.readFileSync('/proc/' + pid + '/cmdline').toString('utf8').replace(/\0/g, ' '); }
  catch { return ''; }
}

export function isBridgeProcess(pid, home, readCommand = commandLine) {
  const text = String(readCommand(pid) ?? '').replace(/\\/g, '/').toLowerCase();
  if (!text.includes('service.mjs')) return false;
  return text.includes(path.resolve(home).replace(/\\/g, '/').toLowerCase());
}

export function readLockPid(home) {
  try {
    const pid = Number(String(fs.readFileSync(lockFile(home), 'utf8')).trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}

export function readHeartbeat(home) {
  try {
    const value = JSON.parse(fs.readFileSync(heartbeatFile(home), 'utf8'));
    if (!value || typeof value !== 'object') return null;
    return value;
  } catch { return null; }
}

export function writeHeartbeat(home, beat) {
  fs.mkdirSync(path.join(home, '.bridge'), { recursive: true });
  const file = heartbeatFile(home);
  const tmp = file + '.' + process.pid + '.tmp';
  const payload = { pid: beat.pid, at: beat.at, seq: beat.seq ?? 0 };
  fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function clearHeartbeat(home) {
  try { fs.rmSync(heartbeatFile(home), { force: true }); } catch { /* already removed */ }
}

export function inspectDaemon(home, { now = Date.now(), staleMs = DEFAULT_STALE_MS, alive = processAlive } = {}) {
  const beat = readHeartbeat(home);
  const lockPid = readLockPid(home);
  const heartbeatPid = Number.isInteger(beat?.pid) && beat.pid > 0 ? beat.pid : null;
  const lockAlive = Boolean(lockPid) && alive(lockPid);
  const heartAlive = Boolean(heartbeatPid) && alive(heartbeatPid);
  const pid = lockAlive ? lockPid : heartAlive ? heartbeatPid : (lockPid ?? heartbeatPid);
  const running = lockAlive || heartAlive;
  const heartbeatAt = Number.isFinite(beat?.at) ? beat.at : null;
  const ageMs = heartbeatAt == null ? null : Math.max(0, now - heartbeatAt);
  const heartbeat = heartbeatAt == null ? 'absent' : (ageMs > staleMs ? 'stale' : 'fresh');
  const restartable = Boolean(lockPid || heartbeatAt) && (!running || heartbeat === 'stale');
  return { pid, lockPid, heartbeatAt, ageMs, running, heartbeat, stale: heartbeat === 'stale' || Boolean(lockPid) && !running, restartable, seq: beat?.seq ?? 0 };
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// One start at a time. A live process is stopped only when it still looks like
// this Bridge and is not answering. An unrelated PID is left alone.
export async function reclaimStaleDaemon(home, { now = Date.now(), staleMs = DEFAULT_STALE_MS, alive = processAlive,
  commandLine: readCommand = commandLine, kill = (pid, signal) => process.kill(pid, signal), wait = delay } = {}) {
  fs.mkdirSync(path.join(home, '.bridge'), { recursive: true });
  let claim;
  try { claim = fs.openSync(claimFile(home), 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let holder = 0;
    try { holder = Number(fs.readFileSync(claimFile(home), 'utf8')); } catch { /* unreadable claim is stale */ }
    if (alive(holder)) throw new Error('Another Bridge start is already reclaiming the daemon');
    try { fs.rmSync(claimFile(home), { force: true }); } catch { /* already removed */ }
    try { claim = fs.openSync(claimFile(home), 'wx', 0o600); }
    catch { throw new Error('Another Bridge start is already reclaiming the daemon'); }
  }
  fs.writeFileSync(claim, String(process.pid));
  try {
    const info = inspectDaemon(home, { now, staleMs, alive });
    if (!info.restartable) return { reclaimed: false, info };
    if (info.running) {
      if (!isBridgeProcess(info.pid, home, readCommand)) {
        throw new Error('Refusing to stop PID ' + info.pid + ': it does not look like this Bridge daemon');
      }
      try { kill(info.pid, 'SIGTERM'); } catch { try { kill(info.pid); } catch { /* already exited */ } }
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && alive(info.pid)) await wait(100);
      if (alive(info.pid)) {
        try { kill(info.pid); } catch { /* already exited */ }
        await wait(200);
      }
      if (alive(info.pid)) throw new Error('Stale Bridge daemon did not exit');
    }
    const current = readLockPid(home);
    if (current != null && current !== info.pid && alive(current)) {
      throw new Error('Daemon lock changed while reclaiming; left the running process in place');
    }
    if (current == null || !alive(current)) {
      try { fs.rmSync(lockFile(home), { force: true }); } catch { /* already removed */ }
      clearHeartbeat(home);
      try { fs.rmSync(controlPath(home), { force: true }); } catch { /* already removed */ }
    }
    return { reclaimed: true, info };
  } finally {
    try { fs.closeSync(claim); } catch { /* already closed */ }
    try { fs.rmSync(claimFile(home), { force: true }); } catch { /* already removed */ }
  }
}
