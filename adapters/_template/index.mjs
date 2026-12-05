import { API_VERSION } from '../../src/harness/contracts.mjs';

// Copy this directory, implement these two methods, and register its path in harnesses.json.
// Keep product-specific CLI/SDK behavior here, not in the Coordinator.
export function createAdapter(config) {
  return {
    apiVersion: API_VERSION, id: 'replace-with-adapter-id', adapterVersion: '1.0.0',
    async probe() {
      return { ok: false, reason: 'Adapter template has not been implemented', capabilities: {
        turnCompletion: 'unknown', stopOwnedJob: 'unknown', modelSelection: 'unknown', meteredGateway: 'unknown'
      } };
    },
    async open(context) {
      throw new Error('Implement a session with handle, startTurn, events, cancel and close; prove shutdown before releasing its lease');
    }
  };
}
