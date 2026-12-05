import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Workspaces, git, gitText } from '../src/core/workspaces.mjs';
import { removeTempDir } from './tmp.mjs';

// The apply preflight must tell the owner which local files block it. These
// tests only exercise the messages and the retained state; nothing is stashed,
// deleted or re-applied automatically.
async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-apply-'));
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  t.after(() => {
    assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('bridge-apply-'));
    removeTempDir(home);
  });
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'baseline']);
  const workspaces = new Workspaces(home);
  const project = { root, publish: { enabled: false }, checks: [] };
  return { home, root, workspaces, project };
}

test('apply names the untracked files that block it and keeps them', async t => {
  const { root, workspaces, project } = await fixture(t);
  const head = await gitText(root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'server.mjs.bak'), 'old copy\n');
  fs.writeFileSync(path.join(root, 'notes.bak'), 'scratch\n');
  await assert.rejects(workspaces.apply(project, { id: 'goal', baseHead: head, branch: 'main' }, head), error => {
    assert.match(error.message, /uncommitted changes/);
    assert.match(error.message, /Blocking files \(2\)/);
    assert.match(error.message, /server\.mjs\.bak/);
    assert.match(error.message, /notes\.bak/);
    return true;
  });
  // Nothing was stashed, committed or deleted by the refused apply.
  assert.equal(await gitText(root, ['rev-parse', 'HEAD']), head);
  assert.equal(fs.readFileSync(path.join(root, 'server.mjs.bak'), 'utf8'), 'old copy\n');
  assert.equal(fs.readFileSync(path.join(root, 'notes.bak'), 'utf8'), 'scratch\n');
});

test('apply reports both short SHAs when the original HEAD moved', async t => {
  const { root, workspaces, project } = await fixture(t);
  const baseHead = await gitText(root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'b.mjs'), 'export const b = 1;\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'later work']);
  const movedHead = await gitText(root, ['rev-parse', 'HEAD']);
  await assert.rejects(workspaces.apply(project, { id: 'goal', baseHead, branch: 'main' }, movedHead), error => {
    assert.match(error.message, /Original project HEAD changed/);
    assert.match(error.message, new RegExp('plan baseHead ' + baseHead.slice(0, 12)));
    assert.match(error.message, new RegExp('current HEAD ' + movedHead.slice(0, 12)));
    return true;
  });
  // The newer commit is untouched; apply never rolls the project back.
  assert.equal(await gitText(root, ['rev-parse', 'HEAD']), movedHead);
});
