import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { redact } from './config.mjs';
import { ownedProcesses } from './core/process-recovery.mjs';

// The daemon starts a launcher and returns to polling an exit file. The launcher
// starts the wrapper in a new process group and exits immediately, so the
// wrapper is reparented away from the daemon. stop.ps1 may kill the app and a
// node/cmd/powershell parent; that parent is the wrapper, not Bridge.
const WRAPPER = `
const { spawn } = require('child_process');
const fs = require('fs');
const cmd = process.argv[1];
const args = JSON.parse(process.argv[2]);
const outPath = process.argv[3];
const errPath = process.argv[4];
const exitPath = process.argv[5];
const parent = process.ppid;
const deadline = Date.now() + 2000;
while (parent > 1 && Date.now() < deadline) {
  let alive = true;
  try { process.kill(parent, 0); } catch (e) { alive = e.code !== 'ESRCH'; }
  if (!alive || process.ppid !== parent) break;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
}
const out = fs.openSync(outPath, 'a');
const err = fs.openSync(errPath, 'a');
const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', out, err], env: process.env, cwd: process.cwd() });
const identityPath = exitPath + '.child';
const spawnedAt = Date.now();
const noteIdentity = extra => {
  if (!child.pid) return;
  try { fs.writeFileSync(identityPath, JSON.stringify({ pid: child.pid, spawnedAt, ...extra })); } catch (e) {}
};
noteIdentity({});
const finish = code => {
  noteIdentity({ exitedAt: Date.now() });
  try { fs.writeFileSync(exitPath, String(code)); } catch (e) {}
  process.exit(code === 0 ? 0 : 1);
};
child.on('error', () => finish(1));
child.on('exit', code => finish(code == null ? 1 : code));
`;

const LAUNCHER = `
const { spawn } = require('child_process');
const fs = require('fs');
const child = spawn(process.execPath, ['-e', process.argv[1], process.argv[2], process.argv[3], process.argv[4], process.argv[5], process.argv[6]], {
  detached: true, windowsHide: true, stdio: 'ignore', env: process.env, cwd: process.cwd()
});
fs.writeFileSync(process.argv[7], String(child.pid));
child.unref();
process.exit(0);
`;

function killGroup(pid) {
  if (!pid || pid === 1) return;
  if (process.platform === 'win32') {
    spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref();
    return;
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
}

// Samples the process table while the command runs, so an app started through
// a short-lived intermediate can still be traced back to this command.
function watchProcesses(tools, identityPath) {
  const snapshots = [];
  let stopped = false;
  const sample = async () => {
    const at = Date.now();
    try { snapshots.push({ at, list: await tools.list() }); return true; } catch { return false; }
  };
  const loop = (async () => {
    while (!stopped) {
      if (fs.existsSync(identityPath)) await sample();
      if (!stopped) await new Promise(resolve => setTimeout(resolve, 350));
    }
  })();
  return {
    async finish() {
      stopped = true;
      await loop;
      // Without a table taken after exit, nothing can be called still running.
      const finalOk = await sample();
      const identity = readIdentity(identityPath);
      if (!finalOk || !identity) return [];
      const until = identity.exitedAt ?? snapshots.at(-1).at;
      return ownedProcesses({ pid: identity.pid, from: identity.spawnedAt, until }, snapshots);
    }
  };
}

function readIdentity(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Number.isInteger(value.pid) && value.pid > 1 && Number.isFinite(value.spawnedAt) ? value : null;
  } catch { return null; }
}

export async function runDetachedCommand(spec, cwd, { env, timeoutMs = 120000, logDir, spawnFn = spawn, onSpawn, processTools } = {}) {
  fs.mkdirSync(logDir, { recursive: true });
  const stdoutPath = path.join(logDir, 'stdout.log');
  const stderrPath = path.join(logDir, 'stderr.log');
  const exitPath = path.join(logDir, 'exit');
  const pidPath = path.join(logDir, 'wrapper.pid');
  const identityPath = exitPath + '.child';
  try { fs.rmSync(exitPath, { force: true }); fs.rmSync(identityPath, { force: true }); } catch { /* fresh run */ }
  const watcher = processTools ? watchProcesses(processTools, identityPath) : null;
  const command = spec.command === '$node' ? process.execPath : spec.command;
  const options = { cwd, env, detached: true, windowsHide: true, stdio: 'ignore' };
  onSpawn?.(options);
  const launcher = spawnFn(process.execPath, ['-e', LAUNCHER, WRAPPER, command, JSON.stringify(spec.args ?? []), stdoutPath, stderrPath, exitPath, pidPath], options);
  launcher.unref?.();
  launcher.on?.('exit', () => {});
  launcher.on?.('error', () => { try { fs.writeFileSync(exitPath, '1'); } catch { /* timeout path reports the failure */ } });
  const started = Date.now();
  let timedOut = false;
  while (!fs.existsSync(exitPath)) {
    if (Date.now() - started >= timeoutMs) {
      timedOut = true;
      const wrapperPid = readPid(pidPath);
      killGroup(wrapperPid);
      killGroup(launcher.pid);
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  let code = null;
  if (fs.existsSync(exitPath)) {
    const text = fs.readFileSync(exitPath, 'utf8').trim();
    code = text === '' ? null : Number(text);
    if (!Number.isInteger(code)) code = null;
  }
  const output = redact([readTail(stdoutPath), readTail(stderrPath)].filter(Boolean).join('\n')).slice(-4000);
  const owned = watcher ? await watcher.finish() : [];
  return { ok: code === 0 && !timedOut, code, timedOut, detached: true, output, ...(owned.length ? { owned } : {}) };
}

function readPid(file) {
  if (!fs.existsSync(file)) return null;
  const pid = Number(fs.readFileSync(file, 'utf8').trim());
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}

function readTail(file, maxBytes = 16384) {
  if (!fs.existsSync(file)) return '';
  let fd = null;
  try {
    const size = fs.statSync(file).size;
    if (size <= 0) return '';
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, start);
    const text = buffer.toString('utf8', 0, bytesRead);
    return text.length > 8000 ? text.slice(-8000) : text;
  } catch {
    return '';
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}
