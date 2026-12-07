function requireText(value, name, max = 8000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(name + ' must be a non-empty string of at most ' + max + ' characters');
  return value.trim();
}

function bounded(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error('Invalid ' + name);
  return value;
}

function validBranch(value, name) {
  requireText(value, name, 200);
  if (value.startsWith('-') || /[\s~^:?*\[\]\\]/.test(value)) throw new Error('Invalid ' + name);
  return value;
}

export function normalizePlanTemplate(template, projectName, project, registry, validateCommand) {
  if (template == null) return undefined;
  if (!template || typeof template !== 'object' || Array.isArray(template)) throw new Error(projectName + ': planTemplate must be an object');
  const workers = registry?.config?.workers;
  for (const key of ['worker', 'reviewer', 'integrator']) {
    if (template[key] === undefined) continue;
    if (typeof template[key] !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(template[key])) throw new Error(projectName + ': planTemplate.' + key + ' must be a worker id');
    if (workers && !Object.hasOwn(workers, template[key])) throw new Error(projectName + ': planTemplate.' + key + ' is not a registered worker: ' + template[key]);
  }
  if (template.constraints !== undefined) template.constraints = requireText(template.constraints, projectName + ': planTemplate.constraints', 8000);
  if (template.checkProfile !== undefined) {
    if (typeof template.checkProfile !== 'string' || !Object.hasOwn(project?.checkProfiles ?? {}, template.checkProfile)) {
      throw new Error(projectName + ': planTemplate.checkProfile must be a registered check profile');
    }
  }
  if (template.checks !== undefined) {
    if (!Array.isArray(template.checks) || !template.checks.length) throw new Error(projectName + ': planTemplate.checks must be a non-empty command array');
    if (validateCommand) template.checks.forEach(validateCommand);
  }
  if (template.branch !== undefined) template.branch = validBranch(template.branch, projectName + ': planTemplate.branch');
  if (template.maxMinutes !== undefined) template.maxMinutes = bounded(template.maxMinutes, projectName + ': planTemplate.maxMinutes', 1, 480);
  if (template.deadline !== undefined && (typeof template.deadline !== 'number' || !Number.isFinite(template.deadline))) throw new Error(projectName + ': planTemplate.deadline must be a timestamp');
  if (template.runtimeAccess !== undefined && typeof template.runtimeAccess !== 'boolean') throw new Error(projectName + ': planTemplate.runtimeAccess must be boolean');
  if (template.deployOnComplete !== undefined && typeof template.deployOnComplete !== 'boolean') throw new Error(projectName + ': planTemplate.deployOnComplete must be boolean');
  if (template.deployOnComplete === true && !project?.deploy) throw new Error(projectName + ': planTemplate.deployOnComplete requires projects.' + projectName + '.deploy');
  if (template.maxFollowupExtensions !== undefined) template.maxFollowupExtensions = bounded(template.maxFollowupExtensions, projectName + ': planTemplate.maxFollowupExtensions', 0, 10);
  if (template.followupExtension !== undefined) template.followupExtension = bounded(template.followupExtension, projectName + ': planTemplate.followupExtension', 1, 20);
  return template;
}

export function validateProjectTemplates(config, registry) {
  for (const [name, project] of Object.entries(config?.projects ?? {})) {
    if (project?.planTemplate) normalizePlanTemplate(project.planTemplate, name, project, registry);
  }
}

function appendConstraints(goal, constraints) {
  if (!constraints) return goal;
  return String(goal) + '\n\nConstraints:\n' + constraints;
}

export function mergePlanInput(config, input) {
  if (input && input.checks !== undefined) {
    throw new Error('Plan submissions cannot specify custom check commands; use a registered checkProfile or project planTemplate.checks');
  }
  const project = config?.projects?.[input?.project];
  const template = project?.planTemplate ?? {};
  const constraints = template.constraints || '';
  const source = Array.isArray(input.tasks) && input.tasks.length
    ? input.tasks
    : [{ id: 'work', goal: input.goal, role: input.role, worker: input.worker, checkProfile: input.checkProfile, dependsOn: input.dependsOn }];
  const tasks = source.map(task => ({
    ...task,
    goal: appendConstraints(task.goal, constraints),
    role: task.role ?? 'complex',
    worker: task.worker !== undefined ? task.worker : template.worker,
    checkProfile: task.checkProfile !== undefined ? task.checkProfile : template.checkProfile
  }));
  const merged = {
    ...input,
    tasks,
    reviewer: input.reviewer !== undefined ? input.reviewer : template.reviewer,
    integrator: input.integrator !== undefined ? input.integrator : template.integrator,
    checks: template.checks,
    branch: input.branch !== undefined ? input.branch : template.branch,
    maxMinutes: input.maxMinutes !== undefined ? input.maxMinutes : template.maxMinutes,
    deadline: input.deadline !== undefined ? input.deadline : template.deadline,
    deployOnComplete: input.deployOnComplete !== undefined ? input.deployOnComplete : (template.deployOnComplete ?? false),
    maxFollowupExtensions: input.maxFollowupExtensions !== undefined ? input.maxFollowupExtensions : template.maxFollowupExtensions,
    followupExtension: input.followupExtension !== undefined ? input.followupExtension : template.followupExtension
  };
  if (input.runtimeAccess === undefined && input.hostLocal === undefined && template.runtimeAccess !== undefined) merged.runtimeAccess = template.runtimeAccess;
  return merged;
}

function flagValues(list, name) {
  const values = [];
  for (let index = 0; index < list.length; index++) {
    if (list[index] !== name) continue;
    const value = list[index + 1];
    if (!value || value.startsWith('--')) throw new Error(name + ' requires a value');
    values.push(value);
    index++;
  }
  return values;
}

function one(list, name) {
  const values = flagValues(list, name);
  if (values.length > 1) throw new Error(name + ' can be given once');
  return values[0];
}

export function parsePlanQuick(list) {
  const known = new Set(['--project', '--goal', '--task', '--depends', '--known-failure', '--dry-run']);
  for (const arg of list) {
    if (arg.startsWith('--') && !known.has(arg)) throw new Error('Unknown plan quick option: ' + arg);
  }
  const project = one(list, '--project');
  const goal = one(list, '--goal');
  if (!project || !goal) throw new Error('Use plan quick --project ID --goal TEXT [--task id: goal ...] [--depends task:dependency] [--known-failure ID] [--dry-run]');
  const tasks = flagValues(list, '--task').map(value => {
    const split = value.indexOf(':');
    if (split <= 0 || split === value.length - 1) throw new Error('--task must look like id: goal');
    const id = value.slice(0, split).trim();
    const taskGoal = value.slice(split + 1).trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !taskGoal) throw new Error('--task must look like id: goal');
    return { id, goal: taskGoal };
  });
  const depends = flagValues(list, '--depends').map(value => {
    const parts = value.split(':');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) throw new Error('--depends must look like task:dependency');
    return { task: parts[0].trim(), dependency: parts[1].trim() };
  });
  const built = (tasks.length ? tasks : [{ id: 'work', goal }]).map(task => ({ ...task, dependsOn: [] }));
  for (const edge of depends) {
    const task = built.find(item => item.id === edge.task);
    if (!task) throw new Error('Unknown task in --depends: ' + edge.task);
    task.dependsOn.push(edge.dependency);
  }
  return { project, goal, tasks: built, knownFailures: flagValues(list, '--known-failure'), dryRun: list.includes('--dry-run') };
}
