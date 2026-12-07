import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Windows PowerShell can save UTF-8 with a BOM, which JSON.parse rejects.
export function parseJsonText(text) {
  return JSON.parse(String(text).replace(/^\uFEFF/, ''));
}

export function readJsonFile(file) {
  return parseJsonText(fs.readFileSync(file, 'utf8'));
}

// Atomic JSON write with unique temp file and Windows transient-lock tolerance.
export function writeJsonAtomic(file, value, { pretty = false, backup = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  const payload = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  fs.writeFileSync(temp, payload, { mode: 0o600 });
  try {
    if (backup && fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
    let lastError;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(temp, file);
        return;
      } catch (error) {
        lastError = error;
        if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) {
          if (attempt === 4) {
            try { fs.rmSync(file, { force: true }); fs.renameSync(temp, file); return; }
            catch (finalError) { lastError = finalError; }
          }
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch { /* already moved or cleaned */ }
  }
}
