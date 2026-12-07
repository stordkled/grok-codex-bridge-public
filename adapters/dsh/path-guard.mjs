import fs from 'node:fs';
import path from 'node:path';
import { isPrivateHost, isProtectedRuntimePath, localhostUrl, normalizeRuntimeAccess,
  hostCommandLines, localhostCommandLines, resolveRuntimePath, validateRuntimeCommandPaths } from '../../src/core/runtime-access.mjs';

export const name = 'bridge-dsh-path-guard';
export const inject = ['tools'];

function checkWebFetch(args) {
  if (!args || typeof args.url !== 'string' || !args.url.trim()) return 'A public http/https URL is required';
  if (args.sandbox_permissions && args.sandbox_permissions !== 'use_default') return 'Permission escalation requires the user';
  let url; try { url = new URL(args.url); } catch { return 'Invalid URL'; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'Only http/https URLs may be fetched';
  if (url.username || url.password) return 'URLs with embedded credentials are not allowed';
  return undefined;
}

function hostnameOf(value) {
  try { return new URL(String(value)).hostname; } catch { return ''; }
}

// The owner registers whole command lines. The worker may run one of them
// verbatim, but cannot append, pipe or redirect anything.
function checkHostCommand(host, execution) {
  const args = execution.arguments ?? {};
  if (Object.keys(args).some(key => !['command', 'timeout', 'yield_time_ms'].includes(key)) ||
      Object.entries(args).some(([key, value]) => key !== 'command' && (!Number.isFinite(value) || value < 0))) {
    return 'Host commands must be one registered command line without extra execution options';
  }
  if (typeof args.command !== 'string' || !host.commands.includes(args.command)) return 'Only the owner-registered host commands may run';
  try {
    const normalizeRoot = value => process.platform === 'win32' ? value.toLowerCase() : value;
    if (normalizeRoot(fs.realpathSync(host.root)) !== normalizeRoot(host.root)) return 'Runtime project root changed after registration';
    const index = host.ownerLines.indexOf(args.command);
    if (index >= 0) {
      if (execution.name.toLowerCase() !== host.ownerShell) return 'Use the matching ' + host.ownerShell + ' host command';
      validateRuntimeCommandPaths(host.root, host.ownerCommands[index]);
    }
    else if (!host.fetchCommands[execution.name.toLowerCase()]?.includes(args.command)) return 'Use the matching bash or pwsh HTTP GET command';
  } catch { return 'Protected or unsafe host command path'; }
  return undefined;
}

export function createPathGuard(root, readOnly = false, allowWebFetch = false, host = null) {
  root = fs.realpathSync(root);
  const live = host && !readOnly ? {
    root: path.resolve(host.root),
    ownerCommands: normalizeRuntimeAccess({ enabled: true, commands: host.commands ?? [],
      allowLocalhost: host.allowLocalhost, localhostPorts: host.localhostPorts }).commands,
    liveRoots: (host.liveRoots ?? []).map(item => {
      resolveRuntimePath(host.root, item, { mustExist: true });
      return path.resolve(host.root, item);
    }),
    allowLocalhost: host.allowLocalhost === true,
    localhostPorts: Array.isArray(host.localhostPorts) ? host.localhostPorts : []
  } : null;
  if (live) {
    live.ownerCommands.forEach(command => validateRuntimeCommandPaths(live.root, command));
    live.ownerShell = process.platform === 'win32' ? 'pwsh' : 'bash';
    live.ownerLines = hostCommandLines(live.root, live.ownerCommands, live.ownerShell);
    live.fetchCommands = { bash: localhostCommandLines(live.root, live), pwsh: localhostCommandLines(live.root, live, 'pwsh') };
    live.commands = [...live.ownerLines, ...live.fetchCommands.bash, ...live.fetchCommands.pwsh];
  }
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  const inside = (base, target) => {
    const relative = path.relative(normalize(base), normalize(target));
    return relative === '' || !relative.startsWith('..') && !path.isAbsolute(relative);
  };
  const liveBase = target => live?.liveRoots.map(base => ({ base,
    resolved: resolveRuntimePath(live.root, base, { mustExist: true }) })).find(item => inside(item.base, target));
  // One protected-path definition is shared with config validation, so the
  // guard cannot drift from what the owner is allowed to register. A colon is
  // also refused to keep Windows drive letters and alternate streams out.
  const protectedPart = value => isProtectedRuntimePath(value) || value.includes(':');
  // Walk up to the first existing ancestor so a symlinked directory cannot
  // smuggle a file outside the assigned workspace or the registered live paths.
  // lstat is used so a dangling link still has to resolve; any failure yields
  // null, which the caller treats as a refusal (fail closed).
  const resolveTarget = target => {
    try {
      let ancestor = target;
      while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) {
        const parent = path.dirname(ancestor); if (parent === ancestor) return null; ancestor = parent;
      }
      return path.join(fs.realpathSync(ancestor), path.relative(ancestor, target));
    } catch { return null; }
  };
  return execution => {
    // web_fetch is opt-in, never in read-only/review sessions. Public pages are
    // read-only reference data; private destinations need an owner-registered
    // localhost port and are otherwise refused.
    if (execution.name === 'web_fetch') {
      if (!allowWebFetch || readOnly) return 'Web fetch is not permitted in this DSH session';
      const args = execution.arguments;
      if (live?.allowLocalhost && localhostUrl(live, args?.url)) return checkWebFetch(args);
      // Loopback and LAN addresses are refused even for ordinary public
      // sessions: only an owner-registered localhost port may reach them.
      if (isPrivateHost(hostnameOf(args?.url))) return 'Only the owner-registered 127.0.0.1 ports may be fetched';
      return checkWebFetch(args);
    }
    if (live && /^(?:bash|pwsh|powershell|shell|terminal|run[_-]?command|execute)$/i.test(execution.name)) {
      return checkHostCommand(live, execution);
    }
    if (!['read', 'write', 'edit'].includes(execution.name)) {
      return 'Bridge permits only workspace file read/write/edit' + (allowWebFetch && !readOnly ? ', web_fetch' : '') +
        (live ? ' and the registered host commands' : '') + ' in this DSH profile';
    }
    if (readOnly && execution.name !== 'read') return 'This review is read-only';
    const args = execution.arguments;
    if (!args || typeof args.file_path !== 'string' || !args.file_path.trim()) return 'A workspace file_path is required';
    if (args.sandbox_permissions && args.sandbox_permissions !== 'use_default') return 'Permission escalation requires the user';
    const target = path.resolve(root, args.file_path);
    const worktree = inside(root, target);
    let liveRoot;
    try { liveRoot = worktree ? undefined : liveBase(target); }
    catch { return 'Protected or unsafe registered live path'; }
    if (!worktree && !liveRoot) return 'File is outside the assigned workspace' + (live ? ' and the registered live paths' : '');
    if (!worktree && execution.name !== 'read') return 'The live project is read-only; make every change in the assigned worktree';
    // Judge both the requested name and the resolved target: a link inside a
    // granted live read path must not point at a protected file, and a target
    // that cannot be resolved is refused.
    const base = worktree ? root : liveRoot.resolved;
    const resolved = resolveTarget(target);
    if (!resolved) {
      return worktree ? 'Symlink target is outside the assigned workspace' : 'Symlink target is outside the registered live paths';
    }
    if (protectedPart(path.relative(worktree ? root : live.root, target)) ||
        protectedPart(path.relative(worktree ? root : live.root, resolved))) {
      return 'Protected credentials or control file';
    }
    if (!inside(base, resolved)) {
      return worktree ? 'Symlink target is outside the assigned workspace' : 'Symlink target is outside the registered live paths';
    }
    return undefined;
  };
}

export function apply(ctx, config) {
  if (!config?.root || typeof config.root !== 'string') throw new Error('Bridge DSH guard requires its registered workspace');
  const unguard = ctx.tools.guard(createPathGuard(config.root, config.readOnly === true, config.allowWebFetch === true,
    config.hostRuntime ?? null));
  // This dedicated runtime has one global guard. restrict() is agent-scoped
  // in DSH 0.2.1 and would throw here, silently leaving a failed plugin.
  if (config.readyFile) fs.writeFileSync(config.readyFile, JSON.stringify({ nonce: config.nonce, pid: process.pid }));
  ctx.on('dispose', () => { unguard(); if (config.readyFile) fs.rmSync(config.readyFile, { force: true }); });
}
