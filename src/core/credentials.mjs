import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
export function credentialStatus(home) {
  return { configured: Boolean(process.env.DEEPSEEK_API_KEY) || fs.existsSync(path.join(home, '.bridge', 'credentials', 'deepseek.dpapi')),
    action: path.join(home, 'Setup-DeepSeek.cmd') };
}
export async function resolveCredential(home, authRef) {
  if (authRef === 'dsh-owner-login') return (await import('../../adapters/dsh/account.mjs')).resolveAccountCredential(home);
  if (authRef !== 'deepseek-bridge-key') throw new Error('Unknown credential reference');
  if (process.env.DEEPSEEK_API_KEY?.trim()) return process.env.DEEPSEEK_API_KEY.trim();
  if (!credentialStatus(home).configured) throw new Error('DeepSeek key is not set. Run Setup-DeepSeek.cmd on this Windows user.');
  if (process.platform !== 'win32') throw new Error('Use DEEPSEEK_API_KEY on non-Windows hosts');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(home, 'scripts', 'deepseek-credential.ps1'), '-Mode', 'read'], { windowsHide: true, encoding: 'utf8', timeout: 10000 },
    (error, stdout) => error ? reject(new Error('Unable to unlock the current Windows user credential')) : resolve(stdout.trim()));
  });
}
