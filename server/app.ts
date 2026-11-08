import express from 'express';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminRoutes } from './admin.ts';
import { authRoutes } from './auth.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { safeEqual } from './crypto.ts';
import { deviceAdminRoutes, deviceRoutes } from './devicekeys.ts';
import { csrfGuard, devCors, errorHandler, noStore, securityHeaders, sessionLoader } from './http.ts';
import { runJobs } from './jobs.ts';
import { meRoutes } from './me.ts';
import { displayRoutes } from './qr.ts';
import { scanRoutes } from './scan.ts';
import { superRoutes } from './superadmin.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const require = createRequire(import.meta.url);

export function createApp(ctx: Ctx): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', ctx.config.trustProxy);
  app.use(securityHeaders(ctx));

  const api = express.Router();
  api.use(devCors(ctx));
  api.use(noStore);
  // The raw bytes are kept so device signatures can cover the exact body that was sent.
  api.use(express.json({ limit: '64kb', type: 'application/json', verify: (req, _res, buf) => ((req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf)) }));
  api.use(sessionLoader(ctx));
  api.use(csrfGuard(ctx));
  // Generous global ceiling per client; tighter per-endpoint limits live in the routes.
  api.use(async (req, _res, next) => {
    await ctx.limiter.enforce(`api:${req.ip}`, 600, 60_000);
    next();
  });
  api.get('/health', (_req, res) => res.json({ ok: true }));
  // Vercel Cron: daily housekeeping, authorised by the CRON_SECRET bearer token Vercel sends.
  api.get('/cron/jobs', async (req, res) => {
    const sent = String(req.headers.authorization ?? '');
    if (!ctx.config.cronSecret || !safeEqual(sent, `Bearer ${ctx.config.cronSecret}`)) throw new HttpError(401, 'unauthenticated', 'Not allowed.');
    res.json(await runJobs(ctx));
  });
  api.use(authRoutes(ctx));
  api.use(displayRoutes(ctx));
  api.use(deviceRoutes(ctx));
  api.use(deviceAdminRoutes(ctx));
  api.use(scanRoutes(ctx));
  api.use(meRoutes(ctx));
  api.use(adminRoutes(ctx));
  api.use(superRoutes(ctx));
  api.use(() => {
    throw new HttpError(404, 'not_found', 'Not found.');
  });
  app.use('/api', api);

  app.get('/vendor/jsQR.js', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(require.resolve('jsqr/dist/jsQR.js'));
  });
  app.use(express.static(publicDir, { index: false, maxAge: ctx.config.env === 'production' ? '1h' : 0 }));
  app.get('/display', (_req, res) => res.sendFile(path.join(publicDir, 'display.html')));
  app.get(['/', '/login', '/app', '/app/*rest', '/admin', '/admin/*rest'], (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(publicDir, 'index.html'));
  });
  app.use(errorHandler(ctx));
  return app;
}
