import fs from 'node:fs';
import path from 'node:path';
export class JsonStore {
  constructor(file, initial) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.value = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : initial;
  }
  save() {
    const temp = this.file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(this.value, null, 2), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }
}
export class Capacity {
  constructor(max = 5) { this.max = max; this.held = new Set(); this.listeners = new Set(); }
  acquire(id) {
    if (this.held.has(id)) throw new Error('Duplicate execution lease');
    if (this.held.size >= this.max) return false;
    this.held.add(id); return true;
  }
  recover(id) { this.held.add(id); } // Live processes must count even if persisted state exceeds today's limit.
  release(id) { if (this.held.delete(id)) for (const fn of this.listeners) queueMicrotask(fn); }
}
