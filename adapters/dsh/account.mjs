import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readJsonFile } from '../../src/json-file.mjs';
import { resolveArgument } from '../../src/harness/runtime-resolve.mjs';

const ORIGIN = 'https://api.deepseek.com';
const ISSUER = 'https://platform.deepseek.com';

// The grant stays in its existing owner store. No copy, migration, logout, or
// refresh of the desktop application's credential is performed by this reader.
export function createAccountCredential({ readRecord, attributionHeaders, clientVersion, versionSupported, fetchFn = fetch, catalogCacheMs = 30000, now = () => Date.now() }) {
  let cached = null;
  return {
    kind: 'dsh-account',
    async headers({ protocol, upstream, model, signal }) {
      if (protocol !== 'messages' || upstream !== ORIGIN || model !== 'deepseek-flash') {
        throw new Error('DSH account authentication permits only official DeepSeek Flash Messages requests');
      }
      let record;
      try { record = await readRecord(); }
      catch { throw new Error('Unable to read the owner DSH login. Open DSH and check its account settings.'); }
      const grant = record?.payload;
      let issuer;
      try { issuer = new URL(grant?.issuer); } catch {}
      if (record?.kind !== 'grant' || grant?.version !== 1 || typeof grant.token !== 'string' || !grant.token.trim() ||
          grant.token.startsWith('dsh_mock_') || issuer?.origin !== ISSUER || issuer.username || issuer.password) {
        cached = null;
        throw new Error('A valid official DSH account login is required. Sign in through the DSH app.');
      }
      const headers = { ...attributionHeaders(), 'x-dsh-auth-token': grant.token };
      const cacheKey = grant.token + '\0' + model;
      if (catalogCacheMs > 0 && cached && cached.key === cacheKey && now() - cached.at < catalogCacheMs) {
        return headers;
      }
      let response, body;
      try {
        response = await fetchFn(ORIGIN + '/models', { method: 'GET', redirect: 'error',
          headers: { ...headers, accept: 'application/json' }, signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(15000)]) });
        if (response.ok) body = await response.json();
      } catch { throw new Error('Unable to verify the DSH account model catalog; no model request was sent'); }
      if (!response.ok) throw new Error('DSH account model catalog rejected the login (HTTP ' + response.status + '); no model request was sent');
      const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
      const selected = rows.find(row => row?.id === model);
      if (!selected) throw new Error('DeepSeek Flash is not available to this DSH account; no alternative model was selected');
      const minimum = selected.client_requirements?.['deepseek-harness']?.min_version;
      if (minimum !== undefined && (typeof minimum !== 'string' || !versionSupported(clientVersion, minimum))) {
        throw new Error('The DSH account model requires a newer verified harness version');
      }
      if (catalogCacheMs > 0) cached = { key: cacheKey, at: now() };
      return headers;
    }
  };
}

function packageFile(home, name, version) {
  const store = path.join(home, '.bridge', 'tools', 'node_modules', '.pnpm');
  for (const entry of fs.readdirSync(store).filter(name => name.startsWith('@deepseek-ai+dsh-'))) {
    const root = path.join(store, entry, 'node_modules', '@deepseek-ai', name);
    const manifest = path.join(root, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (pkg.name === '@deepseek-ai/' + name && pkg.version === version) {
      const file = fs.realpathSync(path.join(root, 'lib', 'index.js'));
      const relative = path.relative(fs.realpathSync(store), file);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('DSH account dependency is outside the dedicated package store');
      return file;
    }
  }
  throw new Error('Install the pinned official DSH account dependencies before using its owner login');
}

// Follow the DSH package the harness actually runs (its prefixArgs may use a
// wildcard for the pnpm directory), so a DSH update does not need a new pin.
export function installedDshVersion(harness) {
  const entry = harness?.runtime?.prefixArgs?.[0];
  if (typeof entry !== 'string') return null;
  try {
    const manifest = path.join(path.dirname(resolveArgument(entry)), '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    return pkg.name === '@deepseek-ai/dsh' && typeof pkg.version === 'string' ? pkg.version : null;
  } catch { return null; }
}

export async function resolveAccountCredential(home) {
  const registry = readJsonFile(path.join(home, 'harnesses.json'));
  const harness = registry.harnesses['dsh-account'] ?? registry.harnesses.dsh;
  const version = installedDshVersion(harness) ?? harness?.versionPin;
  if (!version) throw new Error('A pinned DSH harness is required for account authentication');
  const credentialsFile = packageFile(home, 'dsh-credentials-local', version);
  const accountFile = packageFile(home, 'dsh-llm-deepseek-account', version);
  const require = createRequire(accountFile);
  const [{ parseCredentialsDocument }, { attributionHeaders, APP_IDENTITY }, { default: semver }] = await Promise.all([
    import(pathToFileURL(credentialsFile).href), import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href),
    import(pathToFileURL(require.resolve('semver')).href)
  ]);
  if (APP_IDENTITY.version !== version) throw new Error('DSH account dependencies do not match the pinned harness version');
  const file = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), '.credentials.yaml');
  return createAccountCredential({ clientVersion: version, attributionHeaders,
    versionSupported: (current, minimum) => Boolean(semver.valid(minimum)) && semver.gte(current, minimum),
    readRecord: () => parseCredentialsDocument(fs.readFileSync(file, 'utf8'), '<DSH owner credential store>').records.get('deepseek-account-platform/default') });
}

export async function checkAccountConnection(home) {
  const credential = await resolveAccountCredential(home);
  await credential.headers({ protocol: 'messages', upstream: ORIGIN, model: 'deepseek-flash' });
  return { configured: true, accountAuthenticationVerified: true, authType: 'dsh-account', model: 'deepseek-flash',
    modelCalls: 0, apiKeyRequired: false };
}
