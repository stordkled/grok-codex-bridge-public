#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { HOME, initialize, loadConfig, redact } from '../src/config.mjs';
import { send } from '../src/control.mjs';
import { writeJson } from '../src/output.mjs';
import { parseJsonText } from '../src/json-file.mjs';

const args = process.argv.slice(2);
const ascii = args.includes('--ascii') ? true : args.includes('--utf8') ? false : !process.stdout.isTTY;
for (let i = args.length - 1; i >= 0; i--) {
  if (args[i] === '--ascii' || args[i] === '--utf8') args.splice(i, 1);
}
let home = HOME;
let homeError = null;
const h = args.indexOf('--home');
if (h >= 0) {
  if (!args[h + 1]) homeError = new Error('--home requires a path');
  else { home = path.resolve(args[h + 1]); args.splice(h, 2); }
}
const [command = 'help', ...rest] = args;
function input() {
  const pos = rest.indexOf('--input');
  if (pos < 0 || !rest[pos + 1]) throw new Error('Use --input FILE.json (or --input - for stdin JSON)');
  const value = rest[pos + 1];
  return parseJsonText(fs.readFileSync(value === '-' ? 0 : path.resolve(value), 'utf8'));
}
function print(value) { writeJson(value, process.stdout, ascii); }
function flagValue(list, name) {
  const index = list.indexOf(name);
  if (index < 0) return undefined;
  if (!list[index + 1] || list[index + 1].startsWith('--')) throw new Error(name + ' requires a value');
  return list[index + 1];
}
function deployArgs(list) {
  let dryRun = false, wait = false, project, ref, id;
  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--wait') wait = true;
    else if (arg === '--project' || arg === '--ref') {
      const value = list[++i];
      if (!value || value.startsWith('--')) throw new Error(arg + ' requires a value');
      if (arg === '--project') project = value; else ref = value;
    } else if (!arg.startsWith('--') && id === undefined) id = arg;
  }
  if (!id && !(project && ref)) throw new Error('Use deploy PLAN_ID [--dry-run] [--wait] or deploy --project ID --ref SHA [--dry-run] [--wait]');
  return { id, project, ref, dryRun, wait };
}
function usageArgs(list) {
  const since = flagValue(list, '--since');
  const project = flagValue(list, '--project');
  if (list.some(arg => arg.startsWith('--') && arg !== '--since' && arg !== '--project' && arg !== since && arg !== project)) {
    throw new Error('Use usage [--since YYYY-MM-DD] [--project ID]');
  }
  return { since, project };
}
async function history() {
  const [action, project, threadId] = rest;
  const flags = rest.slice(action === 'read' ? 3 : 2);
  const options = {};
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--archived' && action === 'list') options.archived = true;
    else if (flag === '--limit' || flag === '--cursor') {
      if (!flags[i + 1]) throw new Error(flag + ' requires a value');
      const value = flags[++i];
      options[flag.slice(2)] = flag === '--limit' ? Number(value) : value;
    } else throw new Error('Unknown history option: ' + flag);
  }
  const { HistoryReader } = await import('../src/history.mjs');
  const reader = new HistoryReader(loadConfig(home));
  if (action === 'list') return reader.list(project, options);
  if (action === 'read') return reader.read(project, threadId, options);
  throw new Error('Use history list PROJECT or history read PROJECT THREAD_ID');
}
async function daemonReport(config) {
  const { inspectDaemon, DEFAULT_STALE_MS } = await import('../src/daemon-liveness.mjs');
  const report = inspectDaemon(home, { staleMs: config?.daemon?.staleMs ?? DEFAULT_STALE_MS });
  const daemon = { pid: report.pid, heartbeatAt: report.heartbeatAt, ageMs: report.ageMs, running: report.running,
    stale: report.stale, heartbeat: report.heartbeat };
  if (report.heartbeat === 'stale' || (report.lockPid && !report.running)) {
    daemon.action = 'Run bridge.cmd start to clear the stale lock and start one daemon.';
  } else if (report.running && report.heartbeat === 'absent') {
    daemon.action = 'Daemon is running without a heartbeat. Run bridge.cmd stop, then start, to enable liveness.';
  }
  return daemon;
}
async function doctor() {
  const config = loadConfig(home);
  const { CodexRpc, findCodex } = await import('../src/protocol.mjs');
  const executable = findCodex(config.codex.executable);
  const version = spawnSync(executable, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const report = { node: process.version, daemon: await daemonReport(config), codex: executable, codexVersion: version.stdout?.trim(), protocol: false,
    subscriptionLogin: false, inferenceTested: false,
    policy: { maxConcurrent: config.maxConcurrent, maxMinutes: config.limits.maxMinutes, maxAutoRetries: config.limits.maxAutoRetries,
      maxFollowupExtensions: config.limits.maxFollowupExtensions, followupExtension: config.limits.followupExtension,
      maxRateLimitResumes: config.limits.maxRateLimitResumes, maxCheckAutoContinues: config.limits.maxCheckAutoContinues,
      billingMode: config.billing.mode, fourHourJobs: config.limits.maxMinutes >= 240 } };
  if (!report.policy.fourHourJobs) report.policyNote = 'Raise limits.maxMinutes to 240 in bridge.config.json and restart the idle Bridge.';
  const rpc = new CodexRpc({ executable, cwd: home, timeoutMs: 15000 });
  rpc.on('fault', () => {});
  rpc.on('request', message => rpc.write({ id: message.id, error: { code: -32601, message: 'Doctor is read-only' } }));
  try {
    await rpc.initialize(); report.protocol = true;
    const result = await rpc.request('account/read', { refreshToken: false });
    report.subscriptionLogin = result.account?.type === 'chatgpt';
    report.authType = result.account?.type ?? 'none';
    report.plan = result.account?.planType ?? null;
    if (!report.subscriptionLogin) report.action = 'Sign in to Codex CLI with your ChatGPT account on this Windows user. Do not copy authentication files.';
  } catch (error) { report.error = redact(error.message); }
  finally { await rpc.close(); }
  return report;
}
async function start() {
  initialize(home);
  const config = loadConfig(home);
  try {
    const pong = await send(home, 'ping', {}, 1000);
    if (pong.heartbeatAt == null) pong.note = 'Daemon has no heartbeat. Run stop, then start, to load a daemon that reports liveness.';
    return pong;
  } catch { /* not reachable yet */ }
  const { inspectDaemon, reclaimStaleDaemon } = await import('../src/daemon-liveness.mjs');
  const info = inspectDaemon(home, { staleMs: config.daemon.staleMs });
  if (info.lockPid || info.heartbeatAt) {
    let answered = null;
    for (let i = 0; answered == null && i < 4; i++) {
      try { answered = await send(home, 'ping', {}, 750); } catch { /* still unreachable */ }
    }
    if (answered) return answered;
    if (config.daemon.autoRestart === false) throw new Error('Bridge daemon is not responding and autoRestart is disabled');
    await reclaimStaleDaemon(home, { staleMs: config.daemon.staleMs });
  }
  const log = fs.openSync(path.join(home, '.bridge', 'service.log'), 'a', 0o600);
  const child = spawn(process.execPath, [path.join(HOME, 'src', 'service.mjs'), home], {
    detached: true, windowsHide: true, stdio: ['ignore', log, log]
  });
  fs.closeSync(log);
  child.unref();
  let spawnError;
  child.once('error', error => { spawnError = error; });
  for (let i = 0; i < 60; i++) {
    if (spawnError) throw spawnError;
    try { return await send(home, 'ping', {}, 250); } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Daemon did not start. Inspect .bridge/service.log');
}
async function main() {
  if (homeError) throw homeError;
  switch (command) {
    case 'init': return { config: initialize(home), next: 'doctor' };
    case 'doctor': initialize(home); return doctor();
    case 'history': return history();
    case 'harness': {
      if (rest[0] === 'init') return (await import('../src/harness/setup.mjs')).initializeRegistry(home, HOME);
      const { loadRegistry } = await import('../src/harness/registry.mjs');
      const registry = loadRegistry(home);
      if (!registry) throw new Error('Run harness init first');
      if (rest[0] === 'doctor') {
        const { credentialStatus } = await import('../src/core/credentials.mjs');
        return { workers: await registry.doctor(), credentials: credentialStatus(home) };
      }
      if (rest[0] === 'list') return { workers: registry.config.workers, roles: registry.config.roles };
      throw new Error('Use harness init | doctor | list');
    }
    case 'credentials':
      if (rest[0] === 'dsh') return (await import('../adapters/dsh/account.mjs')).checkAccountConnection(home);
      return (await import('../src/core/credentials.mjs')).credentialStatus(home);
    case 'plan':
      if (rest[0] === 'quick') {
        const { mergePlanInput, parsePlanQuick } = await import('../src/core/plan-template.mjs');
        const parsed = parsePlanQuick(rest.slice(1));
        const requestId = crypto.randomUUID();
        const raw = { project: parsed.project, goal: parsed.goal, requestId, tasks: parsed.tasks, knownFailures: parsed.knownFailures };
        if (parsed.dryRun) return mergePlanInput(loadConfig(home), raw);
        return send(home, 'plan-submit', raw);
      }
      if (rest[0] === 'submit') return send(home, 'plan-submit', input());
      if (rest[0] === 'status') return send(home, 'plan-status', rest[1] ? { id: rest[1] } : {});
      if (rest[0] === 'review') return send(home, 'plan-review', input());
      if (rest[0] === 'cancel' && rest[1]) return send(home, 'plan-cancel', { id: rest[1] }, 40000);
      if (rest[0] === 'resume') return send(home, 'plan-resume', (await import('../src/core/plan-resume.mjs')).parsePlanResume(rest.slice(1)), 40000);
      if (rest[0] === 'accept-failure') return send(home, 'plan-accept-failure', (await import('../src/core/plan-resume.mjs')).parseAcceptFailure(rest.slice(1)), 40000);
      throw new Error('Use plan submit | quick | status | review | resume | accept-failure | cancel');
    case 'deploy': {
      if (rest[0] === 'status') return send(home, 'deploy-status', { id: rest[1] && !rest[1].startsWith('--') ? rest[1] : undefined });
      if (rest[0] === 'acknowledge') {
        const { parseDeployAcknowledge } = await import('../src/deploy-log.mjs');
        return send(home, 'deploy-acknowledge', parseDeployAcknowledge(rest.slice(1)));
      }
      const args = deployArgs(rest);
      const started = await send(home, 'deploy', args, 30000);
      if (!args.wait) return started;
      const { waitForDeploy } = await import('../src/deploy-log.mjs');
      return waitForDeploy(() => send(home, 'deploy-status', { id: started.deployId }), { timeoutMs: 30 * 60 * 1000 });
    }
    case 'usage': {
      const { UsageLog } = await import('../src/usage.mjs');
      let limits = {};
      try { const maintenance = loadConfig(home).maintenance; limits = { maxBytes: maintenance.logMaxBytes, keep: maintenance.logKeep }; }
      catch { /* a missing config still reads the default rotation window */ }
      return new UsageLog(path.join(home, '.bridge', 'usage.jsonl'), limits).report(usageArgs(rest));
    }
    case 'notify':
      if (rest[0] !== 'test') throw new Error('Use notify test');
      return (await import('../src/notify.mjs')).createNotifier(loadConfig(home)).test();
    case 'archive': {
      const dryRun = rest.includes('--dry-run');
      const olderThan = flagValue(rest, '--older-than');
      const args = { dryRun, olderThan };
      try { return await send(home, 'archive', args, 60000); }
      catch (error) {
        if (!/not running|connection failed|closed before|timed out/.test(error.message)) throw error;
        const { archivePlansFile, parseAge, DAY_MS } = await import('../src/maintenance.mjs');
        const config = loadConfig(home);
        return archivePlansFile({ file: path.join(home, '.bridge', 'plans.json'), dryRun, olderThanMs: parseAge(olderThan, config.maintenance.archiveAfterDays * DAY_MS) });
      }
    }
    case 'start': return start();
    case 'serve': return (await import('../src/service.mjs')).serve(home).then(() => ({ running: true }));
    case 'stop': return send(home, 'stop');
    case 'status':
      try { return await send(home, rest[0] ? 'inspect' : 'status', rest[0] ? { id: rest[0] } : {}); }
      catch (error) {
        let hint = '';
        try {
          const daemon = await daemonReport(loadConfig(home));
          if (!daemon.running || daemon.heartbeat === 'stale') hint = ' Daemon ' + (daemon.running ? 'heartbeat is stale' : 'is not running') + '.';
        } catch { /* keep the connection error if config cannot be read */ }
        throw new Error(error.message + hint);
      }
    case 'submit': return send(home, 'submit', input());
    case 'review': return send(home, 'review', input(), 40000);
    case 'cancel':
      if (!rest[0]) throw new Error('cancel requires a job ID');
      return send(home, 'cancel', { id: rest[0] }, 40000);
    case 'help': return {
      commands: [
        'init', 'doctor', 'start', 'status', 'status JOB_ID',
        'history list PROJECT [--limit 20] [--cursor CURSOR] [--archived]',
        'history read PROJECT THREAD_ID [--limit 3] [--cursor CURSOR]',
        'harness init', 'harness doctor', 'harness list', 'credentials', 'credentials dsh',
        'plan submit --input FILE.json', 'plan quick --project ID --goal TEXT [--task id: goal ...] [--depends task:dependency] [--known-failure ID] [--dry-run]',
        'plan status [PLAN_ID]', 'plan review --input FILE.json', 'plan resume PLAN_ID --reason TEXT [--message TEXT] [--extend-minutes N]',
        'plan accept-failure PLAN_ID --failure TEST_ID --reason TEXT', 'plan cancel PLAN_ID',
        'deploy PLAN_ID [--dry-run] [--wait]', 'deploy --project ID --ref SHA [--dry-run] [--wait]', 'deploy status [DEPLOY_ID]', 'deploy acknowledge DEPLOY_ID --reason TEXT',
        'usage [--since YYYY-MM-DD] [--project ID]', 'notify test', 'archive [--dry-run] [--older-than 7d]',
        'submit --input FILE.json', 'review --input FILE.json', 'cancel JOB_ID', 'stop'
      ],
      submit: { requestId: 'unique-user-request', project: 'demo', goal: 'Fix sum.mjs so all tests pass. Stay within this goal.' },
      review: { id: 'JOB_ID', expectedTurnId: 'LATEST_TURN_ID', decision: 'continue | complete | blocked', message: 'Next instruction or completion evidence' },
      planReview: { id: 'PLAN_ID', taskId: 'TASK_ID', decision: 'continue | complete | blocked', expectedRevision: 'task.attemptId or plan.reviewToken', message: 'Next instruction or completion evidence',
        extendMinutes: 'Optional whole minutes, 1 to limits.maxMinutes. Required only when continue restarts a stopped plan whose deadline has passed.' },
      docs: path.join(HOME, 'GROK_SETUP.md'),
      output: 'Captured output uses ASCII JSON escapes; JSON parsing restores Japanese. --utf8 forces UTF-8, --ascii forces ASCII JSON.'
    };
    default: throw new Error('Unknown command. Run help.');
  }
}
main().then(print).catch(error => {
  writeJson({ ok: false, error: redact(error.message) }, process.stderr, ascii);
  process.exitCode = 1;
});
