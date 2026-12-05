import { execFile } from 'node:child_process';
import { killTree } from '../../src/publish.mjs';

export const FREE_MODEL = 'deepseek-v4.1-flash-free';
export function assertFreeModel(catalog, id = FREE_MODEL) {
  const models = Array.isArray(catalog) ? catalog : catalog?.data;
  const model = models?.find(item => item.id === 'opencode/' + id || item.providerID === 'opencode' && (item.modelID === id || item.id === id));
  if (!model?.enabled || !Array.isArray(model.cost) || !model.cost.length || model.cost.some(cost =>
    [cost.input, cost.output, cost.cache?.read, cost.cache?.write].some(price => price !== 0))) {
    throw new Error('The registered OpenCode free model is unavailable or its current prices are not all zero');
  }
  return model;
}
export async function verifyFreeModel(config, { cwd, env, signal }) {
  const output = await new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('OpenCode free model catalog check cancelled')); return; }
    let timer, timedOut = false;
    const child = execFile(config.runtime.executable, [...(config.runtime.prefixArgs ?? []), 'api', '--standalone', 'get', '/api/model'],
      { cwd, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        clearTimeout(timer); signal?.removeEventListener('abort', aborted);
        if (error || timedOut || signal?.aborted) reject(new Error('OpenCode free model catalog check failed'));
        else resolve(stdout);
      });
    const aborted = () => killTree(child);
    signal?.addEventListener('abort', aborted, { once: true });
    timer = setTimeout(() => { timedOut = true; killTree(child); }, 60000);
  });
  let catalog;
  try { catalog = JSON.parse(output); } catch { throw new Error('OpenCode returned an invalid free model catalog'); }
  return assertFreeModel(catalog);
}
