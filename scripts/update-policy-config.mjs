#!/usr/bin/env node
// Owner-run migration for the 2026-10-22 policy: four-hour deadlines,
// wider concurrency and the relaxed billing mode. Only these keys are
// touched; project roots, checks and publication settings are preserved.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, loadConfig, MAX_CONCURRENT, MAX_MINUTES, DEFAULT_AUTO_RETRIES, DEFAULT_MAX_CONCURRENT, DEFAULT_MAX_MINUTES } from '../src/config.mjs';
import { send } from '../src/control.mjs';

const args = process.argv.slice(2);
const value = (name, fallback) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : fallback; };
const target = path.resolve(value('--config', path.join(HOME, 'bridge.config.json')));
const dryRun = args.includes('--dry-run');
const maxMinutes = Number(value('--max-minutes', DEFAULT_MAX_MINUTES));
const maxConcurrent = Number(value('--max-concurrent', DEFAULT_MAX_CONCURRENT));
const billingMode = value('--billing', 'observe');
if (!Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > MAX_MINUTES) throw new Error('--max-minutes must be 1..' + MAX_MINUTES);
if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > MAX_CONCURRENT) throw new Error('--max-concurrent must be 1..' + MAX_CONCURRENT);
if (!['observe', 'strict'].includes(billingMode)) throw new Error('--billing must be observe or strict');
if (!fs.existsSync(target)) throw new Error('bridge.config.json was not found: ' + target);

const original = fs.readFileSync(target, 'utf8');
const config = JSON.parse(original.replace(/^\uFEFF/, ''));
const before = { maxConcurrent: config.maxConcurrent, maxMinutes: config.limits?.maxMinutes,
  maxAutoRetries: config.limits?.maxAutoRetries, billingMode: config.billing?.mode };
config.maxConcurrent = maxConcurrent;
config.limits = { ...(config.limits ?? {}), maxMinutes, maxAutoRetries: config.limits?.maxAutoRetries ?? DEFAULT_AUTO_RETRIES };
config.billing = { ...(config.billing ?? {}), mode: billingMode };
const updated = JSON.stringify(config, null, 2) + '\n';
const after = { maxConcurrent: config.maxConcurrent, maxMinutes: config.limits.maxMinutes,
  maxAutoRetries: config.limits.maxAutoRetries, billingMode: config.billing.mode };

if (dryRun) {
  console.log(JSON.stringify({ ok: true, dryRun: true, target, before, after }, null, 2));
  process.exit(0);
}
let running = false;
try { running = Boolean((await send(path.dirname(target), 'ping', {}, 500)).running); } catch { /* Bridge is not running. */ }
if (running) throw new Error('The Bridge is running. Stop it (bridge.cmd stop) and confirm there are no active jobs before updating bridge.config.json.');
const backup = target + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
fs.copyFileSync(target, backup);
try {
  fs.writeFileSync(target, updated, { mode: 0o600 });
  const loaded = loadConfig(path.dirname(target));
  console.log(JSON.stringify({ ok: true, target, backup, before, after, projectCount: Object.keys(loaded.projects).length,
    note: 'Restart the idle Bridge (bridge.cmd stop, then start) to load the updated configuration.' }, null, 2));
} catch (error) {
  fs.writeFileSync(target, original);
  throw new Error('Validation failed; bridge.config.json was restored: ' + error.message);
}
