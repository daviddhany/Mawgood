/**
 * Vercel entry point (Vercel runs this Express app as one function; pages and assets in public/
 * are served by Vercel's CDN). The database connection is opened on the first request and reused
 * while the instance stays warm. For local development use `npm start` (server/index.ts).
 */
import express from 'express';
import { createApp } from './server/app.ts';
import { loadConfig } from './server/config.ts';
import { createCtx } from './server/context.ts';
import { openDb } from './server/db.ts';

let inner: Promise<express.Express> | null = null;

async function build(): Promise<express.Express> {
  const config = loadConfig();
  const db = await openDb({ url: config.databaseUrl });
  return createApp(createCtx(config, db));
}

const app = express();
app.disable('x-powered-by');
app.use(async (req, res, next) => {
  try {
    const handler = await (inner ??= build());
    handler(req, res, next);
  } catch (e) {
    inner = null; // retry on the next request (e.g. the database was briefly unreachable)
    console.error('[startup]', e);
    res.status(503).json({ error: { code: 'unavailable', message: 'Hadir is starting up. Please try again in a moment.' } });
  }
});

export default app;
