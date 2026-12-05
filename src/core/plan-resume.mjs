export const TIME_LIMIT_REASON = 'Time limit reached';

// Stops a person or supervisor may resume. "Needs a human decision" is left out
// on purpose: it covers billing, secrets, and destructive actions.
export const RESUMABLE_STOPS = Object.freeze({
  'Auto-continue limit reached for this task': 'maxPerTask',
  'Auto-continue limit reached for this plan': 'maxPerPlan',
  'The same failure repeated': 'sameFailure',
  [TIME_LIMIT_REASON]: 'deadline'
});

export const resumableStop = reason => Object.hasOwn(RESUMABLE_STOPS, String(reason ?? '')) ? RESUMABLE_STOPS[reason] : null;

const RESUME_USAGE = 'Use plan resume PLAN_ID --reason TEXT [--message TEXT] [--extend-minutes N]';
const ACCEPT_USAGE = 'Use plan accept-failure PLAN_ID --failure TEST_ID --reason TEXT';

function parseFlags(list, allowed, usage) {
  const [id, ...rest] = list;
  if (!id || id.startsWith('--')) throw new Error(usage);
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i], value = rest[i + 1];
    if (!allowed.includes(name) || Object.hasOwn(flags, name)) throw new Error(usage);
    if (value === undefined || value.startsWith('--') || !value.trim()) throw new Error(name + ' requires a value');
    flags[name] = value;
  }
  return { id, flags };
}

export function parsePlanResume(list) {
  const { id, flags } = parseFlags(list, ['--reason', '--message', '--extend-minutes'], RESUME_USAGE);
  if (!flags['--reason']) throw new Error(RESUME_USAGE);
  const extend = flags['--extend-minutes'];
  if (extend !== undefined && !/^[1-9]\d*$/.test(extend)) throw new Error('--extend-minutes must be a positive whole number');
  return { id, reason: flags['--reason'], ...(flags['--message'] ? { message: flags['--message'] } : {}),
    ...(extend !== undefined ? { extendMinutes: Number(extend) } : {}) };
}

export function parseAcceptFailure(list) {
  const { id, flags } = parseFlags(list, ['--failure', '--reason'], ACCEPT_USAGE);
  if (!flags['--failure'] || !flags['--reason']) throw new Error(ACCEPT_USAGE);
  return { id, failure: flags['--failure'], reason: flags['--reason'] };
}
