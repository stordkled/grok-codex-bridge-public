import { parseRateLimit } from './rate-limit.mjs';
import { FULL_OUTPUT_REPORT } from '../publish.mjs';

const INFRA = /ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up|network error|fetch failed|infra(?:structure)? error|\b429\b/i;
const ASSERTION = /AssertionError|Expected .* received|not equal|does not match|failing tests?|\bFAIL\b|not ok \d/i;
const TEST_FILE = /(?:^|[\s"'`(])((?:[A-Za-z]:)?[\w./\\-]*?(?:\.test|\.spec)\.[cm]?[jt]sx?|(?:[A-Za-z]:)?[\w./\\-]*?_test\.py)\b/gi;

// Windows STATUS_ACCESS_VIOLATION, as unsigned, signed, and hex exit codes.
// Only an exit-code field counts, so a test that mentions the number does not.
const ACCESS_VIOLATION_CODES = new Set([3221225477, -1073741819]);
const ACCESS_VIOLATION_TEXT = /(?:\bexit(?:ed)?(?:\s+with)?[\s_-]*code|\bexitCode)["']?\s*[:=]?\s*["']?(?:3221225477|-1073741819|0xC0000005)(?![\w])|\bSTATUS_ACCESS_VIOLATION\b/i;

export function hasAccessViolation(text) {
  return ACCESS_VIOLATION_TEXT.test(String(text ?? ''));
}

export function isEnvironmentCrash(result) {
  if (!result || result.ok) return false;
  return ACCESS_VIOLATION_CODES.has(result.code) || Boolean(result[FULL_OUTPUT_REPORT]?.environmentCrash) || hasAccessViolation(result.output);
}

export function porcelainChanges(output) {
  const raw = String(output ?? '');
  const entries = raw.includes('\0') ? raw.split('\0') : raw.split(/\r?\n/);
  const added = [], modified = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry || entry.length < 4 || entry[2] !== ' ') continue;
    const code = entry.slice(0, 2);
    const name = entry.slice(3).replace(/\\/g, '/');
    if (!name) continue;
    if (code === '??' || code.includes('A')) added.push(name);
    else if (/[M]/.test(code)) modified.push(name);
    if (/^[RC]/.test(code) && raw.includes('\0') && index + 1 < entries.length) index++;
  }
  return { added, modified };
}

function mentionedTests(output) {
  const found = [];
  for (const match of String(output ?? '').matchAll(TEST_FILE)) found.push(match[1].replace(/\\/g, '/'));
  return [...new Set(found)];
}
function samePath(changed, mentioned) {
  const left = String(changed ?? '').replace(/\\/g, '/');
  const right = String(mentioned ?? '').replace(/\\/g, '/');
  return left === right || left.endsWith('/' + right) || right.endsWith('/' + left);
}

export function classifyCheckFailure(checked, files = {}, now = Date.now()) {
  const results = Array.isArray(checked?.results) ? checked.results : [];
  const failed = results.filter(result => result && result.ok === false);
  if (failed.some(isEnvironmentCrash)) {
    return { class: 'infra', environment: true, rateLimit: null, summary: 'check process crashed with 0xC0000005 (access violation)' };
  }
  const output = failed.map(result => String(result.output ?? '')).join('\n').slice(-16000);
  const rateLimit = parseRateLimit(output, now);
  if (rateLimit || failed.some(result => result.timedOut) || INFRA.test(output)) {
    return { class: 'infra', rateLimit, summary: rateLimit ? 'provider usage limit during checks' : 'check infrastructure failure' };
  }
  const added = files.added ?? [];
  const tests = mentionedTests(output);
  if (tests.length) {
    const hitsNew = tests.filter(name => added.some(file => samePath(file, name)));
    const hitsOld = tests.filter(name => !added.some(file => samePath(file, name)));
    if (hitsNew.length && !hitsOld.length) return { class: 'new_test', rateLimit: null, summary: 'newly added test failed', files: hitsNew };
    if (hitsOld.length && !hitsNew.length) return { class: 'regression', rateLimit: null, summary: 'existing test failed', files: hitsOld };
    return { class: 'unknown', rateLimit: null, summary: 'mixed new and existing test failures' };
  }
  if (ASSERTION.test(output) && ((files.modified ?? []).length || added.length)) {
    return { class: 'regression', rateLimit: null, summary: 'existing check failed' };
  }
  return { class: 'unknown', rateLimit: null, summary: 'unclassified check failure' };
}

export function checkFixInstruction(kind) {
  if (kind === 'new_test') {
    return 'A newly added test failed. That new test is wrong. Fix the new test so it matches the requested behavior. Do not delete coverage of the original goal and do not weaken or skip existing tests.';
  }
  if (kind === 'regression') {
    return 'Existing checks failed on this candidate (regression). Fix the implementation so the registered checks pass. Do not delete, skip, or weaken existing tests.';
  }
  return '';
}
