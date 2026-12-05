import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HOME } from '../src/config.mjs';
import { workerEnvironment } from '../src/harness/contracts.mjs';
import { writeJson } from '../src/output.mjs';

// Local, exact-version installation. No global packages, credentials, model calls or updates.
const target = path.join(HOME, '.bridge', 'tools');
const expected = { '@opencode/cli': '2.0.32', '@deepseek-ai/dsh': '0.2.1-rc.2', '@opencode/cli-windows-x64': '2.0.32' };
async function main() {
  fs.mkdirSync(target, { recursive: true });
  const manifest = path.join(target, 'package.json');
  if (fs.existsSync(manifest)) {
    const current = JSON.parse(fs.readFileSync(manifest, 'utf8')).dependencies;
    if (Object.entries(current).some(([name, version]) => expected[name] !== version)) throw new Error('Existing tool versions differ; inspect before changing them');
  }
  fs.writeFileSync(manifest, JSON.stringify({ private: true, dependencies: expected }, null, 2));
  const pnpm = process.env.BRIDGE_PNPM_CLI ?? path.resolve(path.dirname(process.execPath), '..', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
  if (!fs.existsSync(pnpm)) throw new Error('Set BRIDGE_PNPM_CLI to a local pnpm.cjs');
  const env = workerEnvironment({ CI: 'true', PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
    PNPM_HOME: path.join(target, 'pnpm-home'), XDG_CACHE_HOME: path.join(target, 'cache'), XDG_STATE_HOME: path.join(target, 'state') });
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [pnpm, 'install', '--dir', target, '--store-dir', path.join(target, 'store'),
      '--ignore-scripts', '--no-optional', '--network-concurrency', '4', '--fetch-timeout', '120000', '--fetch-retries', '2',
      '--reporter', 'append-only'], { cwd: target, env, shell: false, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject); child.on('exit', code => code === 0 ? resolve() : reject(new Error('Pinned harness installation failed: ' + code)));
  });
  writeJson({ ok: true, versions: expected, directory: target, lifecycleScripts: 'not executed', inferenceTested: false });
}
main().catch(error => { writeJson({ ok: false, error: error.message }, process.stderr); process.exitCode = 1; });
