import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { HOME, loadConfig, redact } from '../src/config.mjs';
import { send } from '../src/control.mjs';
import { writeJson } from '../src/output.mjs';

const activeStates = new Set(['queued', 'starting', 'running', 'awaiting_review', 'checking', 'publishing']);
const normalize = root => process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
const terminal = new Set(['completed', 'cancelled', 'needs_attention']);
const active = status => [...status.jobs.filter(job => activeStates.has(job.status)),
  ...(status.plans ?? []).filter(plan => !terminal.has(plan.status)), ...(status.unconfirmedProcesses ?? []), ...(status.legacyUnconfirmedProcesses ?? [])];
function matches(status, config, ping) {
  const registry = path.join(HOME, 'harnesses.json');
  const registryFingerprint = fs.existsSync(registry) ? crypto.createHash('sha256').update(fs.readFileSync(registry)).digest('hex') : null;
  return ping.version === '0.2.0' && ping.multiHarness === Boolean(registryFingerprint) && ping.registryFingerprint === registryFingerprint &&
    status.maxConcurrent === config.maxConcurrent &&
    JSON.stringify(status.limits) === JSON.stringify(config.limits) &&
    status.projects.length === Object.keys(config.projects).length &&
    status.projects.every(project => config.projects[project.id] &&
      normalize(project.root) === normalize(config.projects[project.id].root) &&
      project.publishEnabled === Boolean(config.projects[project.id].publish.enabled));
}
async function main() {
  const config = loadConfig(HOME);
  let status = await send(HOME, 'status');
  if (!process.argv.includes('--force') && matches(status, config, await send(HOME, 'ping'))) {
    return { ok: true, reloaded: false, alreadyRegistered: true, projects: status.projects.map(p => p.id) };
  }
  if (active(status).length) {
    return { ok: false, reloaded: false, reason: 'Active jobs must finish first',
      active: active(status).map(({ id, project, status }) => ({ id, project, status })) };
  }
  // Recheck immediately before requesting the administrative restart.
  status = await send(HOME, 'status');
  if (active(status).length) throw new Error('A new job started; retry after it finishes');
  const backup = path.join(HOME, '.bridge', 'backups', 'service-' + new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(backup, { recursive: true });
  const manifest = [];
  for (const name of ['bridge.config.json', 'harnesses.json', '.bridge/state.json', '.bridge/plans.json', '.bridge/budget.json']) {
    const source = path.join(HOME, name); if (!fs.existsSync(source)) continue;
    const target = path.join(backup, name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(source, target);
    const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (digest(source) !== digest(target)) throw new Error('Backup verification failed: ' + name);
    manifest.push({ file: name, sha256: digest(target) });
  }
  fs.writeFileSync(path.join(backup, 'manifest.json'), JSON.stringify(manifest, null, 2));
  if (active(await send(HOME, 'status')).length) throw new Error('A new job started during backup; no restart was requested');
  await send(HOME, 'stop');
  let stopped = false;
  for (let i = 0; i < 100; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    try { await send(HOME, 'ping', {}, 500); } catch { stopped = true; break; }
  }
  if (!stopped) throw new Error('Old Bridge did not stop; no replacement was started');
  const started = spawnSync(process.execPath, [path.join(HOME, 'bin', 'bridge.mjs'), 'start'],
    { windowsHide: true, encoding: 'utf8', timeout: 15000 });
  if (started.error || started.status !== 0) {
    throw new Error('Bridge restart failed: ' + (started.error?.message ?? started.stderr));
  }
  status = await send(HOME, 'status');
  const ping = await send(HOME, 'ping');
  if (!matches(status, config, ping)) throw new Error('Bridge restarted but configuration or registry did not match');
  return { ok: true, reloaded: true, backup, manifest, projects: status.projects.map(p => p.id), maxConcurrent: status.maxConcurrent, ...ping };
}
main().then(value => { writeJson(value); if (!value.ok) process.exitCode = 2; }).catch(error => {
  writeJson({ ok: false, error: redact(error.message) }, process.stderr); process.exitCode = 1;
});
