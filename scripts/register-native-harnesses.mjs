import fs from 'node:fs';
import path from 'node:path';
import { HOME } from '../src/config.mjs';
import { Registry } from '../src/harness/registry.mjs';
import { writeJson } from '../src/output.mjs';

async function main() {
  const file = path.join(HOME, 'harnesses.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const store = path.join(HOME, '.bridge', 'tools', 'node_modules', '.pnpm');
  const dsh = fs.readdirSync(store).find(name => name.startsWith('@deepseek-ai+dsh@0.2.1-rc.2_'));
  if (!dsh) throw new Error('Pinned DSH runtime is unavailable');
  const previousEnabled = Object.fromEntries(Object.entries(config.harnesses).map(([id, harness]) => [id, harness.enabled]));
  Object.assign(config.harnesses['opencode-v2'], { versionPin: 'opencode v2.0.32', runtime: { kind: 'windows-native',
    executable: path.join(HOME, '.bridge', 'native', 'opencode-2.0.32', 'bin', 'opencode.exe') } });
  Object.assign(config.harnesses.dsh, { versionPin: '0.2.1-rc.2', runtime: { kind: 'windows-native', executable: process.execPath,
    prefixArgs: [path.join(store, dsh, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')] },
    options: { privateRuntimePerJob: true, profileRef: 'sdk-minimal', policyVerified: true } });
  // Pins and readiness registration never silently enable a paid worker.
  const diagnostic = structuredClone(config); diagnostic.harnesses['opencode-v2'].enabled = true; diagnostic.harnesses.dsh.enabled = true;
  const results = await new Registry(HOME, diagnostic).doctor();
  if (results.some(item => !item.ok)) throw new Error('Native version probe failed: ' + JSON.stringify(results));
  if (Object.entries(config.harnesses).some(([id, harness]) => harness.enabled !== previousEnabled[id])) throw new Error('Paid harness enablement changed unexpectedly');
  const backup = path.join(HOME, '.bridge', 'backups', 'native-registry-' + new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(backup, { recursive: true }); fs.copyFileSync(file, path.join(backup, 'harnesses.json'));
  fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  writeJson({ ok: true, versions: results.map(({ id, version }) => ({ id, version })), enabled: previousEnabled,
    next: 'Owner configures DeepSeek credential, then validate paid demo against the shared budget before enabling production routing' });
}
main().catch(error => { writeJson({ ok: false, error: error.message }, process.stderr); process.exitCode = 1; });
