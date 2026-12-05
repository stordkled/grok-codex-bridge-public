// Minimal stand-in for `claude` used by test/claude-code.test.mjs.
import fs from 'node:fs';
const args = process.argv.slice(2);
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
if (args[0] === '--version') { console.log('fixture-claude'); process.exit(0); }
if (args[0] === 'auth') { out({ loggedIn: true, authMethod: process.env.FAKE_CLAUDE_AUTH ?? 'claude.ai', apiProvider: 'firstParty' }); process.exit(0); }
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { prompt += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync('fake-claude-args.json', JSON.stringify({ args, prompt, hasApiKey: Boolean(process.env.ANTHROPIC_API_KEY) }));
  out({ type: 'system', subtype: 'init', session_id: 's1', apiKeySource: prompt.includes('USE_API_KEY') ? 'ANTHROPIC_API_KEY' : 'none' });
  if (prompt.includes('HANG')) { setInterval(() => {}, 1000); return; }
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] }, parent_tool_use_id: null });
  if (prompt.includes('RATE_LIMIT')) {
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1793503200 } });
    out({ type: 'result', subtype: 'success', is_error: true, result: 'limit' }); return;
  }
  const schemaAt = args.indexOf('--json-schema');
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done',
    ...(schemaAt >= 0 ? { structured_output: { approved: true, commit: 'abc', issues: [] } } : {}) });
});