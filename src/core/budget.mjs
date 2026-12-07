import crypto from 'node:crypto';
import { JsonStore } from './store.mjs';

const TOKYO_PERIOD_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit' });

export class BudgetLedger {
  constructor(file, pools, { now = () => Date.now(), mode = 'strict' } = {}) {
    if (!['observe', 'strict'].includes(mode)) throw new Error('Budget mode must be observe or strict');
    this.store = new JsonStore(file, { version: 1, reservations: [] }); this.pools = pools; this.now = now; this.mode = mode;
    let changed = false;
    for (const entry of this.store.value.reservations) {
      if (entry.state === 'reserved') { entry.state = 'uncertain'; changed = true; }
    }
    if (changed || !this.store.existed) this.store.save();
    for (const pool of Object.values(pools)) {
      if (pool.currency !== 'USD' || !(Number.isFinite(pool.amount) && pool.amount > 0) || pool.autoTopUp !== false || pool.timezone !== 'Asia/Tokyo') {
        throw new Error('Budget must be shared USD > 0, Asia/Tokyo, without automatic top-up');
      }
    }
  }
  period() {
    const parts = TOKYO_PERIOD_FMT.formatToParts(this.now());
    return parts.find(p => p.type === 'year').value + '-' + parts.find(p => p.type === 'month').value;
  }
  status(poolId) {
    const pool = this.pools[poolId]; if (!pool) throw new Error('Unknown budget pool');
    const currentPeriod = this.period();
    let spent = 0, overdraft = 0, uncertain = 0;
    for (const entry of this.store.value.reservations) {
      if (entry.pool !== poolId) continue;
      if (entry.state === 'uncertain') uncertain++;
      if (entry.period !== currentPeriod) continue;
      spent += entry.state === 'settled' ? entry.actual : Math.max(entry.maximum, entry.actual ?? 0);
      if (entry.overdraft) overdraft++;
    }
    return { pool: poolId, period: currentPeriod, limit: pool.amount, chargedOrReserved: spent, mode: this.mode,
      remaining: Math.max(0, pool.amount - spent), overdraft, uncertain };
  }
  reserve(pool, jobId, maximum, metadata = {}) {
    if (!Number.isFinite(maximum) || maximum <= 0) throw new Error('Invalid API budget reservation');
    const status = this.status(pool);
    const overBudget = status.uncertain > 0 || maximum > status.remaining;
    // observe: keep recording, but do not gate the already registered free or
    // account-based routes on a per-run budget confirmation. strict restores
    // the previous stop-before-billing behaviour.
    if (overBudget && this.mode !== 'observe') {
      if (status.uncertain) throw new Error('Uncertain API usage must be reconciled before further billing');
      throw new Error('Monthly API budget exhausted');
    }
    const entry = { id: crypto.randomUUID(), pool, jobId, period: this.period(), at: this.now(), maximum, state: 'reserved',
      ...(overBudget ? { overdraft: true, overdraftReason: status.uncertain ? 'uncertain-usage' : 'monthly-limit' } : {}),
      ...(metadata.provider ? { provider: metadata.provider, model: metadata.model } : {}),
      ...(metadata.rates ? { pricing: { currency: 'USD', inputPerMillion: metadata.rates.input, outputPerMillion: metadata.rates.output,
        source: 'conservative-peak-rate-estimate' } } : {}) };
    this.store.value.reservations.push(entry); this.store.save(); return entry.id;
  }
  settle(id, usage, rates) {
    const entry = this.store.value.reservations.find(x => x.id === id);
    if (!entry || entry.state !== 'reserved') return entry?.state ?? 'unknown';
    const input = usage?.prompt_tokens ?? (usage?.input_tokens === undefined ? undefined :
      usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0));
    const output = usage?.completion_tokens ?? usage?.output_tokens;
    if (!Number.isInteger(input) || input < 0 || !Number.isInteger(output) || output < 0) { this.uncertain(id); return 'uncertain'; }
    const actual = Math.ceil((input * rates.input + output * rates.output) * 1e6) / 1e12;
    entry.actual = actual; entry.providerReportedCost = null; entry.costSource = 'conservative-token-rate-estimate';
    entry.usage = { input, output, cacheReadInput: usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens ?? 0,
      cacheCreatedInput: usage.cache_creation_input_tokens ?? 0, source: 'provider-reported' };
    entry.state = actual > entry.maximum ? 'uncertain' : 'settled'; this.store.save(); return entry.state;
  }
  uncertain(id) {
    const entry = this.store.value.reservations.find(x => x.id === id);
    if (entry?.state === 'reserved') { entry.state = 'uncertain'; this.store.save(); }
  }
}
