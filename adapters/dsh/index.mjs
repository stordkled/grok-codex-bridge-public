import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LineRpc, probeBinary } from '../../src/harness/process.mjs';
import { API_VERSION, EventQueue, workerEnvironment, safeError } from '../../src/harness/contracts.mjs';
import { normalizeUsage } from '../../src/usage.mjs';

export function createAdapter(config, { rpcFactory = options => new LineRpc(options) } = {}) {
  return {
    apiVersion: API_VERSION, id: 'dsh-sdk', adapterVersion: '1.0.0',
    probe: () => probeBinary(config, { turnCompletion: 'supported', stopOwnedJob: 'supported', modelSelection: 'supported',
      sessionContinue: 'supported', historyRead: 'unsupported', meteredGateway: 'supported', cancelScope: 'runtime',
      toolPolicy: config.options?.policyVerified ? 'supported' : 'unknown',
      hostRuntimeAccess: config.options?.policyVerified ? 'supported' : 'unknown' }),
    async open(context) {
      if (!context.gateway) throw new Error('DSH requires its private metered provider gateway');
      if (!config.options?.policyVerified) throw new Error('The dedicated DSH tool policy has not been verified; automatic execution is disabled');
      const host = context.runtimeAccess ?? null;
      if (host) {
        if (context.readOnly) throw new Error('Runtime access is never granted to a read-only review session');
      }
      const runtimeHome = path.join(context.home, '.bridge', 'runtimes', context.attemptId, 'dsh');
      fs.mkdirSync(runtimeHome, { recursive: true });
      const overlay = path.join(runtimeHome, 'bridge.patch.json');
      const readyFile = path.join(runtimeHome, 'policy-ready.json'), nonce = crypto.randomUUID();
      const guardModule = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'path-guard.mjs')).href;
      fs.writeFileSync(overlay, JSON.stringify([{ id: 'llm-deepseek', config: { baseURL: context.gateway.url.replace(/\/v1$/, '') + '/anthropic',
        apiKeyEnv: 'DEEPSEEK_API_KEY', maxTokens: 65536, models: [{ id: context.model.model, name: 'DeepSeek V4.1 Flash', contextWindow: 1000000 }] } },
        ...(config.options?.patches ?? []),
        { id: 'filesystem', name: '@deepseek-ai/dsh-fs-sandbox', config: { cwd: context.cwd } },
        { id: 'sandbox-policy', config: { mode: context.readOnly ? 'read-only' : 'workspace-write', workspaceRoot: context.cwd } },
        { id: 'tool-fs', config: { read: true, readImage: false, write: !context.readOnly, edit: !context.readOnly } },
        // Host runtime shells are offered only with an owner grant; the guard
        // below still limits them to the exact registered command lines.
        { id: 'persistent-bash', disabled: !host }, { id: 'persistent-pwsh', disabled: !host },
        { id: 'tool-working-directory', disabled: true }, { id: 'session-log-deepseek', disabled: true },
        { id: 'plugin-package-inventory-deepseek', disabled: true },
        // Web fetch only (no web_search): anonymous public http(s) provider, guarded below; never in read-only/review sessions.
        { insert: [...(context.readOnly ? [] : [
          { id: 'web', name: '@deepseek-ai/dsh-web', config: { fetchProvider: 'http' } },
          { id: 'web-fetch-http', name: '@deepseek-ai/dsh-web-fetch-http' },
          { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { search: false, fetch: true } }]),
          { id: 'bridge-path-guard', name: guardModule, inject: ['tools'], config: { root: context.cwd, readOnly: Boolean(context.readOnly),
            allowWebFetch: !context.readOnly, readyFile, nonce,
            hostRuntime: host ? { root: host.root, commands: host.commands, liveRoots: host.liveRoots,
              allowLocalhost: host.allowLocalhost, localhostPorts: host.localhostPorts } : null } }] }
      ]), { mode: 0o600 });
      const rpc = rpcFactory({ executable: config.runtime.executable, spawnToken: context.spawnToken,
        args: [...(config.runtime.prefixArgs ?? []), '--profile', config.options?.profileRef ?? 'sdk-minimal', '--patch', overlay],
        cwd: context.cwd, timeoutMs: 30000, env: workerEnvironment({ DSH_HOME: runtimeHome,
          DEEPSEEK_API_KEY: context.gateway.token, DEEPSEEK_BASE_URL: context.gateway.url.replace(/\/v1$/, '') + '/anthropic', DSH_MAX_TOKENS_AS_SUCCESS: 'true' }) });
      const queue = new EventQueue(context), sessionId = 'bridge-' + crypto.randomUUID();
      let active = false, closing = false, terminalReason;
      rpc.on('fault', error => { if (!closing) queue.push('connection.lost', { reason: safeError(error) }); });
      rpc.on('request', message => {
        rpc.respond({ id: message.id, error: { code: -32601, message: 'Human input required' } }); queue.push('approval.required', { method: message.method });
      });
      rpc.on('notification', ({ method, params }) => {
        if (method === 'subagent.started') { queue.push('approval.required', { method: 'Unregistered nested agent' }); return; }
        if (method !== 'session.event' || params.sessionId !== sessionId || !active) return;
        const event = params.event;
        if (event?.type === 'assistant/message') {
          const content = event.data?.message?.content;
          if (Array.isArray(content)) queue.push('message.delta', { text: content.filter(item => item.type === 'text').map(item => item.text).join('') });
        }
        if (event?.type === 'turn/end') {
          terminalReason = event.data?.reason;
          const usage = normalizeUsage(event.data?.usage);
          if (usage) queue.push('usage.recorded', usage);
        }
      });
      const cleanupRuntime = () => { try { fs.rmSync(runtimeHome, { recursive: true, force: true }); } catch { /* best-effort cleanup */ } };
      try {
        const hello = await rpc.request('initialize', { cwd: context.cwd, provider: 'deepseek-official', model: context.model.model, maxTokens: 65536 });
        if (hello.serverInfo?.name !== 'deepseek-harness-sdk-runtime') throw new Error('Unexpected DSH SDK server identity');
        const policy = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
        if (policy.nonce !== nonce || policy.pid !== rpc.child?.pid) throw new Error('DSH workspace guard did not become active');
      } catch (error) { closing = true; await rpc.close(); cleanupRuntime(); throw error; }
      return {
        handle: { adapterId: 'dsh-sdk', adapterVersion: '1.0.0', harnessVersion: config.installedVersion ?? config.versionPin, sessionId,
          profileFingerprint: context.profileFingerprint,
          processId: rpc.child?.pid, executable: config.runtime.executable },
        events: () => queue,
        async startTurn(request) {
          if (active) throw new Error('A DSH turn is already running');
          active = true; terminalReason = null; queue.turnId = request.turnId ?? crypto.randomUUID(); queue.push('turn.started');
          rpc.timeoutMs = Number.isFinite(context.deadline) ? Math.max(1000, context.deadline - Date.now()) : 60000;
          const receipt = await rpc.request('session/prompt', { sessionId,
            contentBlocks: [{ type: 'text', text: context.instructions + '\n\n' + request.text }] });
          if (!receipt.messageId) throw new Error('DSH did not acknowledge the queued message');
          void rpc.request('session/wait', { sessionId }).then(() => {
            active = false; queue.push('turn.finished', { status: (terminalReason?.kind === 'completed' || terminalReason?.kind === 'max-tokens') ? 'completed' : 'failed',
              reason: terminalReason?.kind ?? 'No authoritative turn/end event received' });
          }).catch(error => { active = false; if (!closing) queue.push('turn.finished', { status: 'failed', reason: safeError(error) }); });
          return { turnId: queue.turnId };
        },
        async cancel() { closing = true; await rpc.close(); queue.end(); cleanupRuntime(); return { stopped: true }; },
        async close() { closing = true; await rpc.close(); queue.end(); cleanupRuntime(); }
      };
    }
  };
}
