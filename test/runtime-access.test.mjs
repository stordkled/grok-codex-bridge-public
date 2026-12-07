import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { normalizeRuntimeAccess, resolveRuntimeAccess, hostCommandLines, localhostCommandLines, localhostUrl,
  isPrivateHost, isProtectedRuntimePath, commandMentionsProtected, runtimeAccessInstructions } from '../src/core/runtime-access.mjs';
import { createPathGuard } from '../adapters/dsh/path-guard.mjs';
import { fetchLocalhost } from '../src/core/localhost-fetch.mjs';
import { workerEnvironment } from '../src/harness/contracts.mjs';
import { removeTempDir } from './tmp.mjs';

const hostShell = process.platform === 'win32' ? 'pwsh' : 'bash';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-runtime-'));
  const root = path.join(home, 'live');
  const work = path.join(home, 'work');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(root, '.bridge'));
  fs.mkdirSync(path.join(root, 'keys'));
  fs.writeFileSync(path.join(root, 'server.mjs'), 'export const ok = true;\n');
  fs.writeFileSync(path.join(root, 'data', 'store.json'), '{}\n');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(root, '.bridge', 'token'), 'x\n');
  fs.writeFileSync(path.join(root, 'credentials.json'), '{}\n');
  fs.writeFileSync(path.join(root, 'keys', 'server.pem'), 'x\n');
  fs.writeFileSync(path.join(root, 'data', '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(root, 'data', 'credentials.json'), '{}\n');
  fs.writeFileSync(path.join(root, 'data', 'bundle.pem'), 'x\n');
  for (const name of ['bundle.p12', 'bundle.pfx', '.npmrc', '.netrc']) {
    fs.writeFileSync(path.join(root, 'data', name), 'fixture only\n');
  }
  t.after(() => {
    assert.ok(path.basename(home).startsWith('bridge-runtime-'));
    removeTempDir(home);
  });
  return { home, root: fs.realpathSync(root), work: fs.realpathSync(work) };
}

test('default isolation: no shell, no localhost, no live reads', t => {
  const { root, work } = fixture(t);
  const guard = createPathGuard(work, false, true, null);
  assert.ok(guard({ name: 'bash', arguments: { command: 'npm start' } }));
  assert.ok(guard({ name: 'terminal', arguments: { command: 'npm start' } }));
  assert.ok(guard({ name: 'web_fetch', arguments: { url: 'http://127.0.0.1:3000/' } }));
  assert.ok(guard({ name: 'web_fetch', arguments: { url: 'http://localhost:3000/api' } }));
  assert.ok(guard({ name: 'web_fetch', arguments: { url: 'http://10.0.0.5:3000/' } }));
  assert.equal(guard({ name: 'web_fetch', arguments: { url: 'https://example.com/docs' } }), undefined);
  assert.equal(guard({ name: 'read', arguments: { file_path: 'server.mjs' } }), undefined);
  assert.ok(guard({ name: 'read', arguments: { file_path: path.join(root, 'server.mjs') } }));
  assert.ok(guard({ name: 'read', arguments: { file_path: path.join(root, 'data', 'store.json') } }));
  // No project opt-in means no grant, and a plan flag alone must not create one.
  assert.equal(resolveRuntimeAccess({ root }, { requested: false }), null);
  assert.throws(() => resolveRuntimeAccess({ root }, { requested: true }), /not enabled/);
  assert.equal(normalizeRuntimeAccess(undefined), undefined);
});

test('project opt-in allows only the registered command line in project.root', t => {
  const { root, work } = fixture(t);
  const policy = normalizeRuntimeAccess({ enabled: true, commands: ['npm run dev'], liveRead: ['data'] });
  const grant = resolveRuntimeAccess({ root, runtimeAccess: policy });
  assert.equal(grant.enabled, true);
  assert.deepEqual(grant.commandLines, hostCommandLines(root, ['npm run dev']));
  assert.ok(grant.commandLines[0].startsWith(process.platform === 'win32' ? 'Set-Location -LiteralPath "' : 'cd "'));
  assert.deepEqual(grant.liveRoots, [fs.realpathSync(path.join(root, 'data'))]);
  const guard = createPathGuard(work, false, true, grant);
  assert.equal(guard({ name: hostShell, arguments: { command: grant.commandLines[0] } }), undefined);
  assert.ok(guard({ name: hostShell, arguments: { command: grant.commandLines[0] + ' && rm -rf .' } }));
  assert.ok(guard({ name: hostShell, arguments: { command: 'npm run dev' } }));
  assert.ok(guard({ name: hostShell, arguments: { command: grant.commandLines[0], args: { nested: true } } }));
  assert.ok(guard({ name: hostShell, arguments: { command: grant.commandLines[0], extra: { nested: true } } }));
  // Live reads are limited to registered paths and stay read-only.
  assert.equal(guard({ name: 'read', arguments: { file_path: path.join(root, 'data', 'store.json') } }), undefined);
  assert.ok(guard({ name: 'read', arguments: { file_path: path.join(root, 'server.mjs') } }));
  assert.ok(guard({ name: 'write', arguments: { file_path: path.join(root, 'data', 'store.json') } }));
  // A read-only session never receives the grant, even if one is offered.
  const review = createPathGuard(work, true, true, grant);
  assert.ok(review({ name: hostShell, arguments: { command: grant.commandLines[0] } }));
  assert.ok(review({ name: 'read', arguments: { file_path: path.join(root, 'data', 'store.json') } }));
});

test('registered commands only run in the shell used to generate them', t => {
  const { root, work } = fixture(t);
  const grant = resolveRuntimeAccess({ root, runtimeAccess: normalizeRuntimeAccess({ enabled: true,
    commands: ['pwd', 'node server.mjs', 'npm run dev'] }) });
  const guard = createPathGuard(work, false, true, grant);
  for (const command of grant.commandLines) {
    for (const name of [hostShell, hostShell.toUpperCase()]) {
      assert.equal(guard({ name, arguments: { command } }), undefined);
    }
    for (const name of ['bash', 'pwsh', 'powershell', 'cmd', 'sh', 'shell', 'terminal', 'run_command', 'run-command', 'runcommand', 'execute']) {
      if (name === hostShell) continue;
      assert.ok(guard({ name, arguments: { command } }), name + ' must refuse commands generated for ' + hostShell);
    }
  }
});

test('localhost needs an explicitly registered port', t => {
  const { root, work } = fixture(t);
  const grant = resolveRuntimeAccess({ root, runtimeAccess: normalizeRuntimeAccess({ enabled: true, allowLocalhost: true, localhostPorts: [3000] }) });
  assert.ok(localhostUrl(grant, 'http://127.0.0.1:3000/api'));
  assert.ok(localhostUrl(grant, 'http://localhost:3000/'));
  assert.equal(localhostUrl(grant, 'http://127.0.0.1:4000/'), null);
  assert.equal(localhostUrl(grant, 'http://user:pass@127.0.0.1:3000/'), null);
  assert.equal(localhostUrl(grant, 'https://example.com/'), null);
  assert.equal(localhostUrl(grant, 'file:///etc/passwd'), null);
  const guard = createPathGuard(work, false, true, grant);
  assert.equal(guard({ name: 'web_fetch', arguments: { url: 'http://127.0.0.1:3000/api' } }), undefined);
  assert.ok(guard({ name: 'web_fetch', arguments: { url: 'http://127.0.0.1:4000/' } }));
  assert.ok(guard({ name: 'web_fetch', arguments: { url: 'http://192.168.1.4:3000/' } }));
  assert.ok(guard({ name: 'web_fetch', arguments: { url: 'http://127.0.0.1:3000/', sandbox_permissions: 'escalate' } }));
  assert.ok(isPrivateHost('fe80::1'));
  assert.ok(isPrivateHost('169.254.1.1'));
  assert.ok(!isPrivateHost('example.com'));
});

test('credentials, control files and keys are always refused', t => {
  const { root, work } = fixture(t);
  const grant = resolveRuntimeAccess({ root, runtimeAccess: normalizeRuntimeAccess({ enabled: true, commands: ['npm run dev'], liveRead: ['data'] }) });
  const guard = createPathGuard(work, false, true, grant);
  // Inside the granted read-only root, secrets stay denied.
  assert.equal(guard({ name: 'read', arguments: { file_path: path.join(root, 'data', 'store.json') } }), undefined);
  for (const name of ['data/.env', 'data/credentials.json', 'data/bundle.pem',
    'data/bundle.p12', 'data/bundle.pfx', 'data/.npmrc', 'data/.netrc']) {
    assert.match(String(guard({ name: 'read', arguments: { file_path: path.join(root, name) } })), /Protected/);
  }
  assert.ok(guard({ name: 'write', arguments: { file_path: path.join(root, 'data', '.env') } }));
  // Outside the granted root nothing is readable at all.
  for (const name of ['.env', '.bridge/token', 'credentials.json', 'keys/server.pem']) {
    assert.match(String(guard({ name: 'read', arguments: { file_path: path.join(root, name) } })), /Protected|outside/);
  }
  assert.ok(isProtectedRuntimePath('config/.env.local'));
  assert.ok(isProtectedRuntimePath('.bridge/state.json'));
  assert.ok(isProtectedRuntimePath('id_ed25519'));
  assert.ok(commandMentionsProtected('cat .env'));
  assert.ok(commandMentionsProtected('node -e "read(\'credentials.json\')"'));
  assert.ok(!commandMentionsProtected('npm run dev'));
  for (const liveRead of ['.env', '.bridge', 'credentials.json', 'keys/server.pem', '../outside', '/abs']) {
    assert.throws(() => normalizeRuntimeAccess({ enabled: true, liveRead: [liveRead] }), /runtimeAccess/);
  }
  assert.throws(() => normalizeRuntimeAccess({ enabled: true, commands: ['cat .env'] }), /protected/);
  assert.throws(() => normalizeRuntimeAccess({ enabled: true, commands: ['a\r\nb'] }), /invalid/);
  assert.throws(() => normalizeRuntimeAccess({ enabled: true, liveRead: ['data'], extra: 1 }), /unknown/);
  assert.throws(() => normalizeRuntimeAccess({ enabled: 'false' }), /enabled must be a boolean/);
  assert.throws(() => normalizeRuntimeAccess({ enabled: true, allowLocalhost: true }), /localhostPorts/);
  assert.throws(() => normalizeRuntimeAccess({ enabled: true, localhostPorts: [0] }), /localhostPorts/);
  assert.throws(() => resolveRuntimeAccess({ root, runtimeAccess: normalizeRuntimeAccess({ enabled: true, liveRead: ['missing'] }) }), /does not exist/);
});

test('links inside a live read path that resolve to secrets are refused', t => {
  const { root, work } = fixture(t);
  fs.writeFileSync(path.join(root, 'data', 'note.txt'), 'ok\n');
  const grant = resolveRuntimeAccess({ root, runtimeAccess: normalizeRuntimeAccess({ enabled: true, liveRead: ['data'] }) });
  const guard = createPathGuard(work, false, true, grant);
  const dataRoot = fs.realpathSync(path.join(root, 'data'));
  const note = fs.realpathSync(path.join(root, 'data', 'note.txt'));
  const same = value => (process.platform === 'win32' ? value.toLowerCase() : value) ===
    (process.platform === 'win32' ? note.toLowerCase() : note);
  // A regular file in the granted root stays readable.
  assert.equal(guard({ name: 'read', arguments: { file_path: note } }), undefined);
  // Mock only the link resolution: data/note.txt appears to point at a secret.
  const original = fs.realpathSync;
  t.after(() => { fs.realpathSync = original; });
  for (const target of ['.env', 'credentials.json', 'bundle.pem', 'service.key', 'bundle.p12', 'bundle.pfx', '.npmrc', '.netrc']) {
    fs.realpathSync = value => same(path.resolve(String(value))) ? path.join(dataRoot, target) : original.call(fs, value);
    assert.match(String(guard({ name: 'read', arguments: { file_path: note } })), /Protected/, target);
  }
  // Resolution failure is refused rather than falling back to the link name.
  fs.realpathSync = value => {
    if (same(path.resolve(String(value)))) throw new Error('ELOOP');
    return original.call(fs, value);
  };
  assert.match(String(guard({ name: 'read', arguments: { file_path: note } })), /Symlink target is outside/);
});

test('per-plan opt-in is required only when the owner asked for it', t => {
  const { root } = fixture(t);
  const policy = normalizeRuntimeAccess({ enabled: true, requirePlanOptIn: true, commands: ['npm run dev'] });
  assert.equal(resolveRuntimeAccess({ root, runtimeAccess: policy }, { requested: false }), null);
  const grant = resolveRuntimeAccess({ root, runtimeAccess: policy }, { requested: true });
  assert.match(runtimeAccessInstructions(grant), /Run only these exact command lines/);
  assert.match(runtimeAccessInstructions(grant), /Never read \.env/);
  assert.match(runtimeAccessInstructions(grant), /reference data/);
  assert.throws(() => resolveRuntimeAccess({ root, runtimeAccess: policy }, { requested: 'yes' }), /boolean/);
});

test('disabled or omitted enabled keeps isolation even when old grants remain configured', t => {
  const { root, work } = fixture(t);
  for (const enabled of [false, undefined]) {
    const policy = normalizeRuntimeAccess({ enabled, commands: ['npm run dev'], liveRead: ['data'],
      allowLocalhost: true, localhostPorts: [3000] });
    assert.equal(policy.enabled, false);
    const grant = resolveRuntimeAccess({ root, runtimeAccess: policy });
    assert.equal(grant, null);
    assert.throws(() => resolveRuntimeAccess({ root, runtimeAccess: policy }, { requested: true }), /not enabled/);
    const guard = createPathGuard(work, false, true, grant);
    assert.ok(guard({ name: 'bash', arguments: { command: hostCommandLines(root, ['npm run dev'])[0] } }));
    assert.ok(guard({ name: 'web_fetch', arguments: { url: 'http://127.0.0.1:3000/' } }));
    assert.ok(guard({ name: 'read', arguments: { file_path: path.join(root, 'data', 'store.json') } }));
  }
});

test('registered command arguments cannot hide secrets behind globs, expansion or another shell', () => {
  for (const command of [
    'Get-Content .en*', 'cat "data/.en?"', "cat 'cred[ae]ntials.json'", 'cat *',
    'Get-Content --Path=.en*', 'cat data/*.pem', 'cat id_*', 'cat .br*/*', 'cat .en\\v',
    'cat "$FILE"', 'Get-Content @args', 'cat $(pwd)', 'cat .en{v,v.local}',
    'cat data/store.json | cat', 'npm run dev && cat data/store.json',
    'node -e "console.log(1)"', 'node -p process.env', 'node --eval=1', 'node -e1',
    'pwsh -EncodedCommand YQ==', 'bash -c npm',
    'Get-Content ../outside', 'Get-Content --Path=../../outside',
    'Get-Content --Path=/etc/passwd', 'Get-Content --Path=C:/outside',
    'Get-Content --Path=credentials.json', 'Get-Content keys/server.pem', 'cat .ssh/id_ecdsa'
  ]) {
    assert.throws(() => normalizeRuntimeAccess({ enabled: true, commands: [command] }), /runtimeAccess/, command);
  }
  assert.deepEqual(normalizeRuntimeAccess({ enabled: true, commands: ['npm run dev', 'Get-Content "data/store.json"'] }).commands,
    ['npm run dev', 'Get-Content "data/store.json"']);
});

test('a registered command path that becomes a secret link is denied again at execution', t => {
  const { root, work } = fixture(t);
  const grant = resolveRuntimeAccess({ root, runtimeAccess: normalizeRuntimeAccess({ enabled: true,
    commands: ['Get-Content data/store.json'] }) });
  const guard = createPathGuard(work, false, true, grant);
  const execution = { name: hostShell, arguments: { command: grant.commandLines[0] } };
  assert.equal(guard(execution), undefined);
  assert.ok(guard({ ...execution, arguments: { ...execution.arguments, sandbox_permissions: 'require_escalated' } }));
  assert.ok(guard({ ...execution, arguments: { ...execution.arguments, cwd: root } }));
  const original = fs.realpathSync, source = path.join(root, 'data', 'store.json');
  t.mock.method(fs, 'realpathSync', function(value, ...args) {
    return path.resolve(String(value)) === source ? path.join(root, '.env') : original.call(this, value, ...args);
  });
  assert.match(guard(execution), /Protected/);
  assert.throws(() => resolveRuntimeAccess({ root, runtimeAccess: normalizeRuntimeAccess({ enabled: true,
    commands: ['Get-Content data/store.json'] }) }), /Protected/);
});

for (const [command, filename] of [
  ['cat -- -source', '-source'], ['cat -source', '-source'],
  ['cat -- --opt=source', '--opt=source'], ['cat --opt=source', 'source'],
  ['cat --opt=source', '--opt=source']
]) {
  test('option-shaped paths reject secret links at registration and execution: ' + command + ' (' + filename + ')', t => {
    const { root, work } = fixture(t);
    const source = path.join(root, filename), original = fs.realpathSync;
    fs.writeFileSync(source, 'fixture only');
    const project = { root, runtimeAccess: normalizeRuntimeAccess({ enabled: true, commands: [command] }) };
    const grant = resolveRuntimeAccess(project), guard = createPathGuard(work, false, true, grant);
    const execution = { name: hostShell, arguments: { command: grant.commandLines[0] } };
    assert.equal(guard(execution), undefined);
    let destination = source;
    t.mock.method(fs, 'realpathSync', function(value, ...args) {
      if (path.resolve(String(value)) === source) {
        if (destination === null) throw new Error('ELOOP');
        return destination;
      }
      return original.call(this, value, ...args);
    });
    for (const target of ['.env', 'credentials.json', '.bridge/token', 'keys/server.pem', 'id_ed25519', null]) {
      destination = target === null ? null : path.join(root, target);
      assert.throws(() => resolveRuntimeAccess(project), /Protected|ELOOP/, String(target));
      assert.throws(() => createPathGuard(work, false, true, grant), /Protected|ELOOP/, String(target));
      assert.match(guard(execution), /Protected|unsafe/, String(target));
    }
  });
}

test('registered and HTTP PowerShell commands use a Windows PowerShell 5.1 location prefix', t => {
  const { root } = fixture(t);
  const owner = hostCommandLines(root, ['Get-Content data/store.json'], 'pwsh')[0];
  const fetch = localhostCommandLines(root, { allowLocalhost: true, localhostPorts: [3000] }, 'pwsh')[0];
  const prefix = 'Set-Location -LiteralPath "' + root.replace(/\\/g, '/') + '" -ErrorAction Stop; ';
  for (const command of [owner, fetch]) {
    assert.ok(command.startsWith(prefix), command);
    assert.ok(!command.includes('&&'), command);
  }
  assert.ok(fetch.slice(prefix.length).startsWith('& "'));
  if (process.platform === 'win32') assert.equal(hostCommandLines(root, ['Get-Content data/store.json'])[0], owner);
});

test('Windows PowerShell runs registered commands and stops when the project directory is missing',
  { skip: process.platform !== 'win32' }, async t => {
    const { root, work } = fixture(t);
    const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const run = (directory, cwd = work) => promisify(execFile)(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command',
      hostCommandLines(directory, ['Get-Content data/store.json'], 'pwsh')[0]],
    { cwd, windowsHide: true, timeout: 30000, env: workerEnvironment() });
    assert.equal((await run(root)).stdout.trim(), '{}');
    // Continuing in this cwd after a failed location change would read the fixture successfully.
    await assert.rejects(run(path.join(root, 'missing'), root), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      return true;
    });
  });

test('a registered live root is revalidated before guard startup and on every live read', t => {
  const { home, root, work } = fixture(t);
  const grant = resolveRuntimeAccess({ root, runtimeAccess: normalizeRuntimeAccess({ enabled: true, liveRead: ['data'] }) });
  const guard = createPathGuard(work, false, true, grant);
  const source = grant.liveRoots[0], original = fs.realpathSync;
  let destination = source;
  t.mock.method(fs, 'realpathSync', function(value, ...args) {
    if (path.resolve(String(value)) === source) {
      if (destination === null) throw new Error('ELOOP');
      return destination;
    }
    return original.call(this, value, ...args);
  });
  const read = { name: 'read', arguments: { file_path: path.join(source, 'store.json') } };
  assert.equal(guard(read), undefined);
  for (destination of [path.join(root, '.env'), path.join(root, 'credentials.json'), path.join(root, '.bridge'),
    path.join(root, 'keys', 'server.pem'), path.join(root, 'id_ed25519'), path.join(home, 'outside'), root, null]) {
    assert.throws(() => createPathGuard(work, false, true, grant), /Protected|outside|ELOOP/);
    assert.match(guard(read), /Protected|unsafe/);
  }
});

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return server.address().port;
}

test('Bridge-generated GET commands actually reach registered 127.0.0.1 without owner shell commands', async t => {
  const { root, work } = fixture(t);
  let requests = 0;
  const port = await listen(t, (request, response) => {
    requests++;
    assert.equal(request.method, 'GET'); assert.equal(request.url, '/');
    assert.equal(request.headers.authorization, undefined); assert.equal(request.headers.cookie, undefined);
    response.setHeader('content-type', 'application/json'); response.end('{"fixture":"local"}');
  });
  for (const commands of [[], ['npm run dev']]) {
    const grant = resolveRuntimeAccess({ root, runtimeAccess: normalizeRuntimeAccess({ enabled: true,
      commands, allowLocalhost: true, localhostPorts: [port] }) });
    const guard = createPathGuard(work, false, true, grant), command = grant.localhostCommandLines[0];
    assert.match(runtimeAccessInstructions(grant), /Bridge HTTP GET/);
    assert.equal(guard({ name: 'bash', arguments: { command } }), undefined);
    assert.match(guard({ name: 'pwsh', arguments: { command } }), /matching/);
    assert.equal(guard({ name: 'pwsh', arguments: { command: localhostCommandLines(root, grant, 'pwsh')[0] } }), undefined);
    for (const changed of [command + ' 1', command + ' http://127.0.0.1:1/', command.replace(/\d+$/, '1'), command + ' && pwd']) {
      assert.ok(guard({ name: 'pwsh', arguments: { command: changed } }));
    }
    assert.ok(createPathGuard(work, false, true)({ name: 'pwsh', arguments: { command } }));
    assert.ok(createPathGuard(work, true, true, grant)({ name: 'pwsh', arguments: { command } }));
    const gitBash = path.join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'bin', 'bash.exe');
    const useCmd = process.platform === 'win32' && !fs.existsSync(gitBash);
    const shell = useCmd ? path.join(process.env.SystemRoot, 'System32', 'cmd.exe') : process.platform === 'win32' ? gitBash : '/bin/sh';
    const args = useCmd ? ['/d', '/s', '/c', command] : ['-c', command];
    const { stdout } = await promisify(execFile)(shell, args, { cwd: work, windowsHide: true,
      windowsVerbatimArguments: useCmd, timeout: 10000,
      env: workerEnvironment() });
    assert.equal(JSON.parse(stdout.trim()).body, '{"fixture":"local"}');
    if (process.platform === 'win32') {
      const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const result = await promisify(execFile)(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command',
        localhostCommandLines(root, grant, 'pwsh')[0]], { cwd: work, windowsHide: true, timeout: 30000,
        env: workerEnvironment() });
      assert.equal(JSON.parse(result.stdout.trim()).body, '{"fixture":"local"}');
    }
  }
  assert.equal(requests, process.platform === 'win32' ? 4 : 2);
  const helper = fileURLToPath(new URL('../src/core/localhost-fetch.mjs', import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [helper, String(port), 'http://127.0.0.1:1/']), /Expected one localhost port/);
  const grant = resolveRuntimeAccess({ root, runtimeAccess: normalizeRuntimeAccess({ enabled: true,
    allowLocalhost: true, localhostPorts: [port] }) });
  const guard = createPathGuard(work, false, true, grant);
  fs.writeFileSync(path.join(root, 'node.cmd'), 'fixture only');
  assert.equal(guard({ name: 'bash', arguments: { command: grant.localhostCommandLines[0] } }), undefined);
  assert.ok(grant.localhostCommandLines[0].includes(process.execPath.replace(/\\/g, '/')));
});

test('Bridge localhost GET refuses redirects and bounds response size and duration', { timeout: 10000 }, async t => {
  let followed = 0;
  const other = await listen(t, (_request, response) => { followed++; response.end('unregistered'); });
  const redirect = await listen(t, (_request, response) => { response.writeHead(302, { location: 'http://127.0.0.1:' + other + '/' }); response.end(); });
  await assert.rejects(fetchLocalhost(redirect), /redirects/);
  assert.equal(followed, 0);
  const large = await listen(t, (_request, response) => response.end('x'.repeat(200)));
  await assert.rejects(fetchLocalhost(large, { maxBytes: 100 }), /byte limit/);
  const slow = await listen(t, () => {});
  await assert.rejects(fetchLocalhost(slow, { timeoutMs: 50 }), /timed out/);
  assert.throws(() => fetchLocalhost(0), /Invalid/);
});
