import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { createAdapter as openCode } from '../adapters/opencode-v2/index.mjs';
import { createAdapter as dsh } from '../adapters/dsh/index.mjs';
import { createAdapter as codex } from '../adapters/codex-app-server/index.mjs';
import { HOME, redact } from '../src/config.mjs';
import { writeJson } from '../src/output.mjs';

const selected = process.argv[2] ?? 'both';
const validation = path.join(HOME, '.bridge', 'validation', 'native-handshakes');
fs.mkdirSync(validation, { recursive: true });
let modelCalls = 0;
const server = http.createServer((req, res) => {
  if (req.method === 'POST') modelCalls++;
  res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":{"message":"No inference in handshake validation"}}');
});
async function main() {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const store = path.join(HOME, '.bridge', 'tools', 'node_modules', '.pnpm');
  const dshDir = fs.readdirSync(store).find(name => name.startsWith('@deepseek-ai+dsh@0.2.1-rc.2_'));
  const targets = {
    codex: { factory: codex, config: JSON.parse(fs.readFileSync(path.join(HOME, 'harnesses.json'), 'utf8')).harnesses.codex },
    opencode: { factory: openCode, config: { versionPin: 'opencode v2.0.32', runtime: {
      executable: path.join(HOME, '.bridge', 'native', 'opencode-2.0.32', 'bin', 'opencode.exe') } } },
    dsh: { factory: dsh, config: { versionPin: '0.2.1-rc.2', runtime: { executable: process.execPath,
      prefixArgs: [path.join(store, dshDir ?? 'missing', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')] },
      options: { policyVerified: true, profileRef: 'sdk-minimal' } } }
  };
  const results = [];
  for (const [kind, target] of Object.entries(targets)) {
    if (selected !== 'both' && selected !== kind) continue;
    let session;
    try {
      const adapter = target.factory(target.config);
      const probe = await adapter.probe(); if (!probe.ok) throw new Error(probe.reason);
      session = await adapter.open({ home: HOME, cwd: validation, attemptId: 'native-handshake-' + kind, jobId: 'handshake',
        instructions: 'Do not run any task.', model: { billing: kind === 'codex' ? 'subscription' : 'api', model: kind === 'codex' ? null : 'deepseek-flash' },
        readOnly: true,
        gateway: { url: 'http://127.0.0.1:' + server.address().port + '/v1', token: 'sk-bridge-local-handshake-fixture' },
        deadline: Date.now() + 120000 });
      results.push({ kind, ok: true, handle: session.handle, version: probe.version });
    } catch (error) { results.push({ kind, ok: false, reason: redact(error.message) }); }
    finally { await session?.close(); }
  }
  const report = { ok: results.every(item => item.ok) && modelCalls === 0, results, modelCalls, paidInferenceTested: false };
  fs.writeFileSync(path.join(validation, 'report.json'), JSON.stringify(report, null, 2)); writeJson(report);
  if (!report.ok) process.exitCode = 1;
}
main().catch(error => { writeJson({ ok: false, error: redact(error.message) }, process.stderr); process.exitCode = 1; })
  .finally(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
