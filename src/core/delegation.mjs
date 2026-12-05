import crypto from 'node:crypto';

export function delegationInstructions(policy) {
  if (!policy) return '';
  return '\nYou are the primary worker. You may delegate small, self-contained tasks through the Bridge only. ' +
    'To delegate, finish this turn with exactly one final fenced block labelled bridge-delegate containing ' +
    '{"tasks":[{"id":"unique-short-id","goal":"precise task and acceptance criteria","checkProfile":"optional registered check profile"}]}. ' +
    'You may omit checkProfile. Maximum ' + (policy.maxChildren ?? 5) + ' children per request. ' +
    'The Bridge runs each child once using the registered free worker in a separate working copy, checks and reviews it, ' +
    'then returns results to you. Do not start processes or nested agents yourself. ' +
    'Do not repeat failed child requests under another ID: handle the returned failure yourself. ' +
    'Successful child changes will already be in your working copy when you resume. ' +
    'If you have completed the task, report the actual result normally without a bridge-delegate block.';
}

export function parseDelegation(text, policy, project, prior = []) {
  if (!text.includes('```bridge-delegate')) return null;
  if (!policy) throw new Error('Delegation is not enabled for this worker');
  const match = text.match(/```bridge-delegate\s*\n([\s\S]*?)\n```\s*$/);
  if (!match) throw new Error('Invalid final Bridge delegation block');
  let value;
  try { value = JSON.parse(match[1]); } catch { throw new Error('Invalid Bridge delegation JSON'); }
  if (!value || Object.keys(value).some(key => key !== 'tasks') || !Array.isArray(value.tasks) ||
      !value.tasks.length || value.tasks.length > Math.min(5, policy.maxChildren ?? 5)) throw new Error('Invalid Bridge child task list');
  const usedIds = new Set(prior.map(item => item.requestId)), usedGoals = new Set(prior.map(item => item.goalHash));
  return value.tasks.map(item => {
    if (!item || Object.keys(item).some(key => !['id', 'goal', 'checkProfile'].includes(key)) ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(item.id ?? '') || typeof item.goal !== 'string' || !item.goal.trim() || item.goal.length > 16000) {
      throw new Error('Invalid Bridge child task');
    }
    const goalHash = crypto.createHash('sha256').update(item.goal.trim().replace(/\s+/g, ' ')).digest('hex');
    if (usedIds.has(item.id) || usedGoals.has(goalHash)) throw new Error('A one-shot child task cannot be resubmitted');
    if (item.checkProfile !== undefined && !Object.hasOwn(project.checkProfiles ?? {}, item.checkProfile)) throw new Error('Child check profile must be registered');
    usedIds.add(item.id); usedGoals.add(goalHash);
    return { requestId: item.id, goal: item.goal, goalHash, checkProfile: item.checkProfile };
  });
}
