// Stopping cleanly: finish the requests in flight, then close the database pool.

/**
 * Stop an HTTP server without cutting off requests that are being answered.
 *  1. `onStart()` (mark the server as not ready, stop timers);
 *  2. stop accepting connections and close idle keep-alive ones; requests in flight carry on;
 *  3. after `timeoutMs`, close whatever is still open;
 *  4. `closeResources()` (the database pool).
 * Resolves to { forced } — true when step 3 had to cut connections.
 */
export async function drain(server, { timeoutMs = 25000, onStart = () => {}, closeResources = async () => {}, log = () => {} } = {}) {
  await onStart();
  let forced = false;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      forced = true;
      log(`shutdown: requests still running after ${timeoutMs} ms, closing their connections`);
      server.closeAllConnections?.();
    }, timeoutMs);
    timer.unref?.();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
    // Keep-alive connections with no request on them would otherwise hold close() open until they time out.
    server.closeIdleConnections?.();
    // A connection that finishes its request during the drain becomes idle: sweep those too.
    const sweep = setInterval(() => server.closeIdleConnections?.(), 250);
    sweep.unref?.();
    server.once('close', () => clearInterval(sweep));
  });
  await closeResources();
  return { forced };
}

/**
 * Install SIGTERM / SIGINT handlers that drain the server once and then exit. A second signal exits at once.
 */
export function installShutdown(server, { signals = ['SIGTERM', 'SIGINT'], exit = (code) => process.exit(code), log = () => {}, ...options } = {}) {
  let stopping = false;
  const handler = (signal) => {
    if (stopping) {
      log(`shutdown: ${signal} again, exiting now`);
      return exit(1);
    }
    stopping = true;
    log(`shutdown: ${signal} received, finishing requests in flight`);
    drain(server, { ...options, log })
      .then(({ forced }) => {
        log(`shutdown: complete${forced ? ' (some connections were cut)' : ''}`);
        exit(forced ? 1 : 0);
      })
      .catch((err) => {
        log(`shutdown: failed: ${err.message}`);
        exit(1);
      });
  };
  for (const s of signals) process.on(s, handler);
  return handler;
}
