import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { loadConfig, scrubMigrationUrl, type Config } from './config.ts';
import { createContext } from './context.ts';
import { createPool } from './db.ts';
import { createLogger } from './logger.ts';
import { attachRealtime } from './realtime/index.ts';
import { startSweeper } from './sweeper.ts';

scrubMigrationUrl(process.env); // first, before any other code can read it (CR-1)
const logger = createLogger();

function configOrExit(): Config {
  try {
    return loadConfig(process.env);
  } catch (err) {
    logger.fatal((err as Error).message);
    process.exit(1);
  }
}

const config = configOrExit();
const pool = createPool(config.databaseUrl, logger);
const ctx = createContext(config, pool, logger);
// Built layout: dist/server/index.js next to dist/web. In development Vite serves the web app.
const webRoot = fileURLToPath(new URL('../web', import.meta.url));
const server = createServer(createApp(ctx, config.isProduction ? webRoot : undefined));
const io = attachRealtime(server, ctx);
const stopSweeper = startSweeper(ctx);

server.listen(config.port, () => logger.info({ port: config.port }, 'listening'));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    stopSweeper();
    void io.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  });
}
