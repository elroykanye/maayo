import { performance } from 'node:perf_hooks';

const STDERR_LIMIT = 4096;

export function observeChromeStartup(browser) {
  const started = performance.now();
  let spawnObserved = false;
  let exit = null;
  let spawnError = null;
  let stderrBytes = 0;
  let tail = Buffer.alloc(0);
  let signalExit;
  const ended = new Promise(resolve => { signalExit = resolve; });
  const closed = new Promise(resolve => browser.once('close', resolve));
  browser.once('spawn', () => { spawnObserved = true; });
  browser.once('exit', (code, signal) => {
    exit = { code, signal };
    signalExit();
  });
  browser.once('error', error => {
    spawnError = { code: error.code ?? null, message: error.message };
    signalExit();
  });
  browser.stderr.on('data', data => {
    stderrBytes += data.length;
    tail = data.length >= STDERR_LIMIT
      ? Buffer.from(data.subarray(-STDERR_LIMIT))
      : Buffer.concat([tail.subarray(Math.max(0, tail.length + data.length - STDERR_LIMIT)), data]);
  });

  return {
    closed,
    snapshot: () => ({ pid: browser.pid ?? null, spawnObserved, exit, spawnError, stderrBytes,
      stderrTail: tail.toString('utf8'), stderrTruncated: stderrBytes > tail.length,
      elapsedMs: performance.now() - started }),
    async handshake(send, timeoutMs = 10000) {
      let timer;
      try {
        return await Promise.race([
          send('Browser.getVersion'),
          ended.then(() => { throw new Error('Chrome exited before Browser.getVersion response'); }),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Browser.getVersion timed out')), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
