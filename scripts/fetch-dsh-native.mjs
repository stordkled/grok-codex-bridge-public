import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { HOME } from '../src/config.mjs';
import { writeJson } from '../src/output.mjs';

// The SDK profile needs these optional Windows packages even when office/UI
// dependencies are omitted. No package lifecycle scripts are executed.
const packages = { 'node-addon-require-builtin-win32-x64-msvc': '0.1.9' };
async function main() {
  for (const [name, version] of Object.entries(packages)) {
    const destination = path.join(HOME, '.bridge', 'native', name + '-' + version);
    fs.mkdirSync(destination, { recursive: true });
    const metadataResponse = await fetch('https://registry.npmjs.org/' + encodeURIComponent(name) + '/' + version,
      { signal: AbortSignal.timeout(30000) });
    if (!metadataResponse.ok) throw new Error('Distribution metadata HTTP ' + metadataResponse.status);
    const metadata = await metadataResponse.json(), url = new URL(metadata.dist.tarball);
    if (url.protocol !== 'https:' || url.hostname !== 'registry.npmjs.org') throw new Error('Unexpected package origin');
    const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error('Distribution HTTP ' + response.status);
    const buffer = Buffer.from(await response.arrayBuffer());
    if ('sha512-' + crypto.createHash('sha512').update(buffer).digest('base64') !== metadata.dist.integrity) throw new Error('Package integrity mismatch');
    const archive = path.join(destination, 'distribution.tgz'); fs.writeFileSync(archive, buffer);
    const tar = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'tar.exe');
    const entries = execFileSync(tar, ['-tzf', archive], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).filter(Boolean);
    if (entries.some(entry => !entry.startsWith('package/') || entry.split(/[\\/]/).includes('..'))) throw new Error('Invalid package paths');
    execFileSync(tar, ['-xzf', archive, '-C', destination, '--strip-components', '1'], { windowsHide: true });
    fs.writeFileSync(path.join(destination, 'verified-distribution.json'), JSON.stringify({ name, version, integrity: metadata.dist.integrity }, null, 2));
    const link = path.join(HOME, '.bridge', 'tools', 'node_modules', name);
    if (!fs.existsSync(link)) fs.symlinkSync(destination, link, process.platform === 'win32' ? 'junction' : 'dir');
    if (fs.realpathSync(link) !== fs.realpathSync(destination)) throw new Error('Existing native package link targets a different installation');
    const dependency = path.join(destination, 'node_modules', 'node-addon-native-custom-loader');
    fs.mkdirSync(path.dirname(dependency), { recursive: true });
    const loader = path.join(HOME, '.bridge', 'tools', 'node_modules', '.pnpm',
      'node-addon-native-custom-loader@0.1.9', 'node_modules', 'node-addon-native-custom-loader');
    if (!fs.existsSync(dependency)) fs.symlinkSync(loader, dependency, process.platform === 'win32' ? 'junction' : 'dir');
    writeJson({ installed: name, version, integrityVerified: true, bytes: buffer.length });
  }
}
main().catch(error => { writeJson({ ok: false, error: error.message }, process.stderr); process.exitCode = 1; });
