import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Engine } from './engine.mjs';
import { HOME, endpoint, initialize, loadConfig, redact } from './config.mjs';
import { authenticated, controlFile } from './control.mjs';
import { loadRegistry } from './harness/registry.mjs';
import { Coordinator } from './core/coordinator.mjs';
import { Capacity } from './core/store.mjs';
import { writeHeartbeat, clearHeartbeat, processAlive, DEFAULT_HEARTBEAT_MS } from './daemon-liveness.mjs';
import { createNotifier, notifyBody, BRIDGE_VERSION } from './notify.mjs';
import { UsageLog } from './usage.mjs';
import { archivePlansFile, DAY_MS, parseAge } from './maintenance.mjs';

// The 15s timer only covers a socket that has not sent a request yet.
// Once the request line is in, the timer is cleared. A long deploy or review
// must not be destroyed while the handler is still working; checks run in
// child processes, so the heartbeat interval keeps firing.
export function bindControlSocket(socket, { token, dispatch, idleMs = 15000 }) {
  socket.setEncoding('utf8');
  let accepted = false, buffer = '', handled = false;
  socket.setTimeout(idleMs, () => { if (!accepted) socket.destroy(); });
  socket.on('error', () => {});
  socket.on('data', chunk => {
    if (handled) return;
    buffer += chunk;
    if (buffer.length > 256 * 1024) { socket.destroy(); return; }
    const end = buffer.indexOf('\n');
    if (end < 0) return;
    handled = true;
    accepted = true;
    socket.setTimeout(0);
    void (async () => {
      let result;
      try {
        const message = JSON.parse(buffer.slice(0, end));
        if (!authenticated(message.token, token)) throw new Error('Unauthorized');
        result = { ok: true, result: await dispatch(message) };
      } catch (error) { result = { ok: false, error: redact(error.message) }; }
      if (!socket.destroyed) socket.end(JSON.stringify(result) + '\n');
    })();
  });
}
// Distinct from a generic failure so a supervisor can see a deploy needs review.
export const EXIT_DEPLOY_INTERRUPTED = 3;
export async function serve(home = HOME, { deployShutdownMs, exit = code => process.exit(code) } = {}) {
  initialize(home);
  const lockPath = path.join(home, '.bridge', 'daemon.lock');
  if (fs.existsSync(lockPath)) {
    const pid = Number(fs.readFileSync(lockPath, 'utf8'));
    if (processAlive(pid)) throw new Error('Bridge is already running (PID ' + pid + ')');
    fs.unlinkSync(lockPath);
  }
  const lock = fs.openSync(lockPath, 'wx', 0o600);
  fs.writeFileSync(lock, String(process.pid)); fs.closeSync(lock);
  let server, engine, coordinator;
  const sockets = new Set();
  const token = crypto.randomBytes(32).toString('hex');
  const cleanup = () => {
    try {
        if (Number(fs.readFileSync(lockPath, 'utf8')) === process.pid) {
        fs.unlinkSync(lockPath);
        if (fs.existsSync(controlFile(home))) fs.unlinkSync(controlFile(home));
        clearHeartbeat(home);
      }
    } catch { /* already removed */ }
    if (process.platform !== 'win32') { try { fs.unlinkSync(endpoint(home)); } catch {} }
  };
  try {
    const config = loadConfig(home);
    try { archivePlansFile({ file: path.join(home, '.bridge', 'plans.json'), olderThanMs: config.maintenance.archiveAfterDays * DAY_MS }); }
    catch (error) { console.error(redact(error.message)); }
    const capacity = new Capacity(config.maxConcurrent);
    engine = new Engine(config, { capacity });
    const registry = loadRegistry(home);
    const registryFingerprint = registry ? crypto.createHash('sha256').update(fs.readFileSync(path.join(home, 'harnesses.json'))).digest('hex') : null;
    if (registry) coordinator = new Coordinator(config, registry, { capacity });
    if (coordinator) {
      coordinator.externalProjectLock = root => engine.hasProjectLock(root);
      engine.externalProjectLock = root => coordinator.hasProjectLock(root);
      coordinator.onDeployFinished = () => { void engine.pump(); };
    }
    if (process.platform !== 'win32' && fs.existsSync(endpoint(home))) fs.unlinkSync(endpoint(home));
    let stopping = false, stopPromise = null, heartbeatSeq = 0, archiveTimer = null;
    const heartbeatMs = config.daemon?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const beat = () => {
      try { writeHeartbeat(home, { pid: process.pid, at: Date.now(), seq: ++heartbeatSeq }); }
      catch (error) { console.error('Bridge heartbeat failed: ' + redact(error?.message ?? error)); }
    };
    beat();
    const heartbeat = setInterval(beat, heartbeatMs);
    heartbeat.unref?.();
    const onSignal = () => { void stopAndExit(); };
    // The daemon lock and heartbeat stay in place until in-flight deploys settle.
    const stop = () => stopPromise ??= (async () => {
      stopping = true;
      engine.stopping = true;
      if (archiveTimer) { clearInterval(archiveTimer); archiveTimer = null; }
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.off('exit', cleanup);
      let drained;
      try {
        [, drained] = await Promise.all([engine.shutdown(), coordinator?.shutdown({ deployTimeoutMs: deployShutdownMs })]);
      } finally { clearInterval(heartbeat); }
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
      cleanup();
      return { interrupted: drained?.interrupted ?? [] };
    })();
    // A deploy that outlived the wait still has pending work, so exit explicitly.
    const stopAndExit = () => stop().then(({ interrupted }) => {
      if (!interrupted.length) return;
      console.error('Bridge stopped with unfinished deploy(s): ' + interrupted.join(', ') + '. Their projects stay locked. Inspect each one, then run: deploy acknowledge DEPLOY_ID --reason TEXT');
      process.exitCode = EXIT_DEPLOY_INTERRUPTED;
      exit(EXIT_DEPLOY_INTERRUPTED);
    }).catch(error => { console.error(redact(error.message)); process.exitCode = 1; });
    const dispatch = async ({ op, args = {} }) => {
      if (stopping && op !== 'ping') throw new Error('Bridge is stopping');
      switch (op) {
        case 'ping': return { running: true, pid: process.pid, version: BRIDGE_VERSION, multiHarness: Boolean(coordinator), registryFingerprint,
          heartbeatAt: Date.now(), heartbeatSeq };
        case 'status': return { ...engine.status(), ...(coordinator?.status() ?? {}),
          daemon: { pid: process.pid, heartbeatAt: Date.now(), heartbeatSeq, stale: false, heartbeat: 'fresh' } };
        case 'inspect': return coordinator?.hasGoal?.(args.id) ? coordinator.snapshot(args.id) : engine.snapshot(args.id)[0];
        case 'submit': return engine.submit(args.project, args.goal, args.requestId);
        case 'plan-submit': if (!coordinator) throw new Error('Run harness init, then restart the idle Bridge'); return coordinator.submit(args);
        case 'plan-status': if (!coordinator) throw new Error('Multi-harness registry is not configured'); return args.id ? coordinator.snapshot(args.id) : coordinator.status();
        case 'plan-review': if (!coordinator) throw new Error('Multi-harness registry is not configured'); return coordinator.review(args);
        case 'plan-resume': if (!coordinator) throw new Error('Multi-harness registry is not configured'); return coordinator.resumePlan(args);
        case 'plan-accept-failure': if (!coordinator) throw new Error('Multi-harness registry is not configured'); return coordinator.acceptKnownFailure(args);
        case 'plan-cancel': if (!coordinator) throw new Error('Multi-harness registry is not configured'); return coordinator.stop(args.id, 'Cancelled by user', 'cancelled');
        case 'deploy': if (!coordinator) throw new Error('Multi-harness registry is not configured'); return coordinator.deploy(args);
        case 'deploy-status': if (!coordinator) throw new Error('Multi-harness registry is not configured'); return coordinator.deployStatus(args.id);
        case 'deploy-acknowledge': if (!coordinator) throw new Error('Multi-harness registry is not configured'); return coordinator.acknowledgeDeploy(args);
        case 'archive': {
          const olderThanMs = parseAge(args.olderThan, config.maintenance.archiveAfterDays * DAY_MS);
          return coordinator ? coordinator.archivePlans({ dryRun: Boolean(args.dryRun), olderThanMs }) : archivePlansFile({ file: path.join(home, '.bridge', 'plans.json'), dryRun: Boolean(args.dryRun), olderThanMs });
        }
        case 'usage': return new UsageLog(path.join(home, '.bridge', 'usage.jsonl'), { maxBytes: config.maintenance.logMaxBytes, keep: config.maintenance.logKeep }).report(args);
        case 'notify-test': return createNotifier(config).test();
        case 'review':
          if (typeof args.expectedTurnId !== 'string' || !args.expectedTurnId) {
            throw new Error('review requires expectedTurnId from the latest status JOB_ID result');
          }
          return engine.review(args.id, args.decision, args.message, args.expectedTurnId);
        case 'cancel': return coordinator?.hasActiveGoal?.(args.id) ? coordinator.stop(args.id, 'Cancelled by user', 'cancelled') : engine.cancel(args.id);
        case 'stop':
          setTimeout(() => { void stopAndExit(); }, 50);
          return { stopping: true };
        default: throw new Error('Unknown operation');
      }
    };
    server = net.createServer(socket => {
      sockets.add(socket); socket.once('close', () => sockets.delete(socket));
      bindControlSocket(socket, { token, dispatch });
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint(home), resolve); });
    if (process.platform !== 'win32') fs.chmodSync(endpoint(home), 0o600);
    fs.writeFileSync(controlFile(home), JSON.stringify({ token, pid: process.pid }), { mode: 0o600 });
    process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
    process.once('exit', cleanup);
    void engine.pump();
    void coordinator?.pump();
    archiveTimer = setInterval(() => { try { coordinator?.archivePlans(); } catch (error) { console.error(redact(error.message)); } }, DAY_MS);
    archiveTimer.unref?.();
    try { createNotifier(config).emit(notifyBody({ event: 'daemon_restarted', status: 'running' })); } catch { /* notify must not stop startup */ }
    console.log(JSON.stringify({ running: true, pid: process.pid }));
    return { engine, coordinator, server, stop };
  } catch (error) {
    await Promise.all([engine?.shutdown(), coordinator?.shutdown()]); cleanup(); throw error;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  serve(process.argv[2] ? path.resolve(process.argv[2]) : HOME).catch(error => {
    console.error(redact(error.message)); process.exitCode = 1;
  });
}
