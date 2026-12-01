import { createApp } from './app.js';
import { config } from './config.js';
import { migrate } from './migrate.js';

await migrate(config.db, { log: console.log });
const app = await createApp();
app.listen(config.port, () => console.log(`WealthCortex API listening on http://localhost:${config.port}`));
