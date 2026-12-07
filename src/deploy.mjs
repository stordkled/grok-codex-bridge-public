import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact } from './config.mjs';
import { workerEnvironment, WORKER_ENV_ALLOW } from './harness/contracts.mjs';
import { git as gitCommand } from './core/workspaces.mjs';
import { checkProject, runCommand } from './publish.mjs';
import { openCheckEnvironment } from './core/check-env.mjs';
import { runDetachedCommand } from './restart.mjs';
import { processTools as defaultProcessTools, terminateWorkerTree } from './core/process-recovery.mjs';

function requireCommand(command, projectName) {
  if (!command || typeof command.command !== 'string' || !command.command.trim() || !Array.isArray(command.args) || command.args.some(arg => typeof arg !== 'string')) {
    throw new Error(projectName + ': commands must specify command and a string args array; shell strings are not supported');
  }
}

const DB_FILE = /(?:^|[\\/])[^\\/]+\.db(?:-wal|-shm)?$/i;

export function normalizeDeploy(deploy, projectName) {
  if (deploy == null) return undefined;
  if (!deploy || typeof deploy !== 'object' || Array.isArray(deploy)) throw new Error(projectName + ': deploy must be an object');
  const backup = deploy.backup ?? {};
  if (!Array.isArray(backup.files) || !backup.files.length || backup.files.some(file => typeof file !== 'string' || !file || file.includes('..') || path.isAbsolute(file))) {
    throw new Error(projectName + ': deploy.backup.files must be relative paths or globs');
  }
  if (typeof backup.destination !== 'string' || !backup.destination.trim()) throw new Error(projectName + ': deploy.backup.destination is required');
  if (typeof deploy.branch !== 'string' || !deploy.branch || deploy.branch.startsWith('-')) throw new Error(projectName + ': deploy.branch is required');
  if (deploy.ffOnly !== true) throw new Error(projectName + ': deploy.ffOnly must be true');
  const restart = deploy.restart ?? { commands: [] };
  if (!Array.isArray(restart.commands)) throw new Error(projectName + ': deploy.restart.commands must be an array');
  restart.commands.forEach(command => requireCommand(command, projectName));
  const stopCommands = restart.stopCommands ?? [];
  if (!Array.isArray(stopCommands)) throw new Error(projectName + ': deploy.restart.stopCommands must be an array');
  stopCommands.forEach(command => requireCommand(command, projectName));
  const unsetEnv = restart.unsetEnv ?? [];
  if (!Array.isArray(unsetEnv) || unsetEnv.some(name => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
    throw new Error(projectName + ': deploy.restart.unsetEnv must be environment variable names');
  }
  if (restart.envAllow !== undefined && (!Array.isArray(restart.envAllow) || restart.envAllow.some(name => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))) {
    throw new Error(projectName + ': deploy.restart.envAllow must be environment variable names');
  }
  const verify = deploy.verify ?? {};
  const httpChecks = verify.http ?? [];
  if (!Array.isArray(httpChecks)) throw new Error(projectName + ': deploy.verify.http must be an array');
  for (const check of httpChecks) {
    if (!check || typeof check.url !== 'string' || !/^https?:\/\//.test(check.url) || !Number.isInteger(check.expectStatus)) throw new Error(projectName + ': invalid deploy http check');
  }
  const sqlite = verify.sqlite ?? [];
  if (!Array.isArray(sqlite)) throw new Error(projectName + ': deploy.verify.sqlite must be an array');
  for (const check of sqlite) {
    if (!check || typeof check.file !== 'string' || check.file.includes('..') || path.isAbsolute(check.file) || !safeSqliteQuery(check.query)) {
      throw new Error(projectName + ': invalid deploy sqlite invariant');
    }
  }
  const timeoutMs = verify.timeoutMs ?? 5000;
  const retries = verify.retries ?? 3;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error(projectName + ': invalid deploy.verify.timeoutMs');
  if (!Number.isInteger(retries) || retries < 1 || retries > 10) throw new Error(projectName + ': invalid deploy.verify.retries');
  return { backup: { files: backup.files, destination: backup.destination }, branch: deploy.branch, ffOnly: true,
    preChecks: deploy.preChecks !== false, restart: { commands: restart.commands, stopCommands, unsetEnv, envAllow: restart.envAllow },
    verify: { http: httpChecks, sqlite, timeoutMs, retries }, rollback: deploy.rollback !== false };
}

export function safeSqliteQuery(query) {
  const text = String(query ?? '').trim();
  if (!text || text.includes(';')) return false;
  if (/^pragma\s+user_version$/i.test(text)) return true;
  return /^select\s+(?:count\(\s*(?:\*|[A-Za-z_][A-Za-z0-9_]*)\s*\)|(?:sum|min|max|avg)\(\s*[A-Za-z_][A-Za-z0-9_]*\s*\)|[A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?\s+from\s+[A-Za-z_][A-Za-z0-9_]*$/i.test(text);
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.');
  return new RegExp('^' + escaped + '$');
}

export function backupFiles(root, patterns) {
  const found = [], skipped = [];
  const rootResolved = path.resolve(root);
  for (const pattern of patterns) {
    const normalized = pattern.replace(/\\/g, '/');
    const dir = path.posix.dirname(normalized);
    const base = path.posix.basename(normalized);
    const absDir = path.resolve(root, dir === '.' ? '' : dir);
    const relativeDir = path.relative(rootResolved, absDir);
    if (relativeDir.startsWith('..') || path.isAbsolute(relativeDir)) throw new Error('backup path must stay inside the project');
    if (!fs.existsSync(absDir)) { skipped.push(normalized); continue; }
    const matcher = globToRegExp(base);
    const names = fs.readdirSync(absDir).filter(name => matcher.test(name));
    if (!names.length) { skipped.push(normalized); continue; }
    for (const name of names) {
      const abs = path.join(absDir, name);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const rel = path.relative(root, abs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      found.push({ rel: rel.replace(/\\/g, '/'), abs });
    }
  }
  return { found, skipped };
}

export function expandDestination(template, { project, date, desktop }) {
  if (typeof project === 'string' && (project.includes('..') || /[\\/]/.test(project))) {
    throw new Error('Invalid project identifier for backup destination');
  }
  const expanded = template.replaceAll('{project}', project).replaceAll('{name}', project).replaceAll('{date}', date).replaceAll('{desktop}', desktop);
  if (expanded.split(/[\\/]/).includes('..')) throw new Error('Backup destination must not contain parent directory traversal');
  return expanded;
}

export function restartEnvironment(restart, parent = process.env) {
  return cleanChildEnv(parent, { allow: restart?.envAllow, unsetEnv: restart?.unsetEnv ?? [] });
}

export function cleanChildEnv(parent, { allow, unsetEnv = [] } = {}) {
  const env = {};
  if (allow) {
    for (const name of allow) if (parent[name] !== undefined) env[name] = parent[name];
  } else {
    for (const [name, value] of Object.entries(parent)) if (WORKER_ENV_ALLOW.test(name)) env[name] = value;
  }
  for (const name of unsetEnv) delete env[name];
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

export function booleanView(value, expect) {
  if (!expect) return { ok: true, booleans: [] };
  if (Array.isArray(expect.names)) {
    const rows = Array.isArray(value) ? value : [];
    const field = expect.field || 'set';
    const match = expect.match || 'name';
    const booleans = [];
    let ok = true;
    for (const name of expect.names) {
      const row = rows.find(item => item && item[match] === name);
      const flag = row ? row[field] : undefined;
      const bit = flag === true || flag === false ? flag : null;
      booleans.push({ name, [field]: bit });
      if (bit !== expect.equals) ok = false;
    }
    return { ok, booleans };
  }
  const bit = value === true || value === false ? value : null;
  return { ok: bit === expect.equals, booleans: [{ equals: bit }] };
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function pathGet(body, jsonPath) {
  let value = body;
  for (const part of String(jsonPath).split('.')) {
    if (value == null || typeof value !== 'object' || FORBIDDEN_KEYS.has(part) || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

async function defaultSqlite(file, query) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare(query).get();
    const value = row && typeof row === 'object' ? Object.values(row)[0] : row;
    return typeof value === 'number' && Number.isFinite(value) ? value : (typeof value === 'bigint' ? Number(value) : null);
  } finally { db.close(); }
}

function dateStamp(now) {
  const date = new Date(now);
  const pad = value => String(value).padStart(2, '0');
  return date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate());
}

async function gitText(root, args, gitImpl) {
  const result = await gitImpl(root, args, { allowFailure: true });
  if (!result.ok) throw new Error('git ' + args[0] + ' failed');
  return String(result.output ?? '').trim();
}

const DB_SIDECARS = ['-wal', '-shm'];
const DB_LIVE_SIDECARS = [...DB_SIDECARS, '-journal'];

// Groups backed-up SQLite files by database. A set is incomplete when a WAL
// existed at backup time but was not copied: the main file alone would be stale.
function databaseSets(copies, { consistent = true } = {}) {
  const sets = new Map();
  for (const file of copies) {
    if (!DB_FILE.test(file.rel)) continue;
    const suffix = /-(?:wal|shm)$/i.exec(file.rel)?.[0]?.toLowerCase() ?? '';
    const abs = suffix ? file.abs.slice(0, -suffix.length) : file.abs;
    const rel = suffix ? file.rel.slice(0, -suffix.length) : file.rel;
    const set = sets.get(abs) ?? { abs, rel, members: new Map() };
    set.members.set(suffix, file);
    sets.set(abs, set);
  }
  for (const set of sets.values()) {
    // A rollback journal at backup time means a write transaction was open.
    set.complete = set.members.has('') && (set.members.has('-wal') || !fs.existsSync(set.abs + '-wal')) && !fs.existsSync(set.abs + '-journal');
    set.consistent = consistent;
  }
  return [...sets.values()];
}

// Listing app.db is enough to back up its WAL and SHM with it.
function withDatabaseSidecars(found) {
  // Overlapping patterns can list one file twice.
  const unique = [...new Map(found.map(file => [file.abs, file])).values()];
  const all = [...unique];
  const listed = new Set(unique.map(file => file.abs));
  for (const file of unique) {
    if (!DB_FILE.test(file.rel) || /-(?:wal|shm)$/i.test(file.rel)) continue;
    for (const suffix of DB_SIDECARS) {
      const abs = file.abs + suffix;
      if (listed.has(abs) || !fs.existsSync(abs)) continue;
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      listed.add(abs);
      all.push({ rel: file.rel + suffix, abs });
    }
  }
  return all;
}

function sameBytes(left, right) {
  if (fs.statSync(left).size !== fs.statSync(right).size) return false;
  const a = fs.openSync(left, 'r');
  let b = null;
  try {
    b = fs.openSync(right, 'r');
    const bufferA = Buffer.alloc(1024 * 1024), bufferB = Buffer.alloc(1024 * 1024);
    for (;;) {
      const readA = fs.readSync(a, bufferA, 0, bufferA.length, null);
      const readB = fs.readSync(b, bufferB, 0, bufferB.length, null);
      if (readA !== readB || bufferA.compare(bufferB, 0, readB, 0, readA) !== 0) return false;
      if (readA === 0) return true;
    }
  } finally {
    fs.closeSync(a);
    if (b !== null) fs.closeSync(b);
  }
}

// Creates a directory that no earlier deploy or rollback has used.
function allocateDir(parent, name) {
  fs.mkdirSync(parent, { recursive: true });
  for (let attempt = 1; attempt <= 1000; attempt++) {
    const dir = path.join(parent, attempt === 1 ? name : name + '-' + attempt);
    try { fs.mkdirSync(dir); return dir; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  throw new Error('Could not allocate a unique directory for ' + name);
}

const insideDir = (dir, rel) => path.join(dir, ...rel.split('/'));

function copyNew(source, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
}

// The app may be writing during the backup. The DB and WAL must still equal
// their copies after the whole set is copied. SHM is excluded: readers change
// it constantly and SQLite rebuilds it from the WAL. Each copy keeps its
// relative path inside this deploy's own directory, so names cannot collide.
function copyBackup(found, backupPath) {
  const copies = found.map(file => ({ rel: file.rel, abs: file.abs, dest: insideDir(backupPath, file.rel) }));
  for (const copy of copies) copyNew(copy.abs, copy.dest);
  const database = copies.filter(copy => DB_FILE.test(copy.rel));
  const verified = database.filter(copy => !/-shm$/i.test(copy.rel));
  for (let attempt = 0; attempt < 3; attempt++) {
    if (verified.every(copy => sameBytes(copy.abs, copy.dest))) return { copies, consistent: true };
    for (const copy of database) fs.copyFileSync(copy.abs, copy.dest);
  }
  return { copies, consistent: verified.every(copy => sameBytes(copy.abs, copy.dest)) };
}

const WINDOWS_EXCLUSIVE_OPEN = 0x10000000;

// Windows refuses a no-share open while any process holds the file. Other
// platforms have no equivalent check, so they report the database as in use.
function defaultDatabaseInUse(sets) {
  if (process.platform !== 'win32') return true;
  for (const set of sets) {
    for (const suffix of ['', ...DB_LIVE_SIDECARS]) {
      try { fs.closeSync(fs.openSync(set.abs + suffix, fs.constants.O_RDWR | WINDOWS_EXCLUSIVE_OPEN)); }
      catch (error) { if (error.code !== 'ENOENT') return true; }
    }
  }
  return false;
}

// A stop command can return while the app is still shutting down. The files
// must stay free for several probes in a row within a bounded wait.
async function confirmDatabaseReleased(sets, databaseInUse, waitMs) {
  const deadline = Date.now() + waitMs;
  let clear = 0;
  for (;;) {
    let inUse = true;
    try { inUse = await databaseInUse(sets); } catch { /* an unknown state counts as in use */ }
    clear = inUse ? 0 : clear + 1;
    if (clear >= 3) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

// Restores all database sets or none. Backups are staged and checked first.
// Live files are moved aside so a failed swap can be undone; a separate copy
// stays in preservedPath for manual recovery.
function restoreDatabaseSets(sets, backupPath, stopped, ops) {
  if (!sets.length) return { needed: false, restored: false, files: [] };
  const refuse = reason => ({ needed: true, restored: false, files: [], reason });
  if (sets.some(set => !set.complete)) return refuse('Backup does not contain a complete database set');
  if (sets.some(set => !set.consistent)) return refuse('Database changed while it was being backed up, so the backup is not a consistent set');
  if (!stopped) return refuse('Database may be in use and Bridge could not prove it owns the running app; configure deploy.restart.stopCommands to restore it');
  const token = crypto.randomBytes(6).toString('hex');
  const stagedName = (set, suffix) => set.abs + suffix + '.' + token + '.bridge-restore';
  const staged = [], journal = [], saved = new Map();
  let preservedPath;
  try {
    preservedPath = allocateDir(backupPath, 'pre-rollback-live');
    for (const set of sets) {
      for (const suffix of ['', ...DB_LIVE_SIDECARS]) {
        const live = set.abs + suffix;
        if (!fs.existsSync(live)) continue;
        const copy = insideDir(preservedPath, set.rel + suffix);
        copyNew(live, copy);
        if (!sameBytes(live, copy)) throw new Error('Recovery copy does not match');
        saved.set(live, copy);
      }
      for (const [suffix, file] of set.members) {
        const temp = stagedName(set, suffix);
        staged.push(temp);
        fs.copyFileSync(file.dest, temp, fs.constants.COPYFILE_EXCL);
        if (!sameBytes(file.dest, temp)) throw new Error('Staged copy does not match');
      }
    }
    const files = [];
    for (const set of sets) {
      for (const suffix of ['', ...DB_LIVE_SIDECARS]) {
        const live = set.abs + suffix;
        if (fs.existsSync(live)) {
          const aside = live + '.' + token + '.displaced.bridge-restore';
          ops.renameSync(live, aside);
          journal.push({ live, aside });
        }
        if (!set.members.has(suffix)) continue;
        ops.renameSync(stagedName(set, suffix), live);
        journal.push({ live });
        files.push(set.rel + suffix);
      }
    }
    for (const set of sets) {
      for (const suffix of ['', ...DB_LIVE_SIDECARS]) {
        const file = set.members.get(suffix), live = set.abs + suffix;
        if (file ? !sameBytes(live, file.dest) : fs.existsSync(live)) throw new Error('Restored set does not match the backup');
      }
    }
    for (const step of journal) if (step.aside) { try { fs.rmSync(step.aside, { force: true }); } catch { /* a copy is in preservedPath */ } }
    return { needed: true, restored: true, files, preservedPath };
  } catch {
    const reverted = undoRestore(sets, journal, saved, ops);
    return { needed: true, restored: false, files: [], preservedPath, reverted, reason: reverted
      ? 'Database restore failed; the previous live files were put back'
      : 'Database restore failed and the previous live files could not be put back; the set may be mixed, recovery copies are in preservedPath' };
  } finally {
    for (const temp of staged) { try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ } }
  }
}

function undoRestore(sets, journal, saved, ops) {
  if (!journal.length) return true;
  for (const step of [...journal].reverse()) {
    try {
      if (!step.aside) { fs.rmSync(step.live, { force: true }); continue; }
      try { ops.renameSync(step.aside, step.live); }
      catch { ops.copyFileSync(saved.get(step.live), step.live); }
    } catch { /* the byte comparison below reports this */ }
  }
  try {
    for (const set of sets) {
      for (const suffix of ['', ...DB_LIVE_SIDECARS]) {
        const live = set.abs + suffix, copy = saved.get(live);
        if (copy ? !fs.existsSync(live) || !sameBytes(live, copy) : fs.existsSync(live)) return false;
      }
    }
  } catch { return false; }
  for (const step of journal) if (step.aside) { try { fs.rmSync(step.aside, { force: true }); } catch { /* best effort */ } }
  return true;
}

async function gitRaw(root, args, gitImpl) {
  const result = await gitImpl(root, args, { allowFailure: true });
  if (!result.ok) throw new Error('git ' + args[0] + ' failed');
  return String(result.output ?? '');
}

const listSample = names => names.slice(0, 10).join(', ') + (names.length > 10 ? ' and ' + (names.length - 10) + ' more' : '');

// A path git would recreate on reset is at risk if something not tracked at
// HEAD now occupies it, its parent, or a directory at that location.
function occupiedPaths(root, restoredPaths, tracked) {
  const occupied = new Set();
  const lstat = file => { try { return fs.lstatSync(file); } catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw error; } };
  const visit = rel => {
    const abs = insideDir(root, rel), stat = lstat(abs);
    if (!stat) return;
    if (!stat.isDirectory()) { if (!tracked.has(rel)) occupied.add(rel); return; }
    for (const name of fs.readdirSync(abs)) visit(rel + '/' + name);
  };
  for (const rel of restoredPaths) {
    const parts = rel.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      const parent = parts.slice(0, depth).join('/'), stat = lstat(insideDir(root, parent));
      if (stat && !stat.isDirectory() && !tracked.has(parent)) occupied.add(parent);
    }
    visit(rel);
  }
  return [...occupied];
}

// Returns why a hard reset would destroy work this deploy did not create.
async function interveningChanges(root, { branch, head, rollbackHead }, gitImpl) {
  const currentBranch = await gitText(root, ['branch', '--show-current'], gitImpl);
  if (currentBranch !== branch) return 'the checked-out branch changed to ' + (currentBranch || 'a detached HEAD');
  const currentHead = await gitText(root, ['rev-parse', 'HEAD'], gitImpl);
  if (currentHead !== head) return 'HEAD moved to ' + currentHead + ' during the deploy';
  const entries = (await gitRaw(root, ['status', '--porcelain', '-z', '--untracked-files=all'], gitImpl)).split('\0');
  const changed = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    if (code !== '??') changed.push(entry.slice(3));
    if (/[RC]/.test(code)) index++;
  }
  if (changed.length) return 'tracked files have uncommitted changes: ' + listSample(changed);
  if (head === rollbackHead) return null;
  const restored = (await gitRaw(root, ['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', head, rollbackHead], gitImpl)).split('\0').filter(Boolean);
  if (!restored.length) return null;
  const tracked = new Set((await gitRaw(root, ['ls-files', '-z'], gitImpl)).split('\0').filter(Boolean));
  const occupied = occupiedPaths(root, restored, tracked);
  return occupied.length ? 'untracked files would be overwritten: ' + listSample(occupied) : null;
}

export async function runDeploy({ project, projectId, deployId, plan, ref, dryRun = false, now = Date.now(), gitImpl = gitCommand,
  command = runCommand, restartCommand = runDetachedCommand, fetchImpl = globalThis.fetch, querySqlite = defaultSqlite, check = checkProject,
  processTools = defaultProcessTools, databaseInUse = defaultDatabaseInUse, releaseWaitMs = 5000,
  restoreOps = { renameSync: fs.renameSync, copyFileSync: fs.copyFileSync } } = {}) {
  const deploy = project?.deploy;
  if (!deploy) throw new Error('Deploy is not configured for this project');
  if (plan) {
    if (plan.status !== 'completed') throw new Error('Only a completed plan can be deployed');
    const commit = plan.integration?.commit;
    if (!commit || plan.integration.reviewedCommit !== commit) throw new Error('Integrated commit was not reviewed');
    ref = commit;
  }
  if (typeof ref !== 'string' || !/^[0-9a-f]{7,64}$/i.test(ref)) throw new Error('Deploy requires a commit ref');
  const root = project.root;
  const status = await gitText(root, ['status', '--porcelain'], gitImpl);
  if (status) throw new Error('Working tree is dirty');
  const branch = await gitText(root, ['branch', '--show-current'], gitImpl);
  if (branch !== deploy.branch) throw new Error('Live branch does not match deploy.branch');
  const prevHead = await gitText(root, ['rev-parse', 'HEAD'], gitImpl);
  const ancestor = await gitImpl(root, ['merge-base', '--is-ancestor', prevHead, ref], { allowFailure: true });
  if (!ancestor.ok) throw new Error('Commit is not a fast-forward of the live branch');
  // A completed plan is normally merged already, so HEAD is the new code and the
  // state to return to is the commit the plan started from.
  const deployedHead = await gitText(root, ['rev-parse', ref + '^{commit}'], gitImpl);
  let rollbackHead = prevHead;
  if (plan && deploy.rollback && prevHead === deployedHead) {
    const base = plan.baseHead;
    const usable = typeof base === 'string' && /^[0-9a-f]{7,64}$/i.test(base) &&
      (await gitImpl(root, ['merge-base', '--is-ancestor', base, ref], { allowFailure: true })).ok;
    if (!usable) throw new Error('Plan has no usable baseHead to roll back to');
    rollbackHead = await gitText(root, ['rev-parse', base + '^{commit}'], gitImpl);
  }
  const date = dateStamp(now);
  const destination = expandDestination(deploy.backup.destination, { project: projectId, date, desktop: path.join(os.homedir(), 'Desktop') });
  const backupRoot = path.isAbsolute(destination) ? destination : path.resolve(root, destination);
  const listedFiles = backupFiles(root, deploy.backup.files);
  const found = withDatabaseSidecars(listedFiles.found);
  const record = { at: now, dryRun: Boolean(dryRun), ok: false, project: projectId, planId: plan?.id ?? null, prevHead, rollbackHead, newHead: null,
    backupPath: backupRoot, backedUp: found.map(file => file.rel), skipped: listedFiles.skipped, preChecks: null, publishVerify: null, verify: [], sqlite: [],
    rolledBack: false };
  if (dryRun) { record.ok = true; record.target = ref; return record; }
  const runName = String(deployId ?? crypto.randomUUID()).replace(/[^A-Za-z0-9-]/g, '').slice(0, 36);
  const backupPath = allocateDir(backupRoot, 'deploy-' + now + '-' + runName);
  record.backupPath = backupPath;
  record.backedUp = [];
  const logDir = name => allocateDir(backupPath, name);
  const ownedApp = [];
  let restartStarted = false, dbSets = [];
  const sqliteBefore = [];
  // Taken at the cutover, so writes the old app commits during prechecks are
  // part of the snapshot a failed candidate is rolled back to.
  const snapshot = async () => {
    const listed = backupFiles(root, deploy.backup.files);
    const current = withDatabaseSidecars(listed.found);
    const { copies, consistent } = copyBackup(current, backupPath);
    dbSets = databaseSets(copies, { consistent });
    record.backedUp = current.map(file => file.rel);
    record.skipped = listed.skipped;
    if (dbSets.length) record.backupConsistent = consistent;
    for (const checkSpec of deploy.verify.sqlite) {
      const file = path.resolve(root, checkSpec.file);
      const value = fs.existsSync(file) ? await querySqlite(file, checkSpec.query) : null;
      sqliteBefore.push({ file: checkSpec.file, query: checkSpec.query, value });
    }
  };
  if (prevHead !== ref) await gitText(root, ['merge', '--ff-only', ref], gitImpl);
  const fail = async (reason) => {
    record.ok = false; record.reason = reason;
    if (deploy.rollback) await rollback(record, sqliteBefore);
    return record;
  };
  // From here the candidate is checked out, so every exit goes through fail().
  try {
    record.newHead = await gitText(root, ['rev-parse', 'HEAD'], gitImpl);
    if (deploy.preChecks) {
      const checked = await check(project);
      record.preChecks = { ok: Boolean(checked.ok) };
      if (!checked.ok) return await fail('Pre-deploy checks failed');
    }
    if (project.publish?.verify) {
      const isolated = openCheckEnvironment(project.checkEnv);
      try {
        const result = await command(project.publish.verify, root, { env: isolated.env ?? workerEnvironment() });
        record.publishVerify = { ok: Boolean(result.ok), code: result.code ?? null };
        if (!result.ok) return await fail('publish.verify failed');
      } finally { isolated.cleanup(); }
    }
    await snapshot();
    const childEnv = restartEnvironment(deploy.restart);
    record.restart = [];
    for (const spec of deploy.restart.commands) {
      restartStarted = true;
      const result = await restartCommand(spec, root, { env: childEnv, timeoutMs: (spec.timeoutSeconds ?? 120) * 1000, logDir: logDir('restart-' + record.restart.length),
        ...(deploy.restart.stopCommands.length ? {} : { processTools }) });
      record.restart.push({ command: spec.command, ok: Boolean(result.ok), code: result.code ?? null, detached: Boolean(result.detached), output: result.output ?? '' });
      if (result.owned?.length) { ownedApp.push(...result.owned); record.ownedProcesses = [...ownedApp]; }
      if (!result.ok) return await fail('Restart command failed');
    }
    const verified = await verifyAll(deploy, root, sqliteBefore, fetchImpl, querySqlite);
    record.verify = verified.http; record.sqlite = verified.sqlite;
    if (!verified.ok) return await fail('Deploy verification failed');
    record.ok = true;
    return record;
  } catch (error) {
    return fail('Deploy step failed after merge: ' + redact(String(error?.message ?? error)).slice(0, 500));
  }

  async function rollback(current, before) {
    const manual = reason => { current.needsManual = true; current.manualReason ??= reason; };
    const refuseCode = reason => {
      current.rolledBack = false;
      current.codeRollback = { refused: true, reason };
      current.rollbackError = 'code rollback refused: ' + reason;
      current.dbRestore = { needed: restartStarted && dbSets.length > 0, restored: false, files: [], reason: 'Code rollback was refused' };
      // A late refusal can come after the stop commands, so the app may be down.
      const appStopped = Boolean(current.rollbackStop?.length);
      if (appStopped) current.rollbackRestart = { skipped: true, reason: current.rollbackError };
      manual('Rollback stopped to protect changes made during the deploy: ' + reason + (appStopped ? '; the app was stopped and not restarted' : ''));
    };
    const expected = { branch: deploy.branch, head: deployedHead, rollbackHead };
    try {
      const earlier = await interveningChanges(root, expected, gitImpl);
      if (earlier) return refuseCode(earlier);
      const env = restartEnvironment(deploy.restart);
      // Before a restart the running app never loaded the new code, so its
      // database is live and correct: only the checkout is put back.
      let stopped = false, stopFailure = null;
      if (restartStarted && deploy.restart.stopCommands.length) {
        current.rollbackStop = [];
        stopped = true;
        for (const spec of deploy.restart.stopCommands) {
          const result = await restartCommand(spec, root, { env, timeoutMs: (spec.timeoutSeconds ?? 120) * 1000, logDir: logDir('rollback-stop-' + current.rollbackStop.length) });
          current.rollbackStop.push({ command: spec.command, ok: Boolean(result.ok), code: result.code ?? null, detached: Boolean(result.detached), output: result.output ?? '' });
          if (!result.ok) { stopped = false; stopFailure = 'Stop command failed'; break; }
        }
        if (stopped && dbSets.length && !await confirmDatabaseReleased(dbSets, databaseInUse, releaseWaitMs)) {
          stopped = false;
          stopFailure = 'Database is still in use after the stop commands';
        }
      } else if (restartStarted && dbSets.length && ownedApp.length) {
        // No stop command: stop only the processes this deploy started.
        current.rollbackStop = [];
        for (const item of ownedApp) {
          const result = await terminateWorkerTree(item, { tools: processTools }).catch(() => ({ outcome: 'unconfirmed' }));
          current.rollbackStop.push({ pid: item.pid, startedAt: item.startedAt, outcome: result.outcome });
          if (!['gone', 'killed'].includes(result.outcome)) stopFailure = 'Could not confirm that the app started by this deploy has exited';
        }
        if (!stopFailure && !await confirmDatabaseReleased(dbSets, databaseInUse, releaseWaitMs)) stopFailure = 'Database is still in use after stopping the app started by this deploy';
        stopped = !stopFailure;
      }
      // Stopping can take a while, so the tree is checked again at the last moment.
      const late = await interveningChanges(root, expected, gitImpl);
      if (late) return refuseCode(late);
      const reset = await gitImpl(root, ['reset', '--hard', rollbackHead], { allowFailure: true });
      const head = await gitText(root, ['rev-parse', 'HEAD'], gitImpl);
      const codeRestored = Boolean(reset.ok) && head === rollbackHead;
      current.newHead = head;
      if (!restartStarted) current.dbRestore = { needed: false, restored: false, files: [] };
      else if (!codeRestored) current.dbRestore = { needed: dbSets.length > 0, restored: false, files: [], reason: 'Code rollback failed' };
      else if (stopFailure && dbSets.length) current.dbRestore = { needed: true, restored: false, files: [], reason: stopFailure };
      else current.dbRestore = restoreDatabaseSets(dbSets, backupPath, stopped, restoreOps);
      const dbOk = !current.dbRestore.needed || current.dbRestore.restored;
      current.rolledBack = codeRestored && dbOk;
      if (!codeRestored) current.rollbackError = 'code rollback failed';
      else if (!dbOk) current.rollbackError = 'database not restored: ' + current.dbRestore.reason;
      if (!codeRestored || !dbOk) {
        // The old app must not start on mixed code or a database in an unknown state.
        if (restartStarted) current.rollbackRestart = { skipped: true, reason: current.rollbackError };
        current.rollbackVerify = { ok: false, skipped: true, verify: [], sqlite: [] };
        manual(current.rollbackError + (restartStarted ? '; the app was not restarted' : ''));
        return;
      }
      if (restartStarted) {
        record.restart ??= [];
        for (const spec of deploy.restart.commands) {
          const result = await restartCommand(spec, root, { env, timeoutMs: (spec.timeoutSeconds ?? 120) * 1000, logDir: logDir('rollback-restart-' + record.restart.length) });
          record.restart.push({ command: spec.command, ok: Boolean(result.ok), code: result.code ?? null, detached: Boolean(result.detached), output: result.output ?? '' });
          if (!result.ok) { manual('Restart after rollback failed'); break; }
        }
      }
      // Without a restore the app keeps writing, so the pre-deploy values no longer apply.
      let again;
      try { again = await verifyAll(deploy, root, current.dbRestore.restored ? before : [], fetchImpl, querySqlite); }
      catch { again = { ok: false, http: [], sqlite: [] }; }
      current.rollbackVerify = { ok: again.ok, verify: again.http, sqlite: again.sqlite };
      if (!again.ok) manual('Verification after rollback failed');
    } catch (error) {
      current.rolledBack = false;
      current.rollbackError = 'rollback failed: ' + redact(String(error?.message ?? error)).slice(0, 500);
      manual(current.rollbackError);
    }
  }
}

async function verifyAll(deploy, root, sqliteBefore, fetchImpl, querySqlite, retryDelayMs = 150) {
  const http = [];
  let ok = true;
  for (const check of deploy.verify.http) {
    let attempt = 0, last = { ok: false, url: check.url, status: null, booleans: [] };
    while (attempt < deploy.verify.retries) {
      attempt++;
      last = await httpCheck(check, fetchImpl, deploy.verify.timeoutMs);
      if (last.ok) break;
      if (attempt < deploy.verify.retries && retryDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      }
    }
    http.push(last);
    if (!last.ok) ok = false;
  }
  const sqlite = [];
  for (const before of sqliteBefore) {
    const file = path.resolve(root, before.file);
    let value = null;
    if (fs.existsSync(file)) value = await querySqlite(file, before.query);
    const unchanged = value === before.value;
    const numeric = typeof value === 'number' && typeof before.value === 'number';
    sqlite.push({ file: before.file, ok: unchanged, ...(numeric ? { before: before.value, after: value } : { unchanged }) });
    if (!unchanged) ok = false;
  }
  return { ok, http, sqlite };
}

const MAX_VERIFY_BODY_BYTES = 1024 * 1024;

async function httpCheck(check, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(check.url, { signal: controller.signal, redirect: 'error' });
    const status = response.status;
    if (status !== check.expectStatus) return { ok: false, url: check.url, status, booleans: [] };
    if (!check.jsonPath) return { ok: true, url: check.url, status, booleans: [] };
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_VERIFY_BODY_BYTES) return { ok: false, url: check.url, status, booleans: [] };
    const body = JSON.parse(text);
    const view = booleanView(pathGet(body, check.jsonPath), check.expect);
    return { ok: view.ok, url: check.url, status, booleans: view.booleans };
  } catch { return { ok: false, url: check.url, status: null, booleans: [] }; }
  finally { clearTimeout(timer); }
}
