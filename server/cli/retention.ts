import { loadConfig } from '../config.ts';
import { createCtx } from '../context.ts';
import { openDb } from '../db.ts';
import { runRetention } from '../selfies.ts';

// Runs selfie retention once (also runs automatically every 10 minutes while the server is up).
const config = loadConfig();
const ctx = createCtx(config, openDb(config.dbFile));
console.log(runRetention(ctx));
