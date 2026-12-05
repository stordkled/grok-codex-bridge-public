import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME, redact } from '../src/config.mjs';
import { send } from '../src/control.mjs';
import { git } from '../src/core/workspaces.mjs';
import { writeJson } from '../src/output.mjs';

const projectId = 'bridge-parallel-demo';
const configFile = path.join(HOME, 'bridge.config.json');
const preparedFile = path.join(HOME, '.bridge', 'grok-plan-demo.json');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function idle(status) {
  const busy = new Set(['queued', 'starting', 'running', 'awaiting_review', 'checking', 'publishing']);
  return status.executionSlots === 0 && !status.unconfirmedProcesses?.length && !status.legacyUnconfirmedProcesses?.length &&
    !status.jobs.some(job => busy.has(job.status)) &&
    !status.plans.some(plan => !['completed', 'cancelled', 'needs_attention'].includes(plan.status));
}

async function main() {
  const before = fs.readFileSync(configFile), config = JSON.parse(before);
  if (config.projects[projectId] || fs.existsSync(preparedFile)) {
    if (!config.projects[projectId] || !fs.existsSync(preparedFile)) throw new Error('Inspect the existing demo registration before preparing another one');
    const existing = JSON.parse(fs.readFileSync(preparedFile, 'utf8'));
    if (config.projects[projectId].root !== existing.root || !fs.existsSync(existing.input)) throw new Error('Existing demo registration does not match its prepared input');
    return { ok: true, created: false, ...existing, note: 'Reuse this requestId; do not register a replacement for a stopped or completed goal.' };
  }
  if (!idle(await send(HOME, 'status'))) throw new Error('Finish or stop active Bridge jobs before registering the demo project');
  const home = path.join(HOME, '.bridge', 'validation', 'grok-plan-demo', crypto.randomUUID());
  const root = path.join(home, 'repository'), input = path.join(home, 'input.json');
  fs.mkdirSync(root, { recursive: true });
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Bridge Validation']);
  await git(root, ['config', 'user.email', 'bridge@example.invalid']);
  fs.writeFileSync(path.join(root, '.gitattributes'), '* text eol=lf\n');
  fs.writeFileSync(path.join(root, 'sum.mjs'), 'export const sum = (a, b) => a - b;\n');
  fs.writeFileSync(path.join(root, 'README.md'), 'Grok supervisor validation pending.\n');
  fs.writeFileSync(path.join(root, 'sum.test.mjs'), "import {test} from 'node:test';import assert from 'node:assert/strict';import {sum} from './sum.mjs';\ntest('sum adds values',()=>{assert.equal(sum(2,3),5);assert.equal(sum(-4,2),-2)});\n");
  fs.writeFileSync(path.join(root, 'docs.test.mjs'), "import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';\ntest('supervisor demo documentation',()=>assert.equal(fs.readFileSync(new URL('./README.md',import.meta.url),'utf8'),'Grok supervisor parallel demo completed.\\n'));\n");
  await git(root, ['add', '.']); await git(root, ['commit', '-m', 'Initial Grok supervision acceptance fixture']);
  const requestId = 'grok-plan-acceptance-' + crypto.randomUUID();
  fs.writeFileSync(input, JSON.stringify({ requestId, project: projectId,
    goal: 'sum.mjsのsum(a,b)を加算に直し、README.mdを「Grok supervisor parallel demo completed.」と末尾LF改行だけにする。テストと.gitattributesは変更しない。他の変更を追加しない。',
    tasks: [
      { id: 'logic', role: 'complex', worker: 'codex-main', checkProfile: 'logic', goal: 'sum.mjsだけを直し、sum(a,b)がa+bを返すようにする。READMEとテストは変更しない。' },
      { id: 'docs', role: 'light', worker: 'dsh-account-flash', checkProfile: 'docs', goal: 'README.mdだけを「Grok supervisor parallel demo completed.」と末尾LF改行だけの内容にする。コードとテストは変更しない。' }
    ] }, null, 2));
  config.projects[projectId] = { root,
    checks: [{ command: '$node', args: ['--test', 'sum.test.mjs', 'docs.test.mjs'] }],
    checkProfiles: { logic: [{ command: '$node', args: ['--test', 'sum.test.mjs'] }],
      docs: [{ command: '$node', args: ['--test', 'docs.test.mjs'] }] }, publish: { enabled: false } };
  if (!idle(await send(HOME, 'status')) || !before.equals(fs.readFileSync(configFile))) throw new Error('Bridge or configuration changed during preparation; no project configuration was written');
  const backup = path.join(home, 'bridge.config.before.json'); fs.writeFileSync(backup, before);
  if (!before.equals(fs.readFileSync(backup))) throw new Error('Demo registration backup verification failed');
  const prepared = { project: projectId, root, input, requestId, backup, backupSha256: digest(before),
    publicationEnabled: false, submitted: false, modelCalls: 0 };
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  fs.writeFileSync(preparedFile, JSON.stringify(prepared, null, 2));
  return { ok: true, created: true, ...prepared, requiresIdleReload: true };
}
main().then(writeJson).catch(error => { writeJson({ ok: false, error: redact(error.message) }, process.stderr); process.exitCode = 1; });
