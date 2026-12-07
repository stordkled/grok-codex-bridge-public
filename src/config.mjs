import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeRuntimeAccess } from './core/runtime-access.mjs';
import { normalizeCheckEnv } from './core/check-env.mjs';
import { normalizeDeploy } from './deploy.mjs';
import { normalizeWebhook } from './notify.mjs';
import { DEFAULT_ARCHIVE_AFTER_DAYS, DEFAULT_LOG_MAX_BYTES, DEFAULT_LOG_KEEP } from './maintenance.mjs';
import { normalizeAutoContinue } from './core/auto-continue.mjs';
import { normalizePlanTemplate } from './core/plan-template.mjs';
import { normalizeKnownFailures } from './core/known-failures.mjs';
import { DEFAULT_HEARTBEAT_MS, DEFAULT_STALE_MS } from './daemon-liveness.mjs';
import { readJsonFile } from './json-file.mjs';

export const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MAX_TEXT = 32000;
// Long-running plans may hold a slot for up to eight hours, so allow more
// parallel slots than the old five-slot pilot limit.
export const MAX_CONCURRENT = 12;
export const DEFAULT_MAX_CONCURRENT = 8;
export const MAX_MINUTES = 480;
export const DEFAULT_MAX_MINUTES = 480;
export const DEFAULT_AUTO_RETRIES = 2;
export const BILLING_MODES = ['observe', 'strict'];
export function requireText(value, name, max = MAX_TEXT) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(name + ' must be a non-empty string of at most ' + max + ' characters');
  }
  return value.trim();
}
export function positiveInt(value, name, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error('Invalid ' + name);
  return value;
}
function boundedInt(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error('Invalid ' + name);
  return value;
}
export function initialize(home = HOME) {
  const target = path.join(home, 'bridge.config.json');
  if (!fs.existsSync(target)) fs.copyFileSync(path.join(home, 'bridge.config.example.json'), target);
  fs.mkdirSync(path.join(home, '.bridge'), { recursive: true });
  return target;
}
export function validateCommand(command) {
  if (!command || typeof command.command !== 'string' || !command.command.trim() ||
      !Array.isArray(command.args) || command.args.some(x => typeof x !== 'string')) {
    throw new Error('Commands must specify command and a string args array; shell strings are not supported');
  }
  if (command.timeoutSeconds !== undefined) positiveInt(command.timeoutSeconds, 'timeoutSeconds', 3600);
  return command;
}
export function loadConfig(home = HOME) {
  const config = readJsonFile(path.join(home, 'bridge.config.json'));
  positiveInt(config.maxConcurrent, 'maxConcurrent', MAX_CONCURRENT);
  config.limits ??= {};
  positiveInt(config.limits.maxFollowups, 'maxFollowups', 10);
  positiveInt(config.limits.maxNoProgress, 'maxNoProgress', 3);
  const maxMinutes = config.limits.maxMinutes ?? DEFAULT_MAX_MINUTES;
  positiveInt(maxMinutes, 'maxMinutes', MAX_MINUTES);
  config.limits.maxMinutes = maxMinutes;
  const autoRetries = config.limits.maxAutoRetries ?? DEFAULT_AUTO_RETRIES;
  if (!Number.isInteger(autoRetries) || autoRetries < 0 || autoRetries > 10) throw new Error('Invalid maxAutoRetries');
  config.limits.maxAutoRetries = autoRetries;
  config.limits.maxFollowupExtensions = boundedInt(config.limits.maxFollowupExtensions ?? 2, 'maxFollowupExtensions', 0, 10);
  config.limits.followupExtension = positiveInt(config.limits.followupExtension ?? 3, 'followupExtension', 20);
  config.limits.maxRateLimitResumes = boundedInt(config.limits.maxRateLimitResumes ?? 3, 'maxRateLimitResumes', 0, 10);
  config.limits.maxRateLimitWaitMinutes = positiveInt(config.limits.maxRateLimitWaitMinutes ?? 360, 'maxRateLimitWaitMinutes', 720);
  config.limits.maxCheckAutoContinues = boundedInt(config.limits.maxCheckAutoContinues ?? 2, 'maxCheckAutoContinues', 0, 5);
  const daemon = config.daemon ?? {};
  daemon.heartbeatMs = positiveInt(daemon.heartbeatMs ?? DEFAULT_HEARTBEAT_MS, 'daemon.heartbeatMs', 300000);
  if (daemon.heartbeatMs < 5000) throw new Error('Invalid daemon.heartbeatMs');
  daemon.staleMs = positiveInt(daemon.staleMs ?? DEFAULT_STALE_MS, 'daemon.staleMs', 3600000);
  if (daemon.staleMs < daemon.heartbeatMs * 2) throw new Error('daemon.staleMs must be at least twice daemon.heartbeatMs');
  if (daemon.autoRestart === undefined) daemon.autoRestart = true;
  if (typeof daemon.autoRestart !== 'boolean') throw new Error('daemon.autoRestart must be boolean');
  config.daemon = daemon;
  const billing = config.billing ?? { mode: 'observe' };
  if (!BILLING_MODES.includes(billing.mode)) throw new Error('Invalid billing.mode; use observe or strict');
  config.billing = billing;
  const maintenance = config.maintenance ?? {};
  maintenance.archiveAfterDays = boundedInt(maintenance.archiveAfterDays ?? DEFAULT_ARCHIVE_AFTER_DAYS, 'archiveAfterDays', 1, 3650);
  maintenance.logMaxBytes = positiveInt(maintenance.logMaxBytes ?? DEFAULT_LOG_MAX_BYTES, 'logMaxBytes', 1024 * 1024 * 1024);
  maintenance.logKeep = boundedInt(maintenance.logKeep ?? DEFAULT_LOG_KEEP, 'logKeep', 1, 50);
  config.maintenance = maintenance;
  if (config.policy !== undefined && (!config.policy || typeof config.policy !== 'object' || Array.isArray(config.policy))) throw new Error('policy must be an object');
  config.policy = { ...(config.policy ?? {}), autoContinue: normalizeAutoContinue(config.policy?.autoContinue) };
  if (config.notify !== undefined) {
    if (!config.notify || typeof config.notify !== 'object' || Array.isArray(config.notify)) throw new Error('notify must be an object');
    config.notify = { webhook: normalizeWebhook(config.notify.webhook) };
  }
  if (!config.projects || typeof config.projects !== 'object') throw new Error('projects is required');
  const roots = [];
  for (const [name, project] of Object.entries(config.projects)) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Error('Invalid project name');
    project.root = fs.realpathSync(path.resolve(home, requireText(project.root, 'project.root')));
    if (!fs.statSync(project.root).isDirectory()) throw new Error('Project root must be a directory');
    if (!Array.isArray(project.checks) || !project.checks.length) throw new Error(name + ': at least one check is required');
    project.checks.forEach(validateCommand);
    if (project.checkProfiles !== undefined) {
      if (!project.checkProfiles || typeof project.checkProfiles !== 'object' || Array.isArray(project.checkProfiles)) throw new Error(name + ': invalid checkProfiles');
      for (const [id, checks] of Object.entries(project.checkProfiles)) {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !Array.isArray(checks) || !checks.length) throw new Error(name + ': invalid named checks');
        checks.forEach(validateCommand);
      }
    }
    // Owner-only opt-in. Absent means the worker keeps the isolated worktree
    // with no shell, no localhost fetch and no live project reads.
    if (project.runtimeAccess !== undefined) project.runtimeAccess = normalizeRuntimeAccess(project.runtimeAccess, name);
    if (project.prepare !== undefined) {
      if (!Array.isArray(project.prepare)) throw new Error(name + ': prepare must be an array of registered commands');
      project.prepare.forEach(validateCommand);
    }
    if (project.checkEnv !== undefined) project.checkEnv = normalizeCheckEnv(project.checkEnv, name);
    if (project.deploy !== undefined) project.deploy = normalizeDeploy(project.deploy, name);
    if (project.planTemplate !== undefined) project.planTemplate = normalizePlanTemplate(project.planTemplate, name, project, null, validateCommand);
    if (project.knownFailures !== undefined) project.knownFailures = normalizeKnownFailures(project.knownFailures, name + '.knownFailures');
    const pub = project.publish ?? { enabled: false };
    // Registering publish paths is enough to use publishing; owners only need
    // enabled:false to opt out. Branch and remote default to the current
    // branch and origin, and are resolved against the repository at run time.
    if (pub.enabled === undefined) pub.enabled = Array.isArray(pub.paths) && pub.paths.length > 0;
    if (pub.enabled) {
      if (pub.branch !== undefined) {
        requireText(pub.branch, 'publish.branch', 200);
        if (pub.branch.startsWith('-') || /[\s~^:?*\[\]\\]/.test(pub.branch)) throw new Error('Invalid publishing branch');
      }
      if (pub.remote !== undefined) {
        requireText(pub.remote, 'publish.remote', 2000);
        if (pub.remote.startsWith('-') || /[\s\x00-\x1f]/.test(pub.remote)) throw new Error('Invalid publishing remote');
      }
      if (!Array.isArray(pub.paths) || !pub.paths.length) throw new Error('publish.paths must explicitly list files/directories to commit');
      for (const p of pub.paths) {
        if (typeof p !== 'string' || !p || p === '.' || path.isAbsolute(p) ||
            p.split(/[\\/]/).some(x => x === '..' || x === '.git' || x === '.bridge') ||
            /[*?\[\]:]/.test(p)) throw new Error('publish.paths must be explicit relative paths');
      }
      if (pub.deploy) validateCommand(pub.deploy);
    }
    if (pub.verify) validateCommand(pub.verify);
    project.publish = pub;
    roots.push(project.root);
  }
  // Optional. Absent keeps worktrees under <home>/.bridge/worktrees.
  if (config.worktreeRoot !== undefined) {
    const value = config.worktreeRoot;
    if (typeof value !== 'string' || !/^[\x20-\x7e]+$/.test(value) || !path.isAbsolute(value)) throw new Error('worktreeRoot must be an absolute ASCII path');
    config.worktreeRoot = path.resolve(value);
    if (roots.some(root => rootsOverlap(root, config.worktreeRoot))) throw new Error('worktreeRoot must not overlap a project root');
  }
  // Ancestor/descendant roots also share a lock, not only identical paths.
  config.home = home;
  // Owner policy: dirty trees no longer block plan start by default.
  // Overlap checks on apply still protect uncommitted local files.
  if (config.allowUncommitted === undefined) config.allowUncommitted = true;
  if (typeof config.allowUncommitted !== 'boolean') throw new Error('allowUncommitted must be boolean');
  for (const project of Object.values(config.projects)) {
    if (project.allowUncommitted === undefined) project.allowUncommitted = config.allowUncommitted;
    if (typeof project.allowUncommitted !== 'boolean') throw new Error('project.allowUncommitted must be boolean');
  }
  config.codex ??= { executable: 'auto', model: null };
  return config;
}
export function rootsOverlap(a, b) {
  const norm = s => process.platform === 'win32' ? path.resolve(s).toLowerCase() : path.resolve(s);
  a = norm(a); b = norm(b);
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}
export function endpoint(home) {
  const key = crypto.createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 20);
  return process.platform === 'win32' ? '\\\\.\\pipe\\grok-codex-' + key : path.join(home, '.bridge', 'control.sock');
}
export function redact(text) {
  return String(text ?? '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    .replace(/(?:sk-|xai-)[a-zA-Z0-9_-]{12,}/g, '[REDACTED]')
    .replace(/\b(?:AIza[\w-]{20,}|AQ\.[\w-]{24,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[^\s"']+/gi, '$1[REDACTED]')
    .replace(/((?:x-dsh-auth-token|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password)\s*["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]');
}
export function sanitize(value) {
  if (typeof value === 'string') return redact(value).slice(-32000);
  if (Array.isArray(value)) return value.slice(0, 100).map(sanitize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 1000)
    .map(([key, item]) => [key, /^(?:access_token|refresh_token|api_key|password|x-api-key|x-dsh-auth-token|authorization)$/i.test(key) ? '[REDACTED]' : sanitize(item)]));
  return value;
}
