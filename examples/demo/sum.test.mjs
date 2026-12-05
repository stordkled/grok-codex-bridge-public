import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sum } from './sum.mjs';
test('positive numbers', () => assert.equal(sum(2, 3), 5));
test('negative numbers', () => assert.equal(sum(-4, -2), -6));
test('zero', () => assert.equal(sum(7, 0), 7));
