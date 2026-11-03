import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createApp } from './app.ts';
import { closeStaleShifts } from './attendance.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createCtx } from './context.ts';
import { openDb, run } from './db.ts';
import { runRetention } from './selfies.ts';

function main() {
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
  fs.mkdirSync(config.selfieDir, { recursive: true, mode: 0o700 });
  const db = openDb(config.dbFile);
  const ctx = createCtx(config, db);
  const app = createApp(ctx);

  const server =
    config.tlsCertFile && config.tlsKeyFile
      ? https.createServer({ cert: fs.readFileSync(config.tlsCertFile), key: fs.readFileSync(config.tlsKeyFile) }, app)
      : http.createServer(app);

  server.listen(config.port, config.host, () => {
    console.log(`Hadir listening on ${config.host}:${config.port} (${config.env}); public origin ${config.appOrigin}`);
    const superAdmins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'super_admin'").get() as { n: number };
    if (!superAdmins.n) console.log('No Super Admin exists yet. Create one with: npm run create-superadmin');
  });

  // Background jobs: missed clock-outs, scan-session expiry, selfie retention, data minimisation.
  const jobs = () => {
    try {
      const now = ctx.now();
      closeStaleShifts(ctx, null);
      run(db, "UPDATE scan_sessions SET status = 'expired' WHERE status = 'awaiting_selfie' AND expires_at < ?", now);
      run(db, 'DELETE FROM scan_failures WHERE created_at < ?', now - 30 * 86400_000);
      run(db, 'DELETE FROM qr_tokens WHERE expires_at < ? AND id NOT IN (SELECT qr_token_id FROM scan_sessions)', now - 3600_000);
      run(db, 'DELETE FROM sessions WHERE (revoked_at IS NOT NULL OR expires_at < ?) AND created_at < ? AND id NOT IN (SELECT auth_session_id FROM scan_sessions)', now, now - 90 * 86400_000);
      runRetention(ctx);
    } catch (e) {
      console.error('[jobs]', e);
    }
  };
  jobs();
  const timer = setInterval(jobs, 10 * 60_000);

  const shutdown = () => {
    clearInterval(timer);
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
