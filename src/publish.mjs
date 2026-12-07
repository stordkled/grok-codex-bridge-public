import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { redact } from './config.mjs';
import { openCheckEnvironment } from './core/check-env.mjs';
import { analyzeTestOutput } from './core/known-failures.mjs';
import { workerEnvironment } from './harness/contracts.mjs';

// Symbol key: survives result spreads but is never persisted or sent to a
// reviewer, because JSON and sanitize() only walk string keys.
export const FULL_OUTPUT_REPORT = Symbol('bridge.fullOutputReport');
const FULL_OUTPUT_LIMIT = 64 * 1024 * 1024;
const GIT_LIST_MAX_BUFFER = 64 * 1024 * 1024;

// One private file per stream, so a stderr chunk cannot split a TAP line.
function openOutputCapture() {
  let dir = null, file = null, fd = null, bytes = 0, complete = true;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-check-output-'));
    file = path.join(dir, 'output.log');
    fd = fs.openSync(file, 'wx', 0o600);
  } catch { complete = false; }
  const close = () => {
    if (fd === null) return;
    try { fs.closeSync(fd); } catch { complete = false; }
    fd = null;
  };
  return {
    write(chunk) {
      if (!complete || fd === null) return;
      bytes += chunk.length;
      if (bytes > FULL_OUTPUT_LIMIT) { complete = false; return; }
      try { fs.writeFileSync(fd, chunk); } catch { complete = false; }
    },
    read() {
      close();
      if (!complete) return null;
      try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
    },
    discard() {
      close();
      if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp cleanup only */ } }
    }
  };
}

export function runCommand(spec, cwd, { signal, onChild, timeoutMs, env, analyzeOutput } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Command cancelled before execution')); return; }
    const command = spec.command === '$node' ? process.execPath : spec.command;
    // A caller-supplied env replaces the parent environment for this spawn only.
    // process.env is never assigned, so a check override cannot leak forward.
    const childEnv = env ? { ...env, GIT_TERMINAL_PROMPT: '0' } : { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const child = spawn(command, spec.args, { cwd, shell: false, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
    onChild?.(child);
    let output = '', timedOut = false, truncated = false;
    const append = chunk => {
      const text = chunk.toString();
      if (output.length + text.length > 16000) truncated = true;
      output = (output + text).slice(-16000);
    };
    const captures = analyzeOutput ? [openOutputCapture(), openOutputCapture()] : null;
    const discardCaptures = () => captures?.forEach(capture => capture.discard());
    child.stdout.on('data', chunk => { captures?.[0].write(chunk); append(chunk); });
    child.stderr.on('data', chunk => { captures?.[1].write(chunk); append(chunk); });
    const aborted = () => killTree(child);
    signal?.addEventListener('abort', aborted, { once: true });
    const allowedMs = Math.min(timeoutMs ?? Infinity, (spec.timeoutSeconds ?? 120) * 1000);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, allowedMs);
    child.on('error', error => { clearTimeout(timer); signal?.removeEventListener('abort', aborted); discardCaptures(); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      // `truncated` only appears when output was cut, so callers that compare
      // whole results keep the previous shape in the normal case.
      const result = { ok: code === 0 && !timedOut && !signal?.aborted, code, timedOut,
        ...(truncated ? { truncated: true } : {}), aborted: Boolean(signal?.aborted), output: redact(output) };
      if (captures && !result.ok) {
        let report = { complete: false, parsed: false, failures: [] };
        try {
          const streams = captures.map(capture => capture.read());
          if (streams.every(text => text !== null)) report = analyzeOutput(streams.join('\n'));
        } catch { /* an unreadable capture stays incomplete */ }
        result[FULL_OUTPUT_REPORT] = report;
      }
      discardCaptures();
      resolve(result);
    });
  });
}
export function killTree(child) {
  if (!child?.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    const fallback = setTimeout(() => { if (child.exitCode === null) child.kill(); }, 2000);
    fallback.unref();
    child.once('close', () => clearTimeout(fallback));
    killer.on('error', () => { if (child.exitCode === null) child.kill(); });
    killer.on('close', code => { if (code !== 0 && child.exitCode === null) child.kill(); });
  } else child.kill('SIGTERM');
}
async function git(cwd, args, options) {
  const result = await runCommand({ command: 'git', args }, cwd, options);
  if (!result.ok) throw new Error('git ' + args[0] + ' failed: ' + result.output);
  // NUL-delimited output is parsed verbatim: trimming would drop a status
  // column or a leading space in a real filename (e.g. " M source.txt").
  return args.includes('-z') ? result.output : result.output.trim();
}
// File lists bypass runCommand's 16000-character display cap. A list too large
// for the buffer is an error, never a shorter list.
function gitFileList(root, args, { signal, timeoutMs, listMaxBuffer = GIT_LIST_MAX_BUFFER } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: root, windowsHide: true, encoding: 'utf8', maxBuffer: listMaxBuffer, signal,
      timeout: Math.min(timeoutMs ?? 120000, 120000), env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout) => {
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        const overflow = new Error('Git file list is too large to fingerprint');
        overflow.fingerprintOverflow = true;
        reject(overflow);
      } else if (error) reject(error);
      else resolve(stdout);
    });
  });
}
export async function fingerprint(root, options) {
  // Hash file contents, not Git's staged/unstaged representation.
  // Staging a file must not change the fingerprint of the tested content.
  try {
    const tracked = await gitFileList(root, ['ls-files', '-z'], options);
    const untracked = await gitFileList(root, ['ls-files', '--others', '--exclude-standard', '-z'], options);
    const names = [...new Set((tracked + '\0' + untracked).split('\0').filter(Boolean))].sort();
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    if (names.length > 10000) {
      const err = new Error('Too many files to fingerprint'); err.fingerprintLimit = true; throw err;
    }
    for (const name of names) {
      const file = path.join(root, name);
      hash.update(name + '\0');
      if (!fs.existsSync(file)) { hash.update(':missing'); continue; }
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(file));
      else if (stat.isFile()) {
        bytes += stat.size;
        if (bytes > 64 * 1024 * 1024) {
          const err = new Error('Project is too large to fingerprint'); err.fingerprintLimit = true; throw err;
        }
        hash.update(fs.readFileSync(file));
      }
    }
    return hash.digest('hex');
  } catch (error) {
    if (error?.fingerprintOverflow || error?.fingerprintLimit || error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || options?.signal?.aborted) {
      throw error;
    }
    return directoryFingerprint(root);
  }
}
function directoryFingerprint(root) {
  const hash = crypto.createHash('sha256');
  let bytes = 0, files = 0;
  const visit = (dir, prefix) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
      if (['.git', '.bridge', 'node_modules', '.venv'].includes(item.name)) continue;
      const rel = path.join(prefix, item.name), file = path.join(dir, item.name);
      hash.update(rel + '\0');
      if (item.isSymbolicLink()) hash.update(fs.readlinkSync(file));
      else if (item.isDirectory()) visit(file, rel);
      else if (item.isFile()) {
        const stat = fs.statSync(file); bytes += stat.size; files++;
        if (bytes > 64 * 1024 * 1024 || files > 10000) throw new Error('Project too large for fallback fingerprint; use Git');
        hash.update(fs.readFileSync(file));
      }
    }
  };
  visit(root, '');
  return hash.digest('hex');
}
export async function checkProject(project, options = {}) {
  const isolated = openCheckEnvironment(project?.checkEnv);
  // Worker-edited tests never inherit the daemon environment.
  const checkOptions = { ...options, env: isolated.env ?? workerEnvironment(),
    analyzeOutput: text => analyzeTestOutput(text, project.root) };
  try {
    const results = [];
    for (const check of project.checks) {
      const result = await runCommand(check, project.root, checkOptions);
      results.push({ command: check.command, args: check.args, ...result });
      if (!result.ok) break;
    }
    return { ok: results.length === project.checks.length && results.every(r => r.ok), results };
  } finally { isolated.cleanup(); }
}
const remoteName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Resolve publish.branch/publish.remote defaults against the registered
// project itself. A bare name selects that Git remote; anything else must
// match the origin push URL exactly. This keeps publishing inside the
// project's own remotes while removing the need to pre-register every URL.
export async function resolvePublishTarget(project, options) {
  const pub = project.publish;
  const branch = pub.branch ?? await git(project.root, ['branch', '--show-current'], options);
  if (!branch) throw new Error('Publishing requires a checked-out branch');
  const name = pub.remote && remoteName.test(pub.remote) ? pub.remote : 'origin';
  let remoteUrl;
  try { remoteUrl = await git(project.root, ['remote', 'get-url', '--push', name], options); }
  catch { throw new Error('origin push URL does not match publish.remote: ' + (pub.remote ?? 'origin') + ' is not a registered remote'); }
  if (!remoteUrl) throw new Error('Publishing requires a registered push remote');
  if (pub.remote && !remoteName.test(pub.remote) && pub.remote !== remoteUrl) {
    throw new Error('origin push URL does not match publish.remote');
  }
  return { branch, remoteName: name, remoteUrl, remoteRef: 'refs/heads/' + branch };
}
// Files that normally hold credentials must never be included in an automatic
// commit, even when an owner lists a broad directory in publish.paths.
export function secretLikePath(name) {
  const parts = String(name).replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length) return false;
  if (parts.some(part => /^(?:\.ssh|\.aws|\.bridge|\.git)$/i.test(part))) return true;
  const base = parts[parts.length - 1];
  if (/\.(?:example|sample|template)$/i.test(base)) return false;
  return /^\.env(?:$|\.)/i.test(base) || /^\.(?:npmrc|netrc|pgpass)$/i.test(base) ||
    /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i.test(base) || /^auth\.json$/i.test(base) ||
    /^credentials(?:\.(?:json|ya?ml))?$/i.test(base) || /\.(?:pem|key|pfx|p12)$/i.test(base);
}
// `git status --porcelain` paths use two status columns plus one space.
// With -z, entries are NUL-delimited and quoted paths are already unquoted;
// rename entries add a second raw path record without status columns.
export function statusPaths(output) {
  const raw = String(output ?? '');
  if (raw.includes('\0')) {
    const entries = raw.split('\0'), paths = [];
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (entry.length < 4 || entry[2] !== ' ' || !/^[ MADRCUT?!]{2}$/.test(entry.slice(0, 2))) continue;
      paths.push(entry.slice(3));
      // A rename or copy adds its other path as a separate NUL record.
      // Keep both sides so a move across publish.paths cannot slip through.
      if (/^[RC]/.test(entry.slice(0, 2)) && index + 1 < entries.length) paths.push(entries[++index]);
    }
    return paths;
  }
  return raw.split('\n').filter(Boolean).map(line => {
    const value = line.slice(3).replace(/^"(.*)"$/, '$1');
    return value.includes(' -> ') ? value.split(' -> ').pop() : value;
  });
}
export function withinPaths(name, paths) {
  const normalized = String(name).replace(/\\/g, '/');
  return paths.some(allowed => {
    const value = String(allowed).replace(/\\/g, '/').replace(/\/+$/, '');
    return normalized === value || normalized.startsWith(value + '/');
  });
}
export function canonicalRealPath(value) {
  const real = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(value) : fs.realpathSync(value);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export async function publishPreflight(project, options) {
  const pub = project.publish;
  const root = await git(project.root, ['rev-parse', '--show-toplevel'], options);
  if (canonicalRealPath(root) !== canonicalRealPath(project.root)) throw new Error('Publishing root must be the Git repository root');
  // Unrelated local edits no longer block a registered project. They stay
  // uncommitted; only publish.paths can enter the published commit. Edits that
  // already overlap the publish scope still stop before work starts.
  const staged = await git(project.root, ['diff', '--cached', '--name-only'], options);
  if (staged) throw new Error('Staged files exist before the job starts; commit or unstage them first');
  const dirty = await git(project.root, ['status', '--porcelain', '-z', '--untracked-files=all'], options);
  const inside = statusPaths(dirty).filter(name => withinPaths(name, pub.paths));
  if (inside.length) throw new Error('Uncommitted changes inside publish.paths; commit or remove them before publishing: ' + inside.join(', '));
  const target = await resolvePublishTarget(project, options);
  // Compare against the checked-out branch, not the configured value:
  // resolvePublishTarget echoes publish.branch, which would always match.
  const current = await git(project.root, ['rev-parse', '--abbrev-ref', 'HEAD'], options);
  if (target.branch !== current) throw new Error('Publishing branch mismatch: expected ' + target.branch + ', on ' + current);
  return git(project.root, ['rev-parse', 'HEAD'], options);
}
export async function publishProject(project, { job, options, record, expectedFingerprint }) {
  const pub = project.publish;
  if (!pub.enabled) return { skipped: true };
  if (!job.baseHead || (await git(project.root, ['rev-parse', 'HEAD'], options)) !== job.baseHead) {
    throw new Error('HEAD changed since the job started; inspect unexpected commits before publishing');
  }
  const branch = await git(project.root, ['branch', '--show-current'], options);
  const target = await resolvePublishTarget(project, options);
  if (branch !== target.branch) throw new Error('Publishing branch mismatch: expected ' + target.branch + ', got ' + branch);
  // The destination resolved when the job started must still be the push
  // target. A remote repointed during a long job is rejected before any
  // commit or push, not after the work is staged. Checked before the file
  // fingerprint so a repointed remote is the reason reported, not a
  // side-effect of the same job's legitimate edits.
  if (job.publishTarget) {
    const digest = crypto.createHash('sha256').update(target.remoteUrl).digest('hex');
    if (target.branch !== job.publishTarget.branch || digest !== job.publishTarget.remoteUrlHash) {
      throw new Error('Publishing destination changed since the job started; refusing to commit or push');
    }
  }
  if (expectedFingerprint && await fingerprint(project.root, options) !== expectedFingerprint) {
    throw new Error('Files changed after successful checks; publication cancelled');
  }
  const status = await git(project.root, ['status', '--porcelain', '-z', '--untracked-files=all'], options);
  // Staged files could accidentally publish unrelated work.
  const staged = await git(project.root, ['diff', '--cached', '--name-only'], options);
  if (staged) throw new Error('Staged files exist; publishing requires an initially empty index');
  const root = await git(project.root, ['rev-parse', '--show-toplevel'], options);
  if (canonicalRealPath(root) !== canonicalRealPath(project.root)) throw new Error('Publishing root must be the Git repository root');
  const remoteRef = target.remoteRef;
  // A remote update/race causes a normal push failure; never force push.
  if (status) {
    await git(project.root, ['add', '--', ...pub.paths], options);
    const diff = await runCommand({ command: 'git', args: ['diff', '--cached', '--name-only', '-z'] }, project.root, options);
    if (!diff.ok || diff.truncated) {
      await git(project.root, ['reset', '--quiet', '--', ...pub.paths], options);
      if (!diff.ok) throw new Error('git diff failed: ' + diff.output);
      // The staged list is what the credential filter inspects; a list cut at
      // 16000 characters can hide an early entry such as .env from the check.
      throw new Error('Staged change list was truncated; refusing to publish without a complete credential check');
    }
    const selected = diff.output.split('\0').filter(Boolean);
    if (!selected.length) throw new Error('No changes within publish.paths');
    const blocked = selected.filter(secretLikePath);
    if (blocked.length) {
      await git(project.root, ['reset', '--quiet', '--', ...pub.paths], options);
      throw new Error('Refusing to publish credentials or key material: ' + blocked.join(', '));
    }
    if (expectedFingerprint && await fingerprint(project.root, options) !== expectedFingerprint) {
      await git(project.root, ['reset', '--quiet', '--', ...pub.paths], options);
      throw new Error('Files changed while staging; publication cancelled');
    }
    // Local edits outside publish.paths are deliberately left uncommitted.
    await git(project.root, ['commit', '-m', 'Complete bridge job ' + job.id], options);
    record('committed', { commit: await git(project.root, ['rev-parse', 'HEAD'], options) });
  }
  await git(project.root, ['push', target.remoteName, 'HEAD:' + remoteRef], options);
  record('pushed', { branch: target.branch });
  if (pub.deploy) {
    const result = await runCommand(pub.deploy, project.root, options);
    if (!result.ok) throw new Error('Deploy failed: ' + result.output);
    record('deployed', { output: result.output });
  }
  if (pub.verify) {
    const isolated = openCheckEnvironment(project.checkEnv);
    try {
      // Without checkEnv the verifier still must not inherit daemon secrets.
      const verifyOptions = { ...options, env: isolated.env ?? workerEnvironment() };
      const result = await runCommand(pub.verify, project.root, verifyOptions);
      if (!result.ok) throw new Error('Post-deploy verification failed');
      record('verified', {});
    } finally { isolated.cleanup(); }
  }
  return { published: true, commit: await git(project.root, ['rev-parse', 'HEAD'], options), branch: target.branch };
}
