// Local / self-hosted server. On Vercel, ../server.ts is the entry point instead.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createApp } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createCtx } from './context.ts';
import { closeDb, one, openDb } from './db.ts';
import { runJobs } from './jobs.ts';

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`Configuration error: ${e.message}`);
      process.exit(1);
    }
    throw e;
  }
  // DATABASE_URL -> that Postgres; otherwise a local PGlite database in DATA_DIR/pg.
  const db = await openDb(config.databaseUrl ? { url: config.databaseUrl } : { dir: config.pgliteDir });
  const ctx = createCtx(config, db);
  const app = createApp(ctx);

  const server =
    config.tlsCertFile && config.tlsKeyFile
      ? https.createServer({ cert: fs.readFileSync(config.tlsCertFile), key: fs.readFileSync(config.tlsKeyFile) }, app)
      : http.createServer(app);

  server.listen(config.port, config.host, async () => {
    console.log(`Mawgood listening on ${config.host}:${config.port} (${config.env}, ${db.kind}); public origin ${config.appOrigin}`);
    const superAdmins = await one(db, "SELECT COUNT(*) AS n FROM users WHERE role = 'super_admin'");
    if (!superAdmins?.n) console.log('No Super Admin exists yet. Create one with: npm run create-superadmin');
  });

  const jobs = () => runJobs(ctx).catch((e) => console.error('[jobs]', e));
  jobs();
  const timer = setInterval(jobs, 10 * 60_000);

  const shutdown = () => {
    clearInterval(timer);
    server.close(async () => {
      await closeDb(db);
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
