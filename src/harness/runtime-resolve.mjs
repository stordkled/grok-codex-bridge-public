// Resolve a harness executable at job start so worker CLI updates (new hash or
// version directories, relaunchers, PATH changes) keep working without anyone
// editing harnesses.json. Nothing here downloads or upgrades a tool.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOME } from '../config.mjs';
import { workerEnvironment } from './contracts.mjs';

const CACHE_MS = 60000;
const versionCache = new Map();
const isWindows = process.platform === 'win32';

function envValue(env, name) {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find(item => item.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

export function expandEnv(text, env = process.env) {
  return String(text).replace(/%([A-Za-z0-9_()]+)%/g, (all, name) => envValue(env, name) ?? all)
    .replace(/^~(?=[\\/]|$)/, () => envValue(env, 'USERPROFILE') ?? envValue(env, 'HOME') ?? '~');
}

const hasWildcard = text => /[*?]/.test(text);
function segmentPattern(segment) {
  const source = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + source + '$', isWindows ? 'i' : '');
}
function isFile(file) { try { return fs.statSync(file).isFile(); } catch { return false; } }
function mtime(file) { try { return fs.statSync(file).mtimeMs; } catch { return 0; } }

// Expands `*` / `?` inside path segments. Returns [{ file, matched }] where
// matched holds the directory or file names that filled the wildcards.
export function expandPattern(pattern, env = process.env) {
  const text = path.normalize(expandEnv(pattern, env));
  if (!hasWildcard(text)) return isFile(text) ? [{ file: text, matched: '' }] : [];
  const root = path.parse(text).root;
  const parts = text.slice(root.length).split(/[\\/]+/).filter(Boolean);
  let current = [{ file: root || '.', matched: [] }];
  for (const part of parts) {
    const next = [];
    for (const base of current) {
      if (!hasWildcard(part)) {
        const file = path.join(base.file, part);
        if (fs.existsSync(file)) next.push({ file, matched: base.matched });
        continue;
      }
      let names = [];
      try { names = fs.readdirSync(base.file); } catch { continue; }
      const regex = segmentPattern(part);
      for (const name of names) if (regex.test(name)) next.push({ file: path.join(base.file, name), matched: [...base.matched, name] });
    }
    current = next;
    if (!current.length) return [];
  }
  return current.filter(item => isFile(item.file)).map(item => ({ file: item.file, matched: item.matched.join('/') }));
}

export function findOnPath(name, env = process.env) {
  const dirs = String(envValue(env, 'PATH') ?? '').split(path.delimiter).map(item => item.trim().replace(/^"|"$/g, '')).filter(Boolean);
  // shell:false spawns cannot run .cmd/.bat shims, so only real executables count.
  const names = isWindows && !path.extname(name) ? [name + '.exe'] : [name];
  for (const dir of dirs) for (const item of names) {
    const file = path.join(dir, item);
    if (isFile(file)) return file;
  }
  return null;
}

export function parseVersion(text) {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]*[0-9A-Za-z]))?/.exec(String(text ?? ''));
  if (!match) return null;
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)], pre: match[4] ?? '' };
}

// > 0 when a is newer. Unparseable versions compare equal.
export function compareVersions(a, b) {
  const left = parseVersion(a), right = parseVersion(b);
  if (!left || !right) return left ? 1 : right ? -1 : 0;
  for (let i = 0; i < 3; i++) if (left.parts[i] !== right.parts[i]) return left.parts[i] - right.parts[i];
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre.localeCompare(right.pre, 'en', { numeric: true });
}

export function probeEnvironment(stateRoot) {
  const privateHome = stateRoot ?? path.join(HOME, '.bridge', 'probes', 'harness');
  return workerEnvironment({
    XDG_DATA_HOME: path.join(privateHome, 'data'), XDG_CONFIG_HOME: path.join(privateHome, 'config'),
    XDG_CACHE_HOME: path.join(privateHome, 'cache'), XDG_STATE_HOME: path.join(privateHome, 'state') });
}

// Runs `<executable> [...prefixArgs] --version`. Returns the trimmed output or
// null when the binary cannot run. Cached briefly per file identity.
export function readVersion(executable, prefixArgs = [], { env, stateRoot, now = Date.now() } = {}) {
  let identity = '';
  try { const stat = fs.statSync(executable); identity = stat.size + ':' + stat.mtimeMs; } catch { return null; }
  const key = JSON.stringify([executable, prefixArgs, identity, stateRoot ?? '']);
  const cached = versionCache.get(key);
  if (cached && now - cached.at < CACHE_MS) return cached.version;
  const result = spawnSync(executable, [...prefixArgs, '--version'], {
    encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false, env: env ?? probeEnvironment(stateRoot) });
  const version = result.error || result.status !== 0 ? null : ((result.stdout ?? '').trim() || null);
  versionCache.set(key, { at: now, version });
  return version;
}
export function clearVersionCache() { versionCache.clear(); }

// A prefix argument may contain a wildcard (e.g. a pnpm store directory with a
// version and peer hash). The newest matching version wins; then newest mtime.
export function resolveArgument(argument, env = process.env) {
  if (typeof argument !== 'string' || !hasWildcard(argument)) return argument;
  const matches = expandPattern(argument, env)
    .sort((a, b) => compareVersions(b.matched, a.matched) || mtime(b.file) - mtime(a.file));
  return matches[0]?.file ?? argument;
}

const samePath = (a, b) => isWindows ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

/**
 * runtime.executable  configured path (always kept as a fallback candidate)
 * runtime.candidates  optional list: absolute paths with `*` wildcards,
 *                     `%VAR%` expansions, or `PATH:<name>` lookups
 * Every candidate that exists and answers --version is ranked: highest
 * version first, then candidate order, then newest file. If nothing works the
 * configured path is returned unchanged so the probe reports the failure.
 */
export function resolveHarnessRuntime(config, { env = process.env, versionOf } = {}) {
  const runtime = config?.runtime ?? {};
  const configured = runtime.executable;
  const prefixArgs = (runtime.prefixArgs ?? []).map(argument => resolveArgument(argument, env));
  const read = versionOf ?? (file => readVersion(file, prefixArgs, { stateRoot: runtime.stateRoot }));
  const patterns = Array.isArray(runtime.candidates) ? runtime.candidates.filter(item => typeof item === 'string' && item) : [];
  if (configured && configured !== 'auto') patterns.push(configured);
  const found = [];
  patterns.forEach((pattern, order) => {
    const matches = pattern.startsWith('PATH:') ? [findOnPath(pattern.slice(5), env)].filter(Boolean).map(file => ({ file, matched: '' })) : expandPattern(pattern, env);
    for (const match of matches) if (!found.some(item => samePath(item.file, match.file))) found.push({ ...match, source: pattern, order });
  });
  const working = [];
  for (const item of found) {
    const version = read(item.file);
    if (version) working.push({ ...item, version, mtime: mtime(item.file) });
  }
  working.sort((a, b) => compareVersions(b.version, a.version) || compareVersions(b.matched, a.matched) || a.order - b.order || b.mtime - a.mtime);
  const best = working[0];
  if (!best) return { ok: false, executable: configured, prefixArgs, version: null, source: 'configured', configured, candidatesFound: found.length };
  return { ok: true, executable: best.file, prefixArgs, version: best.version, source: best.source, configured,
    changed: !configured || configured === 'auto' || !samePath(best.file, expandEnv(configured, env)), candidatesFound: found.length };
}
