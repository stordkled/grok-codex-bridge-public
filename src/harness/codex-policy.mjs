// Per-process overrides; never modify the owner's Codex configuration.
// Bridge owns scheduling and goals. Workers cannot create nested agents or
// start other chats via inherited application connectors.
export function codexWorkerArgs(prefix = []) {
  return [...prefix, ...['multi_agent', 'multi_agent_v2', 'goals', 'apps', 'plugins', 'remote_plugin', 'hooks']
    .flatMap(feature => ['--disable', feature]), '-c', 'mcp_servers={}', 'app-server', '--listen', 'stdio://'];
}
