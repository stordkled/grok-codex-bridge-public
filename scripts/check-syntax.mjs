import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOTS = ['bin', 'src', 'adapters', 'scripts', 'test'];
const files = [];

function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(full);
  }
}

for (const root of ROOTS) walk(root);
files.sort();

let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    failed++;
    process.stderr.write(`Syntax check failed: ${file}\n${result.stderr || result.stdout || ''}`);
  }
}

if (failed > 0) {
  process.stderr.write(`Checked ${files.length} files: ${failed} failed.\n`);
  process.exit(1);
}
process.stdout.write(`Checked ${files.length} files: all passed.\n`);
