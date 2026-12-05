import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findCodex } from '../protocol.mjs';
export function initializeRegistry(home, sourceRoot) {
  const target = path.join(home, 'harnesses.json');
  if (fs.existsSync(target)) return { created: false, file: target };
  const config = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'examples', 'harness-registry.design.json'), 'utf8'));
  delete config.designOnly; delete config.notes;
  const executable = findCodex();
  const version = spawnSync(executable, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (version.status !== 0) throw new Error('Install or locate Codex before initializing the registry');
  config.harnesses.codex.enabled = true; config.harnesses.codex.runtime.executable = executable;
  config.harnesses.codex.versionPin = version.stdout.trim();
  config.harnesses.dsh.options = { privateRuntimePerJob: true, profileRef: 'sdk-minimal', policyVerified: false };
  fs.writeFileSync(target, JSON.stringify(config, null, 2), { mode: 0o600 });
  return { created: true, file: target, enabledWorkers: ['codex-main'], requiresIdleRestart: true };
}
