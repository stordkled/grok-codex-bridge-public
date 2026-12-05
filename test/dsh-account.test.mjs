import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createAccountCredential } from '../adapters/dsh/account.mjs';
import { MeteredGateway } from '../src/core/gateway.mjs';
import { BudgetLedger } from '../src/core/budget.mjs';
import { removeTempDir } from './tmp.mjs';

const request = { protocol: 'messages', upstream: 'https://api.deepseek.com', model: 'deepseek-flash' };
const grant = token => ({ kind: 'grant', payload: { version: 1, issuer: 'https://platform.deepseek.com', token } });
const listing = models => new Response(JSON.stringify({ data: models }), { headers: { 'content-type': 'application/json' } });
function credential(options = {}) {
  return createAccountCredential({ readRecord: () => grant('fixture-owner-token'),
    attributionHeaders: () => ({ 'user-agent': 'fixture-dsh' }), clientVersion: '0.2.1-rc.2',
    versionSupported: (_current, required) => required === '0.2.1-rc.1', fetchFn: async () => listing([{ id: 'deepseek-flash' }]), ...options });
}

test('DSH owner login stays on official Messages and checks current account/model before every request', async () => {
  let token = 'first-token', calls = 0;
  const auth = credential({ readRecord: () => grant(token), fetchFn: async (url, options) => {
    calls++; assert.equal(url, 'https://api.deepseek.com/models'); assert.equal(options.redirect, 'error');
    assert.equal(options.headers['x-dsh-auth-token'], token); assert.equal(options.headers['user-agent'], 'fixture-dsh');
    return listing([{ id: 'deepseek-flash', client_requirements: { 'deepseek-harness': { min_version: '0.2.1-rc.1' } } }]);
  } });
  assert.equal((await auth.headers(request))['x-dsh-auth-token'], 'first-token');
  token = 'replacement-token';
  assert.equal((await auth.headers(request))['x-dsh-auth-token'], token); assert.equal(calls, 2);
  for (const replacement of [{ protocol: 'chat-completions' }, { upstream: 'https://attacker.invalid' }, { model: 'deepseek-v4-pro' }]) {
    await assert.rejects(auth.headers({ ...request, ...replacement }), /only official/);
  }
  assert.equal(calls, 2);
});

test('absent, foreign, malformed and signed-out DSH grants fail before any network request without echoing secrets', async () => {
  let calls = 0;
  for (const readRecord of [() => undefined, () => ({ ...grant('private-token'), kind: 'api-key' }),
    () => grant('dsh_mock_private'), () => ({ kind: 'grant', payload: { version: 1, issuer: 'https://elsewhere.invalid', token: 'private-token' } }),
    () => { throw new Error('private-token parser contents'); }]) {
    const auth = credential({ readRecord, fetchFn: async () => { calls++; throw new Error('Unexpected request'); } });
    await assert.rejects(auth.headers(request), error => !error.message.includes('private-token') && /DSH/.test(error.message));
  }
  assert.equal(calls, 0);
});

test('account errors, missing Flash, unsupported versions and failed catalog reads do not fall back to another model', async () => {
  for (const fetchFn of [async () => new Response('{}', { status: 401 }),
    async () => listing([{ id: 'deepseek-v4-pro' }]),
    async () => listing([{ id: 'deepseek-flash', client_requirements: { 'deepseek-harness': { min_version: '9.0.0' } } }]),
    async () => { throw new Error('private-token transport contents'); }]) {
    await assert.rejects(credential({ fetchFn }).headers(request), error => !error.message.includes('private-token'));
  }
});

test('account requests share the existing USD ledger and the worker never receives its owner token', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dsh-account-'));
  t.after(() => {
    assert.equal(path.dirname(home), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('bridge-dsh-account-')); removeTempDir(home);
  });
  const ledger = new BudgetLedger(path.join(home, 'budget.json'), {
    shared: { currency: 'USD', amount: 5, autoTopUp: false, timezone: 'Asia/Tokyo' }
  });
  let calls = 0, signedIn = true;
  const auth = credential({ readRecord: () => signedIn ? grant('owner-only-token') : undefined });
  const gateway = await new MeteredGateway(ledger, { providerKey: auth, pool: 'shared', jobId: 'account-job', fetchFn: async (url, options) => {
    calls++; assert.equal(url, 'https://api.deepseek.com/anthropic/v1/messages');
    assert.equal(options.headers['x-dsh-auth-token'], 'owner-only-token');
    assert.equal(options.headers['x-api-key'], undefined);
    assert.equal(options.headers['anthropic-version'], '2023-06-01');
    assert.equal(options.headers['user-agent'], 'fixture-dsh');
    return new Response(JSON.stringify({ usage: { input_tokens: 123, output_tokens: 45 } }));
  } }).start();
  t.after(() => gateway.close());
  let blocked = 0; gateway.on('billing.blocked', () => { blocked++; });
  assert.notEqual(gateway.token, 'owner-only-token');
  const send = () => fetch(gateway.url.replace(/\/v1$/, '') + '/anthropic/v1/messages', { method: 'POST',
    headers: { 'x-api-key': gateway.token, 'x-dsh-auth-token': 'worker-forged-token' },
    body: JSON.stringify({ model: 'deepseek-flash', messages: [], stream: false }) });
  assert.equal((await send()).status, 200); assert.equal(calls, 1);
  assert.equal(ledger.store.value.reservations[0].state, 'settled');
  assert.equal(ledger.store.value.reservations[0].usage.input, 123);
  assert.ok(ledger.status('shared').chargedOrReserved > 0);
  assert.ok(!JSON.stringify(ledger.store.value).includes('owner-only-token'));
  signedIn = false;
  const stopped = await send(); assert.equal(stopped.status, 502);
  assert.ok(!(await stopped.text()).includes('owner-only-token'));
  assert.equal(calls, 1); assert.equal(ledger.store.value.reservations.length, 1);
  assert.equal(blocked, 1); assert.equal(ledger.status('shared').uncertain, 0);
});
