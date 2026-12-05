import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME } from '../src/config.mjs';
import { send } from '../src/control.mjs';
import { writeJson } from '../src/output.mjs';

try {
  const backups = path.join(HOME, '.bridge', 'backups');
  const latest = fs.readdirSync(backups).filter(name => name.startsWith('service-')).sort().at(-1);
  if (!latest) throw new Error('Service migration backup not found');
  const backup = path.join(backups, latest), manifest = JSON.parse(fs.readFileSync(path.join(backup, 'manifest.json'), 'utf8'));
  const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  for (const item of manifest) if (digest(path.join(backup, item.file)) !== item.sha256) throw new Error('Backup hash changed');
  const projectConfig = manifest.find(item => item.file === 'bridge.config.json');
  if (digest(path.join(HOME, 'bridge.config.json')) !== projectConfig.sha256) throw new Error('Project settings changed during migration');
  const previous = JSON.parse(fs.readFileSync(path.join(backup, '.bridge', 'state.json'), 'utf8')).jobs;
  const ping = await send(HOME, 'ping'), status = await send(HOME, 'status');
  const oldJobsPreserved = previous.every(job => status.jobs.some(current => current.id === job.id && current.status === job.status));
  const ok = ping.version === '0.2.0' && ping.multiHarness && oldJobsPreserved && status.executionSlots === 0 && !status.unconfirmedProcesses.length;
  const result = { ok, version: ping.version, multiHarness: ping.multiHarness, oldJobsPreserved, oldJobCount: previous.length,
    projects: status.projects, executionSlots: status.executionSlots, budgets: status.budgets, backupVerified: true, backup };
  fs.writeFileSync(path.join(HOME, '.bridge', 'validation', 'service-upgrade.json'), JSON.stringify(result, null, 2)); writeJson(result);
  if (!ok) process.exitCode = 1;
} catch (error) { writeJson({ ok: false, error: error.message }, process.stderr); process.exitCode = 1; }
