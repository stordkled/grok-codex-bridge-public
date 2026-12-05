import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_ARCHIVE_AFTER_DAYS = 7;
export const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_LOG_KEEP = 5;
export const DAY_MS = 24 * 60 * 60 * 1000;

export function parseAge(text, fallbackMs) {
  if (text == null || text === '') return fallbackMs;
  const match = String(text).trim().match(/^(\d+)([dh])$/);
  if (!match) throw new Error('--older-than must look like 7d or 24h');
  const amount = Number(match[1]);
  return amount * (match[2] === 'd' ? DAY_MS : 60 * 60 * 1000);
}

export function logPaths(file, keep = DEFAULT_LOG_KEEP) {
  const paths = [];
  for (let index = keep; index >= 1; index--) paths.push(file + '.' + index);
  paths.push(file);
  return paths;
}

export function readLogLines(file, keep = DEFAULT_LOG_KEEP) {
  const lines = [];
  for (const name of logPaths(file, keep)) {
    if (!fs.existsSync(name)) continue;
    for (const line of fs.readFileSync(name, 'utf8').split(/\n/)) if (line) lines.push(line);
  }
  return lines;
}

export function rotateLog(file, keep = DEFAULT_LOG_KEEP) {
  const oldest = file + '.' + keep;
  if (fs.existsSync(oldest)) fs.rmSync(oldest, { force: true });
  for (let index = keep - 1; index >= 1; index--) {
    const source = file + '.' + index;
    if (fs.existsSync(source)) fs.renameSync(source, file + '.' + (index + 1));
  }
  if (fs.existsSync(file)) fs.renameSync(file, file + '.1');
}

export function appendLog(file, line, { maxBytes = DEFAULT_LOG_MAX_BYTES, keep = DEFAULT_LOG_KEEP } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  if (size >= maxBytes) rotateLog(file, keep);
  fs.appendFileSync(file, line.endsWith('\n') ? line : line + '\n', { mode: 0o600 });
}

const terminalPlan = goal => goal?.status === 'completed' || goal?.status === 'cancelled';

export function archivedIds(dir) {
  const ids = new Set();
  if (!fs.existsSync(dir)) return ids;
  for (const name of fs.readdirSync(dir)) {
    if (!/^plans-\d{4}-\d{2}\.jsonl$/.test(name)) continue;
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split(/\n/)) {
      if (!line) continue;
      try { const row = JSON.parse(line); if (row?.id) ids.add(row.id); } catch { /* torn line */ }
    }
  }
  return ids;
}

export function findArchivedPlan(dir, id) {
  if (!id || !fs.existsSync(dir)) return null;
  for (const name of fs.readdirSync(dir)) {
    if (!/^plans-\d{4}-\d{2}\.jsonl$/.test(name)) continue;
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split(/\n/)) {
      if (!line) continue;
      try { const row = JSON.parse(line); if (row?.id === id) return { ...row, archived: true }; } catch { /* torn line */ }
    }
  }
  return null;
}

function monthName(at) {
  const date = new Date(at);
  return date.getUTCFullYear() + '-' + String(date.getUTCMonth() + 1).padStart(2, '0');
}

function writePlans(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
  try { fs.renameSync(tmp, file); }
  catch {
    fs.rmSync(file, { force: true });
    fs.renameSync(tmp, file);
  }
}

export function selectArchivable(goals, { now = Date.now(), olderThanMs, already = new Set() } = {}) {
  const move = [], keep = [], append = [];
  for (const goal of goals ?? []) {
    const at = Number(goal?.updatedAt ?? goal?.createdAt);
    if (terminalPlan(goal) && Number.isFinite(at) && now - at >= olderThanMs) {
      move.push(goal);
      if (!already.has(goal.id)) append.push(goal);
    } else keep.push(goal);
  }
  return { move, keep, append };
}

export function appendArchive(dir, plans) {
  fs.mkdirSync(dir, { recursive: true });
  const groups = new Map();
  for (const plan of plans) {
    const at = Number(plan.updatedAt ?? plan.createdAt ?? Date.now());
    const name = monthName(at);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(plan);
  }
  for (const [name, rows] of groups) {
    const file = path.join(dir, 'plans-' + name + '.jsonl');
    fs.appendFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
  }
}

export function archivePlansFile({ file, now = Date.now(), olderThanMs = DEFAULT_ARCHIVE_AFTER_DAYS * DAY_MS, dryRun = false } = {}) {
  const dir = path.join(path.dirname(file), 'archive');
  const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: 1, goals: [] };
  const goals = Array.isArray(raw.goals) ? raw.goals : [];
  const already = archivedIds(dir);
  const { move, append } = selectArchivable(goals, { now, olderThanMs, already });
  const summary = { dryRun: Boolean(dryRun), archived: move.length, appended: append.length, kept: goals.length - move.length, ids: move.map(goal => goal.id) };
  if (dryRun || !move.length) return summary;
  appendArchive(dir, append);
  const confirmed = archivedIds(dir);
  const remove = new Set(move.filter(goal => confirmed.has(goal.id)).map(goal => goal.id));
  writePlans(file, { ...raw, goals: goals.filter(goal => !remove.has(goal.id)) });
  summary.archived = remove.size;
  summary.ids = [...remove];
  return summary;
}
