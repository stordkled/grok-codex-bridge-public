import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDelegation } from '../src/core/delegation.mjs';
import { assertFreeModel } from '../adapters/opencode-v2/free-model.mjs';

const policy = { worker: 'opencode-free', maxChildren: 5 };
const block = tasks => '```bridge-delegate\n' + JSON.stringify({ tasks }) + '\n```';
test('one-shot delegation rejects repeated IDs, equivalent goals, injected worker selection and recursive delegation', () => {
  const text = block([{ id: 'docs', goal: 'Fix README' }]);
  const first = parseDelegation(text, policy, {});
  assert.throws(() => parseDelegation(text, policy, {}, first), /resubmitted/);
  assert.throws(() => parseDelegation(block([{ id: 'other', goal: 'Fix   README' }]), policy, {}, first), /resubmitted/);
  assert.throws(() => parseDelegation(block([{ id: 'x', goal: 'x', worker: 'paid' }]), policy, {}), /Invalid/);
  assert.throws(() => parseDelegation(text, null, {}), /not enabled/);
  assert.throws(() => parseDelegation(block([{ id: 'x', goal: 'x', checkProfile: 'unregistered' }]), policy, {}), /registered/);
  assert.equal(parseDelegation('Completed normally.', policy, {}), null);
});
test('free catalog must report an enabled exact model with every price tier zero', () => {
  const model = { id: 'opencode/deepseek-v4.1-flash-free', enabled: true,
    cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] };
  assert.equal(assertFreeModel({ data: [model] }), model);
  assert.throws(() => assertFreeModel({ data: [{ ...model, enabled: false }] }), /unavailable/);
  assert.throws(() => assertFreeModel({ data: [{ ...model, cost: [] }] }), /unavailable/);
  assert.throws(() => assertFreeModel({ data: [{ ...model, cost: [{ input: 0, output: 0 }] }] }), /zero/);
  assert.throws(() => assertFreeModel({ data: [{ ...model, cost: [...model.cost, { input: 0, output: 1, cache: { read: 0, write: 0 } }] }] }), /zero/);
});
