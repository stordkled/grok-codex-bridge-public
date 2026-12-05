import crypto from 'node:crypto';
import { sanitize } from '../config.mjs';

export function priorAttempt(task) {
  const failures = (task.checks?.results ?? []).filter(result => !result.ok).slice(0, 3).map(result => ({
    ok: false, code: result.code, timedOut: result.timedOut, outputExcerpt: String(result.output ?? '').slice(-1500)
  }));
  return sanitize({ attemptId: task.attemptId, phase: task.lastAttemptPhase, worker: task.lastAttemptWorker,
    reason: String(task.reason ?? '').slice(-1500), responseExcerpt: String(task.response ?? '').slice(-2000),
    reviewIssues: (Array.isArray(task.reviewIssues) ? task.reviewIssues : []).slice(0, 10).map(issue => String(issue).slice(0, 300)),
    failedChecks: failures });
}

export function workerSnapshot(worker, adapter, probe, readOnly, cwd) {
  const profile = { worker: worker.id, modelProfile: worker.modelProfile, model: worker.model, harnessId: worker.harnessId,
    harness: worker.harness, policyRef: worker.policyRef, delegation: worker.delegation, readOnly, cwd };
  return { id: worker.id, harnessId: worker.harnessId, modelProfile: worker.modelProfile, model: sanitize(worker.model),
    version: probe.version, adapterId: adapter.id, adapterVersion: adapter.adapterVersion,
    ...(worker.runtimeResolution ? { runtime: sanitize(worker.runtimeResolution) } : {}),
    profileFingerprint: crypto.createHash('sha256').update(JSON.stringify(profile)).digest('hex') };
}

export function referencePacket(goal, task, workspace, changeSummary) {
  return sanitize({ kind: 'bridge.task-context/v1', authority: 'reference-only', goalId: goal.id, taskId: task.id,
    baseHead: workspace.baseHead, originalBase: task.originalBase ?? workspace.baseHead,
    previousAttempt: task.previousAttempt, changeSummary: changeSummary.slice(-3000),
    dependencies: task.dependsOn.map(id => {
      const dependency = goal.tasks.find(item => item.id === id);
      return { id, goal: dependency.goal.slice(0, 300), reviewedCommit: dependency.reviewedCommit };
    }) });
}
