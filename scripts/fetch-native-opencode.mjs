import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { HOME } from '../src/config.mjs';
import { writeJson } from '../src/output.mjs';

async function main() {
  const version = '2.0.32', name = '@opencode/cli-windows-x64';
  const destination = path.join(HOME, '.bridge', 'native', 'opencode-' + version);
  fs.mkdirSync(destination, { recursive: true });
  const metadataResponse = await fetch('https://registry.npmjs.org/' + encodeURIComponent(name) + '/' + version,
    { signal: AbortSignal.timeout(30000) });
  if (!metadataResponse.ok) throw new Error('Unable to read official distribution metadata');
  const metadata = await metadataResponse.json(), url = new URL(metadata.dist.tarball);
  if (url.protocol !== 'https:' || url.hostname !== 'registry.npmjs.org') throw new Error('Unexpected distribution origin');
  const archive = path.join(destination, 'distribution.tgz');
  const response = await fetch(url, { signal: AbortSignal.timeout(600000) });
  if (!response.ok) throw new Error('Distribution HTTP ' + response.status);
  writeJson({ downloading: name, version, bytesExpected: response.headers.get('content-length') });
  const handle = fs.openSync(archive, 'w'), hash = crypto.createHash('sha512'); let bytes = 0, reported = 0;
  try {
    for await (const chunk of response.body) {
      fs.writeSync(handle, chunk); hash.update(chunk); bytes += chunk.length;
      if (bytes - reported >= 8 * 1024 * 1024) { writeJson({ downloadedBytes: bytes }); reported = bytes; }
    }
  } finally { fs.closeSync(handle); }
  if ('sha512-' + hash.digest('base64') !== metadata.dist.integrity) throw new Error('Official package integrity mismatch; distribution was not executed');
  const tar = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'tar.exe');
  const entries = execFileSync(tar, ['-tzf', archive], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).filter(Boolean);
  if (entries.some(entry => !entry.startsWith('package/') || entry.split(/[\\/]/).includes('..'))) throw new Error('Invalid distribution paths');
  execFileSync(tar, ['-xzf', archive, '-C', destination, '--strip-components', '1'], { windowsHide: true });
  fs.writeFileSync(path.join(destination, 'verified-distribution.json'), JSON.stringify({ name, version, integrity: metadata.dist.integrity }, null, 2));
  writeJson({ ok: true, destination, bytes, integrityVerified: true, inferenceTested: false });
}
main().catch(error => { writeJson({ ok: false, error: error.message }, process.stderr); process.exitCode = 1; });
