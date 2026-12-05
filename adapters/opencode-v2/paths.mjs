import fs from 'node:fs';
import path from 'node:path';

// V2 2.0.32 permissions do not reliably canonicalize a junction mutation.
// This file-only profile cannot create links or launch a shell. Reject an
// existing link before exposing its workspace to the harness.
export function verifyWorkspacePaths(root) {
  root = fs.realpathSync(root); let entries = 0;
  const visit = directory => {
    for (const name of fs.readdirSync(directory)) {
      if (++entries > 20000) throw new Error('OpenCode workspace path inspection limit exceeded');
      if (['.git', 'node_modules', '.bridge', '.venv'].includes(name)) continue;
      const file = path.join(directory, name), stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error('OpenCode workspace contains a symlink or junction; file-only isolation cannot be verified');
      if (stat.isDirectory()) visit(file);
    }
  };
  visit(root);
}
