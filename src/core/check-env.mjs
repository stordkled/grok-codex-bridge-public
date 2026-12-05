import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workerEnvironment } from '../harness/contracts.mjs';

// Values that look like credentials are rejected at config load. The message
// names the variable, never the value. Empty-file overrides are created later
// and are never read back.
function secretLike(value) {
  return /(?:^|[^A-Za-z0-9])(?:sk|xai)-[A-Za-z0-9_-]{8,}/.test(value) ||
    /Bearer\s+\S/i.test(value) ||
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\./.test(value) ||
    /(?:api[_-]?key|secret|password)\s*[:=]/i.test(value);
}

export function normalizeCheckEnv(input, projectName) {
  if (input == null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error(projectName + ': checkEnv must be an object');
  const wrapped = input.vars && typeof input.vars === 'object' && !Array.isArray(input.vars);
  const source = wrapped ? input.vars : input;
  const vars = {};
  for (const [key, value] of Object.entries(source)) {
    if (wrapped && (key === 'isolate' || key === 'vars')) continue;
    if (!wrapped && (key === 'isolate' || key === 'vars')) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) throw new Error(projectName + ': invalid checkEnv name');
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 && value.emptyFile === true) {
      vars[key] = { emptyFile: true };
    } else if (typeof value === 'string') {
      if (!value || value.length > 1024 || /[\r\n\0]/.test(value) || secretLike(value)) {
        throw new Error(projectName + ': checkEnv ' + key + ' must be a short literal or { "emptyFile": true }');
      }
      vars[key] = value;
    } else throw new Error(projectName + ': checkEnv ' + key + ' must be a short literal or { "emptyFile": true }');
  }
  if (!Object.keys(vars).length) throw new Error(projectName + ': checkEnv must name at least one variable');
  return { vars };
}

// Build a process environment for one check run. Callers must pass it only to
// that spawn and must call cleanup. This never assigns process.env.
export function openCheckEnvironment(spec) {
  const vars = spec?.vars && typeof spec.vars === 'object' && !Array.isArray(spec.vars) ? spec.vars
    : (spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : null);
  if (!vars || !Object.keys(vars).filter(key => key !== 'isolate' && key !== 'vars').length) return { env: null, cleanup() {} };
  const env = workerEnvironment({ GIT_TERMINAL_PROMPT: '0' });
  const files = [];
  for (const [key, value] of Object.entries(vars)) {
    if (key === 'isolate' || key === 'vars') continue;
    if (value && typeof value === 'object' && value.emptyFile === true) {
      const file = path.join(os.tmpdir(), 'bridge-check-env-' + crypto.randomBytes(8).toString('hex'));
      fs.writeFileSync(file, '', { mode: 0o600 });
      env[key] = file;
      files.push(file);
    } else if (typeof value === 'string') env[key] = value;
  }
  return {
    env,
    cleanup() {
      for (const file of files) { try { fs.rmSync(file, { force: true }); } catch { /* already removed */ } }
    }
  };
}
