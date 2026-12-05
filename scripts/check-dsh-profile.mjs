import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOME } from '../src/config.mjs';
import { workerEnvironment } from '../src/harness/contracts.mjs';
import { writeJson } from '../src/output.mjs';
try {
  const store = path.join(HOME, '.bridge', 'tools', 'node_modules', '.pnpm');
  const pkg = fs.readdirSync(store).find(name => name.startsWith('@deepseek-ai+dsh@0.2.1-rc.2_'));
  if (!pkg) throw new Error('Pinned DSH carrier has not been downloaded');
  const entry = path.join(store, pkg, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  const validation = path.join(HOME, '.bridge', 'validation', 'dsh-profile'); fs.mkdirSync(validation, { recursive: true });
  const result = spawnSync(process.execPath, [entry, '--profile', 'sdk-minimal', '--dump-config'], {
    cwd: HOME, env: workerEnvironment({ DSH_HOME: validation }), encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 2 * 1024 * 1024
  });
  if (result.error || result.status !== 0) throw new Error('DSH profile inspection failed: ' + (result.error?.message ?? result.stderr).slice(0, 2000));
  fs.writeFileSync(path.join(validation, 'composed.txt'), result.stdout, { mode: 0o600 });
  writeJson({ ok: true, entry, lines: result.stdout.split('\n').length,
    components: result.stdout.split('\n').filter(line => /(?:^\s*-?\s*id:|^\s*name:)/.test(line)).slice(0, 100), inferenceTested: false });
} catch (error) { writeJson({ ok: false, error: error.message }, process.stderr); process.exitCode = 1; }
