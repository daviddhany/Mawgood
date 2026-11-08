import fs from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.ts';
import { loadConfig } from '../config.ts';
import { createCtx } from '../context.ts';
import { hashPassword, newId, randomToken } from '../crypto.ts';
import { one, openConfiguredDb, run } from '../db.ts';

/**
 * Development/demo data only. Creates a branch, schedule, departments, a reception account (the
 * QR screen), one Admin (photo reviewer) and a few employees, each with a random password.
 * Credentials are written to DATA_DIR/demo-credentials.txt (never printed, never committed).
 */
const config = loadConfig();
if (config.env === 'production' || config.databaseUrl) {
  console.error('Refusing to seed demo data into a production or hosted database.');
  process.exit(1);
}
const ctx = createCtx(config, await openConfiguredDb(config));
if (await one(ctx.db, "SELECT 1 FROM branches WHERE code = 'HQ'")) {
  console.error('Demo data already exists.');
  process.exit(1);
}
const now = Date.now();
const branchId = newId();
await run(
  ctx.db,
  'INSERT INTO branches (id, name, code, timezone, address, latitude, longitude, geofence_enabled, geofence_radius_m, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 250, ?)',
  branchId,
  'Head Office',
  'HQ',
  'Africa/Cairo',
  'Cairo',
  30.0444,
  31.2357,
  now,
);
const deptIds: Record<string, string> = {};
for (const [name, code] of [['Operations', 'OPS'], ['Finance', 'FIN'], ['Customer Service', 'CS']]) {
  deptIds[name] = newId();
  await run(ctx.db, 'INSERT INTO departments (id, name, code, created_at) VALUES (?, ?, ?, ?)', deptIds[name], name, code, now);
}
const scheduleId = newId();
await run(ctx.db, 'INSERT INTO schedules (id, name, grace_minutes, created_at) VALUES (?, ?, 10, ?)', scheduleId, 'Sun–Thu 09:00–17:00', now);
for (const wd of [0, 1, 2, 3, 4]) await run(ctx.db, 'INSERT INTO schedule_segments (id, schedule_id, weekday, start_time, end_time) VALUES (?, ?, ?, ?, ?)', newId(), scheduleId, wd, '09:00', '17:00');
const nightId = newId();
await run(ctx.db, 'INSERT INTO schedules (id, name, grace_minutes, created_at) VALUES (?, ?, 10, ?)', nightId, 'Night 22:00–06:00', now);
for (const wd of [0, 1, 2, 3, 4, 5, 6]) await run(ctx.db, 'INSERT INTO schedule_segments (id, schedule_id, weekday, start_time, end_time) VALUES (?, ?, ?, ?, ?)', newId(), nightId, wd, '22:00', '06:00');

const people = [
  ['A100', 'Mona Adel', 'admin', 'Operations', scheduleId, 1],
  ['E101', 'Omar Hassan', 'employee', 'Operations', scheduleId, 0],
  ['E102', 'Sara Nabil', 'employee', 'Finance', scheduleId, 0],
  ['E103', 'Youssef Kamal', 'employee', 'Customer Service', nightId, 0],
] as const;
const lines = ['# Demo accounts (development only). Delete this file after use.', ''];
for (const [num, name, role, dept, sched, reviewer] of people) {
  const password = randomToken(12);
  const email = `${num.toLowerCase()}@demo.hadir.test`;
  await run(
    ctx.db,
    `INSERT INTO users (id, employee_number, email, full_name, role, password_hash, branch_id, department_id, schedule_id, can_review_selfies, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId(),
    num,
    email,
    name,
    role,
    await hashPassword(password, config.scryptN),
    branchId,
    deptIds[dept],
    sched,
    reviewer,
    now,
    now,
  );
  lines.push(`${role.padEnd(9)} ${email.padEnd(28)} ${password}`);
}
// Reception: signs in and goes straight to the branch QR screen at /display (no pairing code).
{
  const password = randomToken(12);
  const email = 'reception@demo.hadir.test';
  await run(
    ctx.db,
    "INSERT INTO users (id, employee_number, email, full_name, role, password_hash, branch_id, created_at, updated_at) VALUES (?, 'R100', ?, 'Lobby Reception', 'reception', ?, ?, ?, ?)",
    newId(),
    email,
    await hashPassword(password, config.scryptN),
    branchId,
    now,
    now,
  );
  lines.push(`${'reception'.padEnd(9)} ${email.padEnd(28)} ${password}`, '', 'QR screen: sign in as reception, it opens /display automatically.');
}
await audit(ctx, { id: null, role: 'cli' }, 'demo.seeded', { type: 'branch', id: branchId });
const file = path.join(config.dataDir, 'demo-credentials.txt');
fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
console.log(`Demo data created. Credentials written to ${file}`);
process.exit(0);
