import http from 'node:http';
import { pathToFileURL } from 'node:url';

// A deliberately narrow alternative to DSH's public-only web_fetch provider.
// Only Bridge-generated, port-specific command lines may invoke this helper.
export function fetchLocalhost(port, { timeoutMs = 5000, maxBytes = 65536 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid localhost port');
  return new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: '/', agent: false,
      headers: { accept: 'text/*, application/json' } }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        reject(new Error('Localhost redirects are refused')); response.destroy(); request.destroy(); return;
      }
      const chunks = []; let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) { reject(new Error('Localhost response exceeds the byte limit')); response.destroy(); request.destroy(); }
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('Localhost response interrupted')));
      response.on('end', () => resolve({ url: 'http://127.0.0.1:' + port + '/', status: response.statusCode,
        contentType: response.headers['content-type'] ?? '', body: Buffer.concat(chunks).toString('utf8') }));
    });
    const timer = setTimeout(() => request.destroy(new Error('Localhost request timed out')), timeoutMs);
    request.on('error', reject);
    request.on('close', () => clearTimeout(timer));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3 || !/^[1-9]\d{0,4}$/.test(process.argv[2])) throw new Error('Expected one localhost port');
    console.log(JSON.stringify(await fetchLocalhost(Number(process.argv[2]))));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
