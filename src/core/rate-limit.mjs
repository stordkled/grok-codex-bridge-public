// Provider usage limits are detected from harness text. Only the limit type
// and a reset timestamp are kept; raw output is not stored on the plan.
const LIMITED = /rate[\s_-]*limit|usage limit|too many requests|\b429\b|five[\s_-]*hours?|5[\s_-]*hours?/i;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/;

export function parseRateLimit(text, now = Date.now()) {
  const raw = String(text ?? '');
  if (!LIMITED.test(raw)) return null;
  let resetAt = null;
  const iso = raw.match(ISO);
  if (iso) {
    const parsed = Date.parse(iso[0]);
    if (Number.isFinite(parsed)) resetAt = parsed;
  }
  if (resetAt == null) {
    const unix = raw.match(/resets?\s*(?:at|@)?["'\s:=]+(\d{10,13})\b/i);
    if (unix) {
      const value = Number(unix[1]);
      if (Number.isFinite(value)) resetAt = value < 1e12 ? value * 1000 : value;
    }
  }
  if (resetAt == null) {
    const relative = raw.match(/(?:try again|retry|resets?)\s+in\s+(\d{1,6})\s*(seconds?|minutes?|hours?)/i);
    if (relative) {
      const amount = Number(relative[1]);
      const unit = relative[2].toLowerCase();
      const scale = unit.startsWith('h') ? 3600000 : unit.startsWith('m') ? 60000 : 1000;
      resetAt = now + amount * scale;
    }
  }
  const type = /five[\s_-]*hours?|5[\s_-]*hours?/i.test(raw) ? 'five_hour'
    : /hour/i.test(raw) ? 'hourly' : 'provider';
  return { limited: true, type, resetAt };
}

export function publicRateLimit(rate) {
  if (!rate || typeof rate !== 'object') return null;
  const parsed = rate.limited || rate.resetAt || rate.type ? rate : null;
  if (!parsed) return null;
  const type = String(parsed.type ?? 'provider').replace(/[^\w.-]/g, '').slice(0, 40) || 'provider';
  const resetAt = Number.isFinite(parsed.resetAt) ? parsed.resetAt : null;
  return { limited: true, type, resetAt, recheckOnly: Boolean(parsed.recheckOnly) };
}
