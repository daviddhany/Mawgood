import { loadConfig } from '../config.ts';
import { createCtx } from '../context.ts';
import { openConfiguredDb } from '../db.ts';
import { runRetention } from '../selfies.ts';

// Runs selfie retention once (also runs automatically: every 10 minutes locally, daily on Vercel).
const config = loadConfig();
const ctx = createCtx(config, await openConfiguredDb(config));
console.log(await runRetention(ctx));
process.exit(0);
