import crypto from 'node:crypto';
import { redact } from '../config.mjs';

export const DEFAULT_AUTO_CONTINUE = Object.freeze({
  enabled: true, maxPerTask: 4, maxPerPlan: 12, sameFailureLimit: 2
});

const OUTPUT_CAP = 4000;

// Stall text that must go to a person: money, secrets, destruction, provider
// changes, or an explicit request for a human decision.
const HUMAN = /billing|\bspend\b|budget|secret|credential|api[_ -]?key|\bpassword\b|force[\s-]?push|git\s+push\s+\S*\s*--force|\bgit\s+reset\s+--hard\b|\brm\s+-rf\b|\bwipe\b|drop\s+table|delet(?:e|ing|ion)\s+(?:the\s+)?(?:data|database|records|all\s+files)|data deletion|paid provider|switch(?:ing)?\s+provider|change\s+(?:the\s+)?paid\s+provider|human decision|needs?\s+a\s+human|ask\s+the\s+(?:user|owner)/i;

export function humanDecision(text) {
  const raw = String(text ?? '');
  if (HUMAN.test(raw)) return true;
  return redact(raw) !== raw;
}

// Reasons a reviewer may declare in the structured verdict field.
export const STOP_REASONS = Object.freeze(['billing', 'secret', 'destructive', 'paid_provider', 'human_decision']);

// Token-shaped values only. The lookbehind keeps words such as "risk-" from
// matching the sk- prefix.
const CREDENTIAL = /(?<![A-Za-z0-9])(?:(?:sk-|xai-)[a-zA-Z0-9_-]{12,}|AIza[\w-]{20,}|AQ\.[\w-]{24,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/;

// Test and review prose may mention billing or secrets without needing a
// person. Those kinds stop only on a declared reason or a real credential.
// attempt_failed text comes from the harness, so its stall wording still counts.
function needsHuman(kind, text, stopReason) {
  if (STOP_REASONS.includes(stopReason)) return true;
  if (kind === 'attempt_failed') return humanDecision(text);
  // Check output is redacted when captured, so the marker is the evidence there.
  const raw = String(text ?? '');
  return raw.includes('[REDACTED]') || CREDENTIAL.test(raw);
}

export function failureFingerprint(kind, text) {
  const normalized = redact(String(text ?? '')).replace(/\s+/g, ' ').trim().slice(0, 2000);
  return crypto.createHash('sha256').update(kind + '\0' + normalized).digest('hex').slice(0, 16);
}

function bounded(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error('Invalid ' + name);
  return value;
}

export function normalizeAutoContinue(input) {
  if (input == null) return { enabled: DEFAULT_AUTO_CONTINUE.enabled, maxPerTask: DEFAULT_AUTO_CONTINUE.maxPerTask, maxPerPlan: DEFAULT_AUTO_CONTINUE.maxPerPlan, sameFailureLimit: DEFAULT_AUTO_CONTINUE.sameFailureLimit };
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('policy.autoContinue must be an object');
  const enabled = input.enabled === undefined ? true : input.enabled;
  if (typeof enabled !== 'boolean') throw new Error('policy.autoContinue.enabled must be boolean');
  return {
    enabled,
    maxPerTask: bounded(input.maxPerTask ?? DEFAULT_AUTO_CONTINUE.maxPerTask, 'policy.autoContinue.maxPerTask', 0, 20),
    maxPerPlan: bounded(input.maxPerPlan ?? DEFAULT_AUTO_CONTINUE.maxPerPlan, 'policy.autoContinue.maxPerPlan', 0, 100),
    sameFailureLimit: bounded(input.sameFailureLimit ?? DEFAULT_AUTO_CONTINUE.sameFailureLimit, 'policy.autoContinue.sameFailureLimit', 1, 20)
  };
}

export function failedCheckText(checked) {
  const results = Array.isArray(checked?.results) ? checked.results : [];
  return results.filter(result => result && result.ok === false).map(result => String(result.output ?? '')).join('\n');
}

export function checkOutputTail(checked, limit = OUTPUT_CAP) {
  return redact(failedCheckText(checked)).slice(-limit);
}

export function reviewInstruction(blocking = [], notes = []) {
  const lines = ['The reviewer requested changes. Fix the blocking findings and stay within the original goal. Do not change billing, providers, secrets, or delete data.'];
  if (blocking.length) {
    lines.push('Blocking:');
    for (const issue of blocking) lines.push('- ' + issue);
  }
  if (notes.length) {
    lines.push('Notes (non-blocking; do not treat these as required):');
    for (const note of notes) lines.push('- ' + note);
  }
  return lines.join('\n');
}

export function checkInstruction(tail) {
  return 'Independent checks failed. Fix the implementation so the registered checks pass. Do not delete, skip, or weaken tests.\n\nFailing check output (tail):\n' + (tail || '(no output)');
}

export function retryInstruction(reason) {
  return 'The Bridge continues this same task automatically after a recoverable interruption (' + reason + '). ' +
    'Stay within the original goal and the allowed tools; do not request credential, permission, billing or provider changes.';
}

// taskCount and planCount are how many policy continues already happened.
// seen is how many times this fingerprint was already continued.
export function decideAutoContinue({ policy, kind, text, stopReason = null, taskCount = 0, planCount = 0, seen = 0, expired = false } = {}) {
  if (!policy?.enabled) return { ok: false, stop: false, reason: 'disabled' };
  if (expired) return { ok: false, stop: true, reason: 'deadline' };
  if (needsHuman(kind, text, stopReason)) return { ok: false, stop: true, reason: 'human' };
  if (taskCount >= policy.maxPerTask) return { ok: false, stop: true, reason: 'maxPerTask' };
  if (planCount >= policy.maxPerPlan) return { ok: false, stop: true, reason: 'maxPerPlan' };
  if (seen >= policy.sameFailureLimit) return { ok: false, stop: true, reason: 'sameFailure' };
  return { ok: true, stop: false, reason: kind, fingerprint: failureFingerprint(kind, text) };
}
