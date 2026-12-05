import { CodexRpc, findCodex } from '../protocol.mjs';
import { readVersion } from './runtime-resolve.mjs';
// versionPin records the last verified version. A different installed version
// (an auto-update) is reported as a warning instead of stopping every job;
// set runtime.strictVersion:true to restore the hard refusal for a harness.
export function probeBinary(config, capabilities) {
  const executable = config.runtime?.executable === 'auto' ? findCodex() : config.runtime?.executable;
  if (!executable) return { ok: false, reason: 'Harness executable must be registered' };
  const pin = config.versionPin && !config.versionPin.includes('REPLACE_') ? config.versionPin : null;
  if (!pin && config.runtime?.strictVersion) return { ok: false, reason: 'Executable and exact versionPin must be registered' };
  const version = readVersion(executable, config.runtime?.prefixArgs ?? [], { stateRoot: config.runtime?.stateRoot });
  if (!version) return { ok: false, reason: 'Harness executable is unavailable', executable };
  if (pin && version !== pin) {
    if (config.runtime?.strictVersion) return { ok: false, reason: 'Harness version differs from pinned version', installedVersion: version };
    return { ok: true, version, executable, pinnedVersion: pin,
      versionWarning: 'Installed harness version differs from versionPin; continuing with the installed version', capabilities };
  }
  return { ok: true, version, executable, capabilities };
}
export class LineRpc extends CodexRpc {
  write(message) { return super.write({ jsonrpc: '2.0', ...message }); }
}
