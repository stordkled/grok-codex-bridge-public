import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { fingerprint, killTree, resolvePublishTarget, secretLikePath, statusPaths, withinPaths } from '../publish.mjs';

export function git(root, args, { signal, allowFailure = false, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Git command cancelled before execution')); return; }
    let timer, aborted, timedOut = false;
    const child = execFile('git', args, { cwd: root, windowsHide: true, encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => {
      clearTimeout(timer); signal?.removeEventListener('abort', aborted);
      if (signal?.aborted || timedOut) reject(new Error(timedOut ? 'Git command timed out' : 'Git command cancelled'));
      else if (error && !allowFailure) reject(new Error('git ' + args[0] + ' failed: ' + String(stderr).slice(0, 1000)));
      else resolve({ ok: !error, output: stdout.trimEnd(), error: stderr.trimEnd() });
    });
    aborted = () => killTree(child);
    signal?.addEventListener('abort', aborted, { once: true });
    timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
  });
}
export const gitText = async (root, args, options) => (await git(root, args, options)).output;
const forbidden = name => name.split(/[\\/]/).some(part => ['.git', '.bridge', 'credentials'].includes(part.toLowerCase()) ||
  /^\.env(?:\.|$)/i.test(part) && !/\.(?:example|sample|template)$/i.test(part) || /^(?:id_rsa|id_ed25519|auth\.json)$/i.test(part));
// Name the files that block an apply so the owner can clean them up (for
// example a leftover *.bak) instead of guessing which change was detected.
const summarizeNames = (names, limit = 20) => names.slice(0, limit).join(', ') +
  (names.length > limit ? ', ... (' + (names.length - limit) + ' more)' : '');
const shortSha = value => String(value ?? '').slice(0, 12) || '(empty)';

export class Workspaces {
  constructor(home, { worktreeRoot } = {}) {
    const standard = path.join(home, '.bridge', 'worktrees');
    fs.mkdirSync(standard, { recursive: true });
    this.base = standard;
    // New worktrees use the configured root. Plans already running under the
    // standard base stay valid after the setting is added.
    this.bases = [standard];
    if (worktreeRoot) {
      fs.mkdirSync(worktreeRoot, { recursive: true });
      this.base = fs.realpathSync(worktreeRoot);
      this.bases = [this.base, standard];
    }
  }
  async preflight(project, options, { requireClean = true } = {}) {
    const top = await gitText(project.root, ['rev-parse', '--show-toplevel'], options);
    if (fs.realpathSync(top).toLowerCase() !== fs.realpathSync(project.root).toLowerCase()) throw new Error('Project must be a Git repository root');
    const dirty = statusPaths(await gitText(project.root, ['status', '--porcelain', '--untracked-files=all'], options));
    // Projects with registered publication may start with unrelated local
    // edits; the Bridge never commits or discards them.
    if (dirty.length && requireClean) throw new Error('Project has uncommitted changes; no automatic stash, commit or deletion was performed. ' +
      'Blocking files (' + dirty.length + '): ' + summarizeNames(dirty));
    const tracked = (await gitText(project.root, ['ls-files', '-z'])).split('\0').filter(Boolean);
    if (tracked.some(forbidden)) throw new Error('Repository tracks credentials or protected bridge files; isolated worker cannot be prepared');
    return { baseHead: await gitText(project.root, ['rev-parse', 'HEAD']),
      branch: await gitText(project.root, ['branch', '--show-current']), dirty };
  }
  target(goalId, id) {
    if (![goalId, id].every(value => /^[a-zA-Z0-9_-]{1,80}$/.test(value))) throw new Error('Invalid workspace identity');
    const target = path.resolve(this.base, goalId, id);
    const relative = path.relative(fs.realpathSync(this.base), target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Workspace escaped its registered base');
    return target;
  }
  async create(project, goal, id, baseHead = goal.baseHead, options) {
    const target = this.target(goal.id, id);
    if (fs.existsSync(target)) throw new Error('Workspace already exists; inspect it before resuming');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    await git(project.root, ['worktree', 'add', '--detach', target, baseHead], options);
    return { path: fs.realpathSync(target), baseHead,
      gitMarker: crypto.createHash('sha256').update(fs.readFileSync(path.join(target, '.git'))).digest('hex') };
  }
  async assert(workspace) {
    const real = fs.realpathSync(workspace.path);
    const inside = this.bases.some(base => {
      const relative = path.relative(fs.realpathSync(base), real);
      return !(relative.startsWith('..') || path.isAbsolute(relative));
    });
    if (!inside) throw new Error('Workspace is outside its registered base');
    if (crypto.createHash('sha256').update(fs.readFileSync(path.join(workspace.path, '.git'))).digest('hex') !== workspace.gitMarker) {
      throw new Error('Worker changed the managed Git worktree identity');
    }
    const root = await gitText(workspace.path, ['rev-parse', '--show-toplevel']);
    if (fs.realpathSync(root).toLowerCase() !== fs.realpathSync(workspace.path).toLowerCase()) throw new Error('Git resolved a different worktree');
  }
  async seal(workspace, goalId, label, expectedFingerprint) {
    await this.assert(workspace);
    if (await gitText(workspace.path, ['rev-parse', 'HEAD']) !== workspace.baseHead) throw new Error('Worker unexpectedly committed or changed HEAD');
    if (expectedFingerprint && await fingerprint(workspace.path) !== expectedFingerprint) throw new Error('Worker files changed after independent checks');
    const names = [...new Set([
      ...(await gitText(workspace.path, ['diff', '--name-only', '-z', 'HEAD'])).split('\0'),
      ...(await gitText(workspace.path, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0')
    ].filter(Boolean))];
    for (const name of names) {
      if (forbidden(name)) throw new Error('Worker changed a protected file: ' + name);
      const target = path.resolve(workspace.path, name);
      if (path.relative(workspace.path, target).startsWith('..')) throw new Error('Worker path escaped workspace');
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error('Changed symlinks require manual review');
    }
    await git(workspace.path, ['diff', '--check']);
    await git(workspace.path, ['add', '--all']);
    if (expectedFingerprint && await fingerprint(workspace.path) !== expectedFingerprint) throw new Error('Files changed while creating candidate commit');
    await git(workspace.path, ['-c', 'user.name=Bridge', '-c', 'user.email=bridge@localhost', 'commit', '--allow-empty', '-m', label + ' ' + goalId]);
    return { commit: await gitText(workspace.path, ['rev-parse', 'HEAD']), changedFiles: names };
  }
  async integrateCandidate(workspace, commit) {
    await this.assert(workspace);
    const result = await git(workspace.path, ['cherry-pick', '--no-commit', commit], { allowFailure: true });
    return { ok: result.ok, reason: result.ok ? null : 'Integration conflict; candidate and index were retained for repair' };
  }
  async apply(project, goal, commit, options = {}) {
    const { signal } = options; signal?.throwIfAborted();
    const baseline = await this.preflight(project, options, { requireClean: !(project.publish.enabled || options.allowUncommitted || project.allowUncommitted) });
    const head = await gitText(project.root, ['rev-parse', 'HEAD']);
    if (head !== goal.baseHead) throw new Error('Original project HEAD changed; rebase, review and checks are required ' +
      '(plan baseHead ' + shortSha(goal.baseHead) + ', current HEAD ' + shortSha(head) + ')');
    if (await gitText(project.root, ['branch', '--show-current']) !== goal.branch) throw new Error('Original project branch changed');
    const files = (await gitText(project.root, ['diff', '--name-only', '-z', goal.baseHead, commit])).split('\0').filter(Boolean);
    const secrets = files.filter(secretLikePath);
    if (secrets.length) throw new Error('Integrated changes include credential-like files; nothing was applied: ' + secrets.join(', '));
    // Fast-forward merging preserves unrelated local edits; only an overlap
    // with the integrated files would be unsafe.
    const overlap = files.filter(file => baseline.dirty.some(name => name === file || name.startsWith(file + '/') || file.startsWith(name + '/')));
    if (overlap.length) throw new Error('Uncommitted local changes overlap the integrated files; no file was applied: ' + overlap.join(', '));
    if (project.publish.enabled) {
      const target = await resolvePublishTarget(project, options);
      if (goal.branch !== target.branch) throw new Error('Original branch does not match registered publishing branch');
      for (const file of files) if (!withinPaths(file, project.publish.paths)) {
        throw new Error('Integrated changes include files outside publish.paths');
      }
      const remote = await gitText(project.root, ['ls-remote', target.remoteName, target.remoteRef], options);
      if (remote && remote.split(/\s/)[0] !== goal.baseHead) throw new Error('Remote branch changed since baseline; integration must be refreshed');
    }
    signal?.throwIfAborted();
    await git(project.root, ['update-ref', 'refs/bridge/backups/' + goal.id, goal.baseHead]);
    signal?.throwIfAborted();
    // Once the local ff-only merge starts, let Git finish and record its result.
    // Cancellation still prevents any subsequent push or deployment.
    await git(project.root, ['merge', '--ff-only', commit]);
    return { commit, files, backupRef: 'refs/bridge/backups/' + goal.id };
  }
}
