import { randomBytes } from 'node:crypto';
import readline from 'node:readline';
import { audit } from '../audit.ts';
import { loadConfig } from '../config.ts';
import { createCtx } from '../context.ts';
import { hashPassword, newId, passwordPolicyError } from '../crypto.ts';
import { one, openConfiguredDb, run } from '../db.ts';

/**
 * Creates the first Super Admin. Whoever can reach the database (shell access, or the production
 * DATABASE_URL pulled with `vercel env pull`) is the trust anchor; there are no default credentials,
 * and the password is typed in without echo. Only the database is needed, not the encryption keys.
 *   npm run create-superadmin -- --email you@example.com --name "Your Name" --number SA-001
 * Add --additional to create another Super Admin when one already exists (emergency recovery).
 * Non-interactive use: pipe the password on stdin.
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    if (hidden && process.stdin.isTTY) {
      const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
      out._writeToOutput = (s: string) => {
        if (s.includes(question)) out.output.write(s);
        else if (s === '\r\n' || s === '\n') out.output.write(s);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden && process.stdin.isTTY) process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

// Encryption keys are irrelevant to creating an account (and production keys can't be read back
// from Vercel), so stand-ins are always used; nothing is encrypted here.
const stand = () => randomBytes(32).toString('base64');
const config = loadConfig({
  ...process.env,
  QR_SIGNING_KEY: stand(),
  SELFIE_ENCRYPTION_KEY: stand(),
  FIELD_ENCRYPTION_KEY: stand(),
  CRON_SECRET: stand(),
  VERCEL: '', // running on your PC, not inside Vercel
});
if (!config.databaseUrl && process.argv.includes('--production')) {
  console.error('No DATABASE_URL found. Run: npx vercel env pull .env.production.local --environment production');
  process.exit(1);
}
const ctx = createCtx(config, await openConfiguredDb(config));
const existing = (await one(ctx.db, "SELECT COUNT(*) AS n FROM users WHERE role = 'super_admin'"))!.n;
if (existing && !process.argv.includes('--additional')) {
  console.error('A Super Admin already exists. Use the web app to manage accounts, or pass --additional for recovery.');
  process.exit(1);
}
const email = (arg('email') ?? (await ask('Email: '))).toLowerCase();
const name = arg('name') ?? (await ask('Full name: '));
const number = arg('number') ?? (await ask('Employee number: '));
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name || !/^[A-Za-z0-9_.-]+$/.test(number)) {
  console.error('Invalid email, name or employee number.');
  process.exit(1);
}
if (await one(ctx.db, 'SELECT 1 FROM users WHERE email = ? OR employee_number = ?', email, number)) {
  console.error('An account with this email or employee number exists.');
  process.exit(1);
}
const password = await ask('Password (min 12 chars, not shown): ', true);
const policy = passwordPolicyError(password, email);
if (policy) {
  console.error(`Password rejected: ${policy}`);
  process.exit(1);
}
if (process.stdin.isTTY && (await ask('Repeat password: ', true)) !== password) {
  console.error('Passwords do not match.');
  process.exit(1);
}
const id = newId();
const now = Date.now();
await run(
  ctx.db,
  "INSERT INTO users (id, employee_number, email, full_name, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'super_admin', ?, ?, ?)",
  id,
  number,
  email,
  name,
  await hashPassword(password, config.scryptN),
  now,
  now,
);
await audit(ctx, { id: null, role: 'cli' }, 'user.created_superadmin_cli', { type: 'user', id }, { email, additional: !!existing });
console.log(`Super Admin ${email} created. Sign in and you will be asked to set up an authenticator app (MFA).`);
process.exit(0);
