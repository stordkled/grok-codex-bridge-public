import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CodexRpc } from '../../src/protocol.mjs';
import { API_VERSION, EventQueue, workerEnvironment, safeError } from '../../src/harness/contracts.mjs';
import { normalizeUsage } from '../../src/usage.mjs';
import { probeBinary } from '../../src/harness/process.mjs';
import { codexWorkerArgs } from '../../src/harness/codex-policy.mjs';

export function createAdapter(config, { rpcFactory = options => new CodexRpc(options) } = {}) {
  return {
    apiVersion: API_VERSION, id: 'codex-app-server', adapterVersion: '1.0.0',
    probe: () => probeBinary(config, { turnCompletion: 'supported', stopOwnedJob: 'supported', modelSelection: 'supported',
      sessionContinue: 'supported', historyRead: 'supported', meteredGateway: 'unsupported', cancelScope: 'runtime',
      hostRuntimeAccess: 'unsupported' }),
    async open(context) {
      if (context.runtimeAccess) throw new Error('Codex cannot use owner-granted runtime access; route this project to a harness that enforces it');
      if (context.model.billing !== 'subscription') throw new Error('Codex adapter requires the existing ChatGPT subscription');
      const runtimeHome = path.join(context.home, '.bridge', 'runtimes', context.attemptId, 'codex');
      fs.mkdirSync(runtimeHome, { recursive: true });
      const gitConfig = path.join(runtimeHome, 'gitconfig');
      const gitRoot = context.cwd.replace(/\\/g, '/').replace(/"/g, '\\"');
      fs.writeFileSync(gitConfig, '[safe]\n    directory = "' + gitRoot + '"\n', { mode: 0o600 });
      const rpc = rpcFactory({ executable: config.runtime.executable, cwd: context.cwd, spawnToken: context.spawnToken,
        args: codexWorkerArgs(config.runtime.prefixArgs), env: workerEnvironment({
          GIT_CONFIG_GLOBAL: gitConfig }) });
      const queue = new EventQueue(context);
      let threadId, remoteTurn, currentTurn, finished = true, closing = false;
      rpc.on('fault', error => { if (!closing) queue.push('connection.lost', { reason: safeError(error) }); });
      rpc.on('request', message => {
        try {
          if (message.method.includes('requestApproval')) rpc.reply(message.id, { decision: 'cancel' });
          else rpc.respond({ id: message.id, error: { code: -32601, message: 'Human approval required' } });
        } finally { queue.push('approval.required', { method: message.method }); }
      });
      rpc.on('notification', ({ method, params }) => {
        if (params?.threadId && params.threadId !== threadId) return;
        if (finished) return;
        if (method === 'item/agentMessage/delta') queue.push('message.delta', { text: params.delta ?? '' });
        else if (method === 'item/completed' && params.item?.type === 'agentMessage') queue.push('message.final', { text: params.item.text ?? '' });
        else if (method === 'turn/completed' && (!remoteTurn || remoteTurn === params.turn.id)) {
          const usage = normalizeUsage(params.turn?.usage ?? params.usage);
          if (usage) queue.push('usage.recorded', usage);
          finished = true; queue.push('turn.finished', { status: params.turn.status === 'completed' ? 'completed' :
            params.turn.status === 'interrupted' ? 'cancelled' : 'failed', reason: params.turn.error?.message });
        }
      });
      const cleanupRuntime = () => { try { fs.rmSync(runtimeHome, { recursive: true, force: true }); } catch { /* best-effort cleanup */ } };
      try {
        await rpc.initialize();
        const account = await rpc.request('account/read', { refreshToken: false });
        if (account.account?.type !== 'chatgpt') throw new Error('ChatGPT subscription login required; paid API fallback is disabled');
        const params = { cwd: context.cwd, approvalPolicy: 'on-request', sandbox: context.readOnly ? 'read-only' : 'workspace-write',
          developerInstructions: context.instructions + '\nThe Bridge created this assigned Git worktree. A private Git trust file is supplied through GIT_CONFIG_GLOBAL: ' + gitConfig +
            '. If your shell resets that variable, set it to this file before Git inspection. This older Git requires this temporary configuration file; -c safe.directory is insufficient. Do not change the user global Git settings.' +
            '\nReview only this assigned task; other independent tasks may still be in progress.' };
        if (context.model.model) params.model = context.model.model;
        const result = await rpc.request('thread/start', params); threadId = result.thread.id;
      } catch (error) { closing = true; await rpc.close(); cleanupRuntime(); throw error; }
      return {
        handle: { adapterId: 'codex-app-server', adapterVersion: '1.0.0', harnessVersion: config.installedVersion ?? config.versionPin, sessionId: threadId,
          profileFingerprint: context.profileFingerprint,
          processId: rpc.child?.pid, executable: config.runtime.executable },
        events: () => queue,
        async startTurn(request) {
          if (!finished) throw new Error('A turn is already running');
          currentTurn = request.turnId ?? crypto.randomUUID(); queue.turnId = currentTurn; finished = false; remoteTurn = null;
          queue.push('turn.started');
          const params = { threadId, input: [{ type: 'text', text: request.text }] };
          if (request.outputSchema) params.outputSchema = request.outputSchema;
          if (context.model.effort) params.effort = context.model.effort;
          const result = await rpc.request('turn/start', params);
          remoteTurn = result.turn.id; return { turnId: currentTurn };
        },
        async cancel() {
          closing = true;
          if (remoteTurn && !finished) { try { await rpc.request('turn/interrupt', { threadId, turnId: remoteTurn }); } catch {} }
          await rpc.close(); queue.end(); cleanupRuntime(); return { stopped: true };
        },
        async close() { closing = true; await rpc.close(); queue.end(); cleanupRuntime(); }
      };
    }
  };
}
