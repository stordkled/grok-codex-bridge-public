import fs from 'node:fs';

// Windows keeps git and daemon handles on a temp directory for a short time
// after the process has exited. Retry, then warn instead of failing the test.
const options = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 };

function locked(error) {
  return error && (error.code === 'EBUSY' || error.code === 'EPERM');
}

export function removeTempDir(target) {
  if (!target) return;
  try {
    fs.rmSync(target, options);
  } catch (error) {
    if (!locked(error)) throw error;
    console.warn('Temp cleanup left ' + target + ' after retries (' + error.code + ')');
  }
}
