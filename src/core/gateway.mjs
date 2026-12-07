import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { redact } from '../config.mjs';
import { authenticated } from '../control.mjs';

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_CHARS = 4 * 1024 * 1024;

// One private authenticated gateway per job; the real provider key never reaches the worker.
export class MeteredGateway extends EventEmitter {
  constructor(ledger, { providerKey, pool, jobId, model = 'deepseek-flash', upstream = 'https://api.deepseek.com',
    fetchFn = fetch, rates = { input: 0.30, output: 1.20 }, now = () => Date.now() } = {}) {
    super();
    if (!providerKey || typeof providerKey !== 'string' && typeof providerKey.headers !== 'function') {
      throw new Error('DeepSeek provider authentication is not configured on this Windows user');
    }
    if (model !== 'deepseek-flash') throw new Error('Only the authorized DeepSeek V4.1 Flash model may be billed');
    this.ledger = ledger; this.key = providerKey; this.pool = pool; this.jobId = jobId; this.model = model;
    this.upstream = upstream; this.fetch = fetchFn; this.rates = rates; this.now = now;
    this.token = 'sk-bridge-' + crypto.randomBytes(32).toString('hex'); this.controllers = new Set(); this.pending = new Set();
    this.server = http.createServer((req, res) => {
      res.on('error', () => {});
      const task = this.handle(req, res); this.pending.add(task);
      task.then(() => this.pending.delete(task), () => { this.pending.delete(task); res.destroy(); });
    });
    this.server.headersTimeout = 30000;
    this.server.requestTimeout = 300000;
  }
  async start() {
    this.server.listen(0, '127.0.0.1'); await once(this.server, 'listening');
    this.url = 'http://127.0.0.1:' + this.server.address().port + '/v1'; return this;
  }
  async handle(req, res) {
    let reservation, controller, resolvingAuthentication = false;
    const fail = (code, message) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.end(); return; }
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: redact(message) } }));
    };
    try {
      const authOk = !req.headers.origin && (
        authenticated(req.headers.authorization, 'Bearer ' + this.token) ||
        authenticated(req.headers['x-api-key'], this.token)
      );
      if (!authOk) return fail(403, 'Unauthorized gateway client');
      const messagesProtocol = req.url === '/anthropic/v1/messages';
      if (req.method !== 'POST' || !['/v1/chat/completions', '/chat/completions', '/anthropic/v1/messages'].includes(req.url)) return fail(403, 'Only metered model requests are permitted');
      const chunks = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_REQUEST_BYTES) throw new Error('Provider input exceeded bridge limit');
        chunks.push(buf);
      }
      const body = JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8'));
      if (body.model !== this.model || !Array.isArray(body.messages)) throw new Error('Unauthorized model or malformed input');
      // Do not forward harness-private session logs, plugin inventory, or attachment uploads.
      const fields = new Set(['model', 'messages', 'system', 'tools', 'tool_choice', 'stream', 'stream_options', 'max_tokens',
        'temperature', 'top_p', 'stop', 'stop_sequences', 'response_format', 'thinking', 'reasoning_effort', 'output_config', 'parallel_tool_calls']);
      for (const key of Object.keys(body)) if (!fields.has(key)) delete body[key];
      if (body.messages.some(message => Array.isArray(message.content) && message.content.some(block =>
        ['image', 'image_url', 'document', 'file'].includes(block.type)))) throw new Error('Attachment uploads are not enabled in the metered coding profile');
      // Server-side web/search tools have separate billing and are not enabled here.
      if (body.tools?.some(tool => messagesProtocol ? tool.type && tool.type !== 'custom' : tool.type !== 'function')) throw new Error('Provider-billed server tools are disabled');
      body.max_tokens = body.max_tokens ?? 65536;
      if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1) throw new Error('Invalid output limit');
      if (body.stream && !messagesProtocol) body.stream_options = { include_usage: true };
      const serialized = JSON.stringify(body);
      // UTF-8 byte count plus framing reserve is deliberately conservative for input token reservation.
      const maximum = ((Buffer.byteLength(serialized) * 4 + 8192) * this.rates.input + body.max_tokens * this.rates.output) / 1e6;
      controller = new AbortController(); this.controllers.add(controller);
      resolvingAuthentication = typeof this.key !== 'string';
      const providerHeaders = typeof this.key === 'string' ?
        (messagesProtocol ? { 'x-api-key': this.key } : { authorization: 'Bearer ' + this.key }) :
        await this.key.headers({ protocol: messagesProtocol ? 'messages' : 'chat-completions', upstream: this.upstream,
          model: this.model, signal: controller.signal });
      resolvingAuthentication = false;
      reservation = this.ledger.reserve(this.pool, this.jobId, maximum, { provider: 'deepseek', model: this.model, rates: this.rates });
      const headers = { ...providerHeaders, ...(messagesProtocol ? { 'anthropic-version': '2023-06-01',
        ...(req.headers['anthropic-beta'] ? { 'anthropic-beta': req.headers['anthropic-beta'] } : {}) } : {}) };
      const response = await this.fetch(this.upstream + (messagesProtocol ? '/anthropic/v1/messages' : '/chat/completions'), {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers },
        body: serialized, signal: controller.signal, redirect: 'error'
      });
      if (!response.ok) throw new Error('Provider request failed with HTTP ' + response.status);
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
      let buffer = '', usage, terminal = false, finalUsage = false;
      const consumeLine = raw => {
        const line = raw.trim(); if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { if (!messagesProtocol) terminal = true; return; }
        let event; try { event = JSON.parse(data); } catch { return; }
        if (event.type === 'error' || event.error) throw new Error('Provider reported a stream error; usage is uncertain');
        if (event.message?.usage) usage = { ...usage, ...event.message.usage };
        if (event.usage) usage = { ...usage, ...event.usage };
        if (messagesProtocol) {
          if (event.type === 'message_delta' && Number.isInteger(event.usage?.output_tokens)) finalUsage = true;
          if (event.type === 'message_stop') terminal = true;
        } else if (Number.isInteger(event.usage?.prompt_tokens) && Number.isInteger(event.usage?.completion_tokens)) finalUsage = true;
      };
      const decoder = new TextDecoder();
      for await (const chunk of response.body) {
        if (res.destroyed) throw new Error('Gateway client disconnected before usage was known');
        res.write(chunk);
        buffer += decoder.decode(chunk, { stream: true });
        if (body.stream) {
          let start = 0, end;
          while ((end = buffer.indexOf('\n', start)) >= 0) {
            consumeLine(buffer.slice(start, end));
            start = end + 1;
          }
          if (start > 0) buffer = buffer.slice(start);
        }
        if (buffer.length > MAX_RESPONSE_CHARS) throw new Error('Provider response exceeded parsing limit');
      }
      buffer += decoder.decode();
      if (body.stream) {
        if (buffer.trim()) consumeLine(buffer);
        if (!terminal || !finalUsage) throw new Error('Provider stream ended without final usage and completion; usage is uncertain');
      }
      if (!body.stream) { try { usage = JSON.parse(buffer).usage; } catch {} }
      if (this.ledger.settle(reservation, usage, this.rates) !== 'settled') throw new Error('Final provider usage is unavailable; billing is uncertain');
      res.end();
    } catch (error) {
      if (reservation) this.ledger.uncertain(reservation);
      fail(502, error.message);
      if (reservation || resolvingAuthentication || /Monthly API budget|Uncertain API usage/.test(error.message)) {
        this.emit('billing.blocked', { reason: redact(error.message) });
      }
    } finally { if (controller) this.controllers.delete(controller); }
  }
  async close() {
    for (const controller of this.controllers) controller.abort();
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
    await Promise.allSettled([...this.pending]); this.key = null;
  }
}
