// Read-only smoke check: print counts, never historical message bodies or tool arguments.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOME, redact } from '../src/config.mjs';
import { writeJson } from '../src/output.mjs';

function cli(...args) {
  const result = spawnSync(process.execPath, [path.join(HOME, 'bin/bridge.mjs'), ...args], {
    cwd: HOME, encoding: 'utf8', windowsHide: true, timeout: 45000, maxBuffer: 4 * 1024 * 1024
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    let detail;
    try { detail = JSON.parse(result.stderr).error; } catch { detail = 'CLI failed'; }
    throw new Error(redact(detail));
  }
  return JSON.parse(result.stdout);
}
try {
  const project = process.argv[2] ?? 'demo';
  const page = cli('history', 'list', project, '--limit', '5');
  const threadId = process.argv[3] ?? page.threads[0]?.id;
  if (!threadId) throw new Error('No stored threads found for this project in the current Windows profile');
  const history = cli('history', 'read', project, threadId, '--limit', '1');
  writeJson({ ok: true, project, readOnly: history.readOnly, listed: page.threads.length,
    threadId: history.thread.id, turns: history.turns.length, hasOlderTurns: Boolean(history.nextCursor),
    messageCount: history.turns.reduce((sum, turn) => sum + turn.userMessages.length + turn.assistantMessages.length, 0),
    fileChangeCount: history.turns.reduce((sum, turn) => sum + turn.fileChanges.length, 0) });
} catch (error) {
  writeJson({ ok: false, error: redact(error.message) }, process.stderr); process.exitCode = 1;
}
