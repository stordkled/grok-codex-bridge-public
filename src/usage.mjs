import fs from 'node:fs';
import { appendLog, logPaths, readLogLines, DEFAULT_LOG_MAX_BYTES, DEFAULT_LOG_KEEP } from './maintenance.mjs';

// Copy only finite numbers the adapter actually reported. Missing fields stay null.
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const num = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const usage = {
    inputTokens: num(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens),
    outputTokens: num(raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens),
    cachedTokens: num(raw.cachedTokens ?? raw.cache_read_input_tokens ?? raw.cache_read ?? raw.cached_tokens),
    cost: num(raw.cost ?? raw.total_cost_usd ?? raw.cost_usd)
  };
  if (usage.inputTokens == null && usage.outputTokens == null && usage.cachedTokens == null && usage.cost == null) return null;
  return usage;
}

export function mergeUsage(current, next) {
  const left = current ?? { inputTokens: null, outputTokens: null, cachedTokens: null, cost: null };
  const right = normalizeUsage(next);
  if (!right) return left;
  const pick = key => right[key] == null ? left[key] : right[key];
  return { inputTokens: pick('inputTokens'), outputTokens: pick('outputTokens'), cachedTokens: pick('cachedTokens'), cost: pick('cost') };
}

export function modelId(model) {
  if (typeof model === 'string' && model) return model.slice(0, 120);
  if (model && typeof model.model === 'string' && model.model) return model.model.slice(0, 120);
  return null;
}

const empty = () => ({ attempts: 0, wallMs: 0, inputTokens: null, outputTokens: null, cachedTokens: null, cost: null, unknownTokens: 0 });

function addNum(total, value) {
  if (value == null) return total;
  return (total ?? 0) + value;
}

export function summarizeAttempts(rows) {
  const summary = empty();
  for (const row of rows) {
    summary.attempts++;
    summary.wallMs += Number.isFinite(row.wallMs) ? row.wallMs : 0;
    summary.inputTokens = addNum(summary.inputTokens, row.inputTokens);
    summary.outputTokens = addNum(summary.outputTokens, row.outputTokens);
    summary.cachedTokens = addNum(summary.cachedTokens, row.cachedTokens);
    summary.cost = addNum(summary.cost, row.cost);
    if (row.inputTokens == null && row.outputTokens == null) summary.unknownTokens++;
  }
  return summary;
}

export class UsageLog {
  constructor(file, { maxBytes = DEFAULT_LOG_MAX_BYTES, keep = DEFAULT_LOG_KEEP } = {}) {
    this.file = file; this.maxBytes = maxBytes; this.keep = keep;
    this._cacheKey = null;
    this._cacheRows = null;
    this._cacheSummaries = null;
  }
  _statKey() {
    const parts = [];
    for (const name of logPaths(this.file, this.keep)) {
      try {
        const stat = fs.statSync(name);
        parts.push(name + ':' + stat.size + ':' + stat.mtimeMs);
      } catch {
        parts.push(name + ':0');
      }
    }
    return parts.join('|');
  }
  _invalidate() {
    this._cacheKey = null;
    this._cacheRows = null;
    this._cacheSummaries = null;
  }
  append(record) {
    const row = {
      at: record.at, planId: record.planId, project: record.project, taskId: record.taskId ?? null,
      attemptId: record.attemptId ?? null, harness: record.harness ?? null, model: record.model ?? null,
      wallMs: Number.isFinite(record.wallMs) ? record.wallMs : null,
      inputTokens: record.inputTokens ?? null, outputTokens: record.outputTokens ?? null,
      cachedTokens: record.cachedTokens ?? null, cost: record.cost ?? null
    };
    appendLog(this.file, JSON.stringify(row), { maxBytes: this.maxBytes, keep: this.keep });
    this._invalidate();
    return row;
  }
  read() {
    const key = this._statKey();
    if (this._cacheKey === key && this._cacheRows) return this._cacheRows;
    const rows = [];
    for (const line of readLogLines(this.file, this.keep)) {
      try { rows.push(JSON.parse(line)); } catch { /* a torn final line is skipped */ }
    }
    this._cacheKey = key;
    this._cacheRows = rows;
    this._cacheSummaries = null;
    return rows;
  }
  summarizeAll() {
    const rows = this.read();
    if (this._cacheSummaries) return this._cacheSummaries;
    const grouped = new Map();
    for (const row of rows) {
      let bucket = grouped.get(row.planId);
      if (!bucket) { bucket = []; grouped.set(row.planId, bucket); }
      bucket.push(row);
    }
    const map = new Map();
    for (const [planId, items] of grouped) map.set(planId, summarizeAttempts(items));
    this._cacheSummaries = map;
    return map;
  }
  summarize(planId) {
    const found = this.summarizeAll().get(planId);
    return found ? { ...found } : empty();
  }
  report({ since, project } = {}) {
    let sinceMs = null;
    if (since !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(since))) throw new Error('--since must be YYYY-MM-DD');
      sinceMs = Date.parse(since + 'T00:00:00.000Z');
      if (!Number.isFinite(sinceMs)) throw new Error('--since must be YYYY-MM-DD');
    }
    const rows = this.read().filter(row => (sinceMs == null || row.at >= sinceMs) && (!project || row.project === project));
    const plans = new Map();
    for (const row of rows) {
      if (!plans.has(row.planId)) plans.set(row.planId, []);
      plans.get(row.planId).push(row);
    }
    return { since: since ?? null, project: project ?? null, plans: [...plans.entries()].map(([planId, items]) => ({
      planId, project: items[0].project, ...summarizeAttempts(items) })) };
  }
}
