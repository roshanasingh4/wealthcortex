import { createApp } from './app.js';
import { checkConfig, config } from './config.js';
import { migrate } from './migrate.js';

// Refuse to start with an unsafe configuration (see docs/security.md) before touching the database.
try {
  for (const warning of checkConfig()) console.warn(`[security] ${warning}`);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

await migrate(config.db, { log: console.log });
const app = await createApp();
const onListening = () => console.log(`WealthCortex API listening on http://${config.host || 'localhost'}:${config.port}`);
const server = config.host ? app.listen(config.port, config.host, onListening) : app.listen(config.port, onListening);
// Slow or stalled clients must not hold connections open for ever.
server.requestTimeout = config.requestTimeoutMs;
server.headersTimeout = Math.min(60000, config.requestTimeoutMs);
server.keepAliveTimeout = 65000;
