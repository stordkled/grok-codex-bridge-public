import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import { checkAdapter, checkProbe } from './contracts.mjs';
import { positiveInt, requireText } from '../config.mjs';
import { readJsonFile } from '../json-file.mjs';
import { resolveHarnessRuntime } from './runtime-resolve.mjs';
function rejectSecrets(value) {
  if (typeof value === 'string' && /\b(?:sk-|xai-|github_pat_)[a-zA-Z0-9_-]{12,}/.test(value)) throw new Error('Registry cannot contain raw credentials');
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (/^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret)$/i.test(key)) throw new Error('Registry must use credential references');
    rejectSecrets(item);
  }
}

export class Registry {
  constructor(home, config) {
    this.home = home; this.config = structuredClone(config); this.adapters = new Map(); this.resolveRuntime = resolveHarnessRuntime;
    rejectSecrets(config);
    if (config.schemaVersion !== 'bridge.registry/v1' || config.designOnly) throw new Error('Registry must be an operational bridge.registry/v1 configuration');
    for (const key of ['harnesses', 'models', 'workers', 'roles', 'budgetPools']) {
      if (!config[key] || typeof config[key] !== 'object') throw new Error('Registry requires ' + key);
    }
    for (const [id, worker] of Object.entries(config.workers)) {
      if (!Object.hasOwn(config.harnesses, worker.harness) || !Object.hasOwn(config.models, worker.modelProfile)) throw new Error('Invalid worker references: ' + id);
      if (worker.delegation) {
        const target = config.workers[worker.delegation.worker];
        if (!target || target.delegation || config.models[target.modelProfile]?.billing !== 'free' ||
            !Number.isInteger(worker.delegation.maxChildren) || worker.delegation.maxChildren < 1 || worker.delegation.maxChildren > 5) {
          throw new Error('Invalid one-shot delegation policy: ' + id);
        }
      }
    }
    for (const role of ['complex', 'review', 'integrate']) {
      if (!Object.hasOwn(config.workers, config.roles[role]?.default)) throw new Error('Required worker role is missing: ' + role);
    }
    for (const role of Object.values(config.roles)) for (const id of [role.default, role.handoff].filter(Boolean)) {
      if (!Object.hasOwn(config.workers, id)) throw new Error('Role references an unregistered worker');
    }
    const deepseekPools = new Set(Object.values(config.models).filter(model => model.billing === 'api' && model.provider === 'deepseek').map(model => model.budgetPool));
    if (deepseekPools.size > 1) throw new Error('All DeepSeek workers must share one monthly budget pool');
    for (const [id, model] of Object.entries(config.models)) {
      if (!['api', 'subscription', 'free'].includes(model.billing)) throw new Error('Invalid billing mode: ' + id);
      if (model.billing === 'api' && !config.budgetPools[model.budgetPool]) throw new Error('Missing shared budget pool');
      if (/key|token|password|secret/i.test(Object.keys(model).filter(x => x !== 'authRef').join(' '))) throw new Error('Model config must reference credentials, not contain them');
    }
  }
  worker(id) {
    if (!Object.hasOwn(this.config.workers, id)) throw new Error('Unknown worker: ' + id);
    const worker = this.config.workers[id];
    if (!worker) throw new Error('Unknown worker: ' + id);
    const harness = this.config.harnesses[worker.harness];
    if (!harness.enabled) throw new Error('Harness is disabled: ' + worker.harness);
    return { id, ...worker, harness: structuredClone(harness), harnessId: worker.harness,
      model: structuredClone(this.config.models[worker.modelProfile]) };
  }
  route(role = 'complex') {
    const id = this.config.roles[role]?.default;
    if (!id) throw new Error('Role is not registered: ' + role);
    return id;
  }
  async adapter(worker) {
    const file = fs.realpathSync(path.resolve(this.home, worker.harness.module));
    const allowedRoot = fs.realpathSync(path.join(this.home, 'adapters'));
    const relative = path.relative(allowedRoot, file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Adapter module must be explicitly registered under adapters/');
    const key = file + ':' + crypto.createHash('sha256').update(JSON.stringify(worker.harness)).digest('hex');
    if (!this.adapters.has(key)) {
      const module = await import(pathToFileURL(file).href);
      this.adapters.set(key, checkAdapter(await module.createAdapter(worker.harness)));
    }
    return this.adapters.get(key);
  }
  // Re-resolved on every job start so an updated worker CLI is picked up
  // without restarting the daemon or editing harnesses.json. worker.harness
  // keeps the configured values (profile fingerprints stay stable); the adapter
  // receives the resolved executable and installed version.
  runtimeFor(worker) {
    const runtime = worker.harness.runtime;
    if (!runtime?.executable || runtime.executable === 'auto') return { harness: worker.harness, resolution: null };
    const resolution = this.resolveRuntime(worker.harness);
    if (!resolution?.ok) return { harness: worker.harness, resolution: resolution ?? null };
    const harness = { ...worker.harness, installedVersion: resolution.version,
      runtime: { ...runtime, executable: resolution.executable, prefixArgs: resolution.prefixArgs } };
    return { harness, resolution };
  }
  async resolve(id) {
    const worker = this.worker(id);
    const { harness, resolution } = this.runtimeFor(worker);
    const adapter = await this.adapter({ ...worker, harness });
    const probe = await adapter.probe(harness);
    checkProbe(probe, worker.model.billing === 'api');
    worker.runtimeResolution = { executable: probe.executable ?? harness.runtime?.executable ?? null, version: probe.version ?? resolution?.version ?? null,
      source: resolution?.source ?? 'configured', changed: Boolean(resolution?.changed),
      ...(probe.versionWarning ? { pinnedVersion: probe.pinnedVersion, versionWarning: probe.versionWarning } : {}) };
    return { worker, adapter, probe };
  }
  async doctor() {
    const results = [];
    for (const id of Object.keys(this.config.workers)) {
      try { const { probe, worker } = await this.resolve(id); results.push({ id, ok: true, harness: worker.harnessId, ...probe, runtime: worker.runtimeResolution }); }
      catch (error) { results.push({ id, ok: false, reason: error.message }); }
    }
    return results;
  }
}
export function loadRegistry(home) {
  const file = path.join(home, 'harnesses.json');
  return fs.existsSync(file) ? new Registry(home, readJsonFile(file)) : null;
}
