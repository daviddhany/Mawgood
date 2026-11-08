/**
 * Postgres data layer. Production uses a real Postgres server (Neon via Vercel) through `pg`;
 * local development and tests use PGlite, an in-process Postgres, so no database server is needed.
 *
 * Queries use `?` placeholders (converted to $1, $2...). Inside `tx()` every helper call joins the
 * same transaction automatically (AsyncLocalStorage), so call sites stay simple.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';

export type Row = Record<string, any>;
type Result = { rows: Row[]; rowCount: number };

interface Driver {
  query(sql: string, params: unknown[]): Promise<Result>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (d: Driver) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type DB = { driver: Driver; kind: 'postgres' | 'pglite' };

const inTx = new AsyncLocalStorage<Driver>();

const SCHEMA = String.raw`
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at BIGINT,
    updated_by TEXT
  );

  CREATE TABLE branches (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    code TEXT NOT NULL UNIQUE,
    timezone TEXT NOT NULL,
    address TEXT,
    latitude DOUBLE PRECISION,
    longitude DOUBLE PRECISION,
    geofence_enabled INTEGER NOT NULL DEFAULT 0,
    geofence_radius_m INTEGER NOT NULL DEFAULT 200,
    qr_single_use INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL
  );

  CREATE TABLE departments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    code TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL
  );
  CREATE UNIQUE INDEX idx_departments_code ON departments(code) WHERE code IS NOT NULL;

  CREATE TABLE schedules (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    grace_minutes INTEGER NOT NULL DEFAULT 10,
    early_clock_in_minutes INTEGER NOT NULL DEFAULT 120,
    max_shift_hours INTEGER NOT NULL DEFAULT 16,
    active INTEGER NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL
  );

  CREATE TABLE schedule_segments (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
    weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL
  );
  CREATE INDEX idx_segments_schedule ON schedule_segments(schedule_id, weekday);

  CREATE TABLE holidays (
    id TEXT PRIMARY KEY,
    date TEXT NOT NULL,
    name TEXT NOT NULL,
    branch_id TEXT REFERENCES branches(id),
    created_at BIGINT NOT NULL
  );
  CREATE UNIQUE INDEX idx_holidays_unique ON holidays(date, COALESCE(branch_id, ''));

  -- Emails are always stored lowercased by the application.
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    employee_number TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    full_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('employee', 'admin', 'super_admin', 'reception')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deactivated')),
    password_hash TEXT NOT NULL,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    password_changed_at BIGINT,
    branch_id TEXT REFERENCES branches(id),
    department_id TEXT REFERENCES departments(id),
    schedule_id TEXT REFERENCES schedules(id),
    can_review_selfies INTEGER NOT NULL DEFAULT 0,
    selfie_exempt INTEGER NOT NULL DEFAULT 0,
    selfie_exempt_reason TEXT,
    totp_secret_enc TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    totp_last_step BIGINT,
    failed_login_count INTEGER NOT NULL DEFAULT 0,
    locked_until BIGINT,
    notice_ack_at BIGINT,
    locale TEXT NOT NULL DEFAULT 'en',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );

  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    token_hash TEXT NOT NULL,
    label TEXT,
    status TEXT NOT NULL CHECK (status IN ('trusted', 'pending', 'revoked')),
    first_seen_at BIGINT NOT NULL,
    last_seen_at BIGINT NOT NULL,
    decided_by TEXT,
    decided_at BIGINT,
    UNIQUE (user_id, token_hash)
  );
  CREATE INDEX idx_devices_token ON devices(token_hash);

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id),
    csrf_token TEXT NOT NULL,
    mfa_state TEXT NOT NULL CHECK (mfa_state IN ('ok', 'pending', 'enroll')),
    reauth_required INTEGER NOT NULL DEFAULT 0,
    device_id TEXT REFERENCES devices(id),
    ip TEXT,
    user_agent TEXT,
    created_at BIGINT NOT NULL,
    last_seen_at BIGINT NOT NULL,
    auth_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    revoked_at BIGINT,
    revoked_reason TEXT
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);

  CREATE TABLE display_devices (
    id TEXT PRIMARY KEY,
    branch_id TEXT NOT NULL REFERENCES branches(id),
    name TEXT NOT NULL,
    token_hash TEXT UNIQUE,
    pairing_code_hash TEXT,
    pairing_expires_at BIGINT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'revoked')),
    created_by TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    last_seen_at BIGINT,
    user_id TEXT REFERENCES users(id)
  );
  CREATE UNIQUE INDEX idx_display_user ON display_devices(user_id) WHERE user_id IS NOT NULL;

  CREATE TABLE qr_tokens (
    id TEXT PRIMARY KEY,
    branch_id TEXT NOT NULL REFERENCES branches(id),
    display_id TEXT NOT NULL REFERENCES display_devices(id),
    nonce_hash TEXT NOT NULL,
    issued_at BIGINT NOT NULL,
    display_until BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    single_use INTEGER NOT NULL DEFAULT 0,
    consumed_at BIGINT
  );
  CREATE INDEX idx_qr_display ON qr_tokens(display_id, issued_at);

  CREATE TABLE scan_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    auth_session_id TEXT NOT NULL REFERENCES sessions(id),
    device_id TEXT REFERENCES devices(id),
    qr_token_id TEXT NOT NULL REFERENCES qr_tokens(id),
    branch_id TEXT NOT NULL REFERENCES branches(id),
    event_type TEXT NOT NULL CHECK (event_type IN ('clock_in', 'clock_out')),
    nonce_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('awaiting_selfie', 'processing', 'completed', 'rejected', 'expired')),
    risk_flags TEXT NOT NULL DEFAULT '[]',
    location_status TEXT,
    distance_m INTEGER,
    location_accuracy_m INTEGER,
    failure_reason TEXT,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    completed_at BIGINT,
    UNIQUE (qr_token_id, user_id)
  );
  CREATE INDEX idx_scan_sessions_user ON scan_sessions(user_id, created_at);

  CREATE TABLE scan_failures (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX idx_scan_failures_user ON scan_failures(user_id, created_at);

  CREATE TABLE selfies (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    scan_session_id TEXT NOT NULL UNIQUE REFERENCES scan_sessions(id),
    storage_key TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    width INTEGER,
    height INTEGER,
    created_at BIGINT NOT NULL,
    legal_hold INTEGER NOT NULL DEFAULT 0,
    legal_hold_reason TEXT,
    legal_hold_by TEXT,
    deleted_at BIGINT,
    deleted_reason TEXT
  );
  CREATE INDEX idx_selfies_created ON selfies(created_at) WHERE deleted_at IS NULL;

  CREATE TABLE shifts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    branch_id TEXT REFERENCES branches(id),
    work_date TEXT NOT NULL,
    schedule_id TEXT,
    segment_start_at BIGINT,
    segment_end_at BIGINT,
    outside_schedule INTEGER NOT NULL DEFAULT 0,
    clock_in_event_id TEXT,
    clock_out_event_id TEXT,
    clock_in_at BIGINT,
    clock_out_at BIGINT,
    effective_in_at BIGINT,
    effective_out_at BIGINT,
    status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'missed_clock_out', 'void')),
    late_minutes INTEGER NOT NULL DEFAULT 0,
    early_leave_minutes INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE UNIQUE INDEX idx_one_open_shift ON shifts(user_id) WHERE status = 'open';
  CREATE INDEX idx_shifts_user_date ON shifts(user_id, work_date);
  CREATE INDEX idx_shifts_date ON shifts(work_date);

  CREATE TABLE attendance_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    shift_id TEXT NOT NULL REFERENCES shifts(id),
    branch_id TEXT NOT NULL REFERENCES branches(id),
    scan_session_id TEXT NOT NULL UNIQUE REFERENCES scan_sessions(id),
    event_type TEXT NOT NULL CHECK (event_type IN ('clock_in', 'clock_out')),
    server_time BIGINT NOT NULL,
    verification_status TEXT NOT NULL CHECK (verification_status IN ('captured', 'pending_review', 'approved', 'rejected', 'exception')),
    risk_flags TEXT NOT NULL DEFAULT '[]',
    selfie_id TEXT REFERENCES selfies(id),
    exception_category TEXT,
    exception_note TEXT,
    reviewed_at BIGINT,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX idx_events_user_time ON attendance_events(user_id, server_time);
  CREATE INDEX idx_events_review ON attendance_events(verification_status, reviewed_at);

  CREATE TABLE reviews (
    seq BIGSERIAL UNIQUE,
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES attendance_events(id),
    reviewer_id TEXT NOT NULL REFERENCES users(id),
    decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
    previous_status TEXT NOT NULL,
    reason TEXT,
    created_at BIGINT NOT NULL
  );

  CREATE TABLE exception_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    category TEXT NOT NULL,
    work_date TEXT,
    shift_id TEXT REFERENCES shifts(id),
    event_id TEXT REFERENCES attendance_events(id),
    message TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'approved', 'rejected')),
    resolution_reason TEXT,
    resolved_by TEXT REFERENCES users(id),
    resolved_at BIGINT,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX idx_exceptions_status ON exception_requests(status, created_at);

  CREATE TABLE adjustments (
    id TEXT PRIMARY KEY,
    shift_id TEXT NOT NULL REFERENCES shifts(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('set_clock_in', 'set_clock_out', 'add_shift', 'void_shift')),
    original_value BIGINT,
    adjusted_value BIGINT,
    reason TEXT NOT NULL CHECK (length(trim(reason)) >= 5),
    exception_request_id TEXT REFERENCES exception_requests(id),
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at BIGINT NOT NULL
  );
  CREATE INDEX idx_adjustments_user ON adjustments(user_id, created_at);

  CREATE TABLE security_alerts (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
    user_id TEXT REFERENCES users(id),
    branch_id TEXT REFERENCES branches(id),
    details TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged')),
    created_at BIGINT NOT NULL,
    acknowledged_by TEXT,
    acknowledged_at BIGINT,
    ack_note TEXT
  );
  CREATE INDEX idx_alerts_status ON security_alerts(status, created_at);

  CREATE TABLE audit_log (
    id BIGSERIAL PRIMARY KEY,
    at BIGINT NOT NULL,
    actor_id TEXT,
    actor_role TEXT,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    details TEXT NOT NULL DEFAULT '{}',
    ip TEXT
  );
  CREATE INDEX idx_audit_at ON audit_log(at);
  CREATE INDEX idx_audit_target ON audit_log(target_type, target_id);

  -- Shared fixed-window rate limiter (serverless instances share no memory).
  CREATE TABLE rate_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    reset_at BIGINT NOT NULL
  );

  -- Evidence protection: these rows can never be changed or removed, whatever the application does.
  CREATE FUNCTION hadir_forbid() RETURNS trigger AS $$
  BEGIN
    RAISE EXCEPTION '%', TG_ARGV[0];
  END
  $$ LANGUAGE plpgsql;

  CREATE TRIGGER events_immutable BEFORE UPDATE OF user_id, shift_id, event_type, server_time, scan_session_id, branch_id
    ON attendance_events FOR EACH ROW EXECUTE FUNCTION hadir_forbid('attendance events are immutable');
  CREATE TRIGGER events_no_delete BEFORE DELETE ON attendance_events FOR EACH ROW EXECUTE FUNCTION hadir_forbid('attendance events cannot be deleted');
  CREATE TRIGGER reviews_append_only BEFORE UPDATE OR DELETE ON reviews FOR EACH ROW EXECUTE FUNCTION hadir_forbid('append-only');
  CREATE TRIGGER adjustments_append_only BEFORE UPDATE OR DELETE ON adjustments FOR EACH ROW EXECUTE FUNCTION hadir_forbid('append-only');
  CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION hadir_forbid('audit log is append-only');
`;

// 2: cryptographic device binding. One employee = one approved device, identified by a P-256
// public key whose private half never leaves the phone's keystore (or the browser's key store).
const DEVICE_KEYS = `
  CREATE TABLE employee_devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    device_id TEXT NOT NULL UNIQUE,            -- base64url SHA-256 fingerprint of the public key (SPKI)
    public_key TEXT NOT NULL,                  -- base64 SPKI DER; never a private key
    key_algorithm TEXT NOT NULL CHECK (key_algorithm IN ('ES256')),
    platform TEXT NOT NULL CHECK (platform IN ('android', 'ios', 'web')),
    device_model TEXT,
    os_version TEXT,
    app_version TEXT,
    hardware_backed INTEGER NOT NULL DEFAULT 0,
    attestation_status TEXT NOT NULL DEFAULT 'not_checked',
    status TEXT NOT NULL CHECK (status IN ('approved', 'pending', 'rejected', 'revoked', 'replaced')),
    registration_type TEXT CHECK (registration_type IN ('first_device_automatic', 'admin_approved_replacement')),
    registered_at BIGINT NOT NULL,
    approved_at BIGINT,
    approved_by TEXT,
    revoked_at BIGINT,
    revoked_by TEXT,
    revoke_reason TEXT,
    replaced_by_device_id TEXT,
    replacement_reason TEXT,
    last_authenticated_at BIGINT
  );
  -- The core rule, enforced by the database itself: at most one approved device per employee.
  CREATE UNIQUE INDEX one_approved_device_per_user ON employee_devices(user_id) WHERE status = 'approved';
  CREATE INDEX idx_employee_devices_user_status ON employee_devices(user_id, status);

  CREATE TABLE device_challenges (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    device_key_id TEXT REFERENCES employee_devices(id),
    purpose TEXT NOT NULL CHECK (purpose IN ('request', 'register', 'replace')),
    nonce_hash TEXT NOT NULL UNIQUE,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    used_at BIGINT
  );
  CREATE INDEX idx_device_challenges_expiry ON device_challenges(expires_at);

  CREATE TABLE device_replacement_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    new_device_key_id TEXT NOT NULL REFERENCES employee_devices(id),
    old_device_key_id TEXT REFERENCES employee_devices(id),
    reason TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at BIGINT NOT NULL,
    decided_by TEXT,
    decided_at BIGINT,
    decision_reason TEXT
  );
  CREATE UNIQUE INDEX one_pending_replacement_per_user ON device_replacement_requests(user_id) WHERE status = 'pending';

  ALTER TABLE scan_sessions ADD COLUMN device_key_id TEXT;
  ALTER TABLE users ADD COLUMN active_device_key_id TEXT REFERENCES employee_devices(id);
  -- The key a session has proven it holds (set only after a valid signature), used to sign out
  -- exactly the old phone when a replacement is approved.
  ALTER TABLE sessions ADD COLUMN device_key_id TEXT REFERENCES employee_devices(id);
`;

const MIGRATIONS: string[] = [SCHEMA, DEVICE_KEYS];

/** `?` -> `$n`, ignoring question marks inside quoted strings. */
export function toPg(sql: string): string {
  let n = 0;
  let out = '';
  let quoted = false;
  for (const ch of sql) {
    if (ch === "'") quoted = !quoted;
    out += ch === '?' && !quoted ? `$${++n}` : ch;
  }
  return out;
}

function current(db: DB): Driver {
  return inTx.getStore() ?? db.driver;
}

export async function one(db: DB, sql: string, ...params: any[]): Promise<Row | undefined> {
  return (await current(db).query(toPg(sql), params)).rows[0];
}

export async function all(db: DB, sql: string, ...params: any[]): Promise<Row[]> {
  return (await current(db).query(toPg(sql), params)).rows;
}

export async function run(db: DB, sql: string, ...params: any[]): Promise<{ changes: number }> {
  return { changes: (await current(db).query(toPg(sql), params)).rowCount };
}

/** Runs fn in one transaction; nested calls join the outer one. */
export async function tx<T>(db: DB, fn: () => Promise<T>): Promise<T> {
  if (inTx.getStore()) return fn();
  return db.driver.transaction((d) => inTx.run(d, fn));
}

export function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string })?.code === '23505';
}

// ---------- Drivers ----------

async function pgliteDriver(dataDir?: string): Promise<Driver> {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dataDir) fs.mkdirSync(dataDir, { recursive: true });
  const pg = await PGlite.create(dataDir ? { dataDir } : undefined);
  const wrap = (q: { query: (s: string, p?: unknown[]) => Promise<any>; exec: (s: string) => Promise<unknown> }): Driver => ({
    async query(sql, params) {
      const r = await q.query(sql, params);
      return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
    },
    async exec(sql) {
      await q.exec(sql);
    },
    transaction: (fn) => pg.transaction((t) => fn(wrap(t as any))),
    close: () => pg.close(),
  });
  return wrap(pg);
}

async function postgresDriver(url: string): Promise<Driver> {
  const { default: pgmod } = await import('pg');
  // BIGINT (epoch milliseconds, counts) as JS numbers; all values stay well below 2^53.
  pgmod.types.setTypeParser(20, (v: string) => Number(v));
  const pool = new pgmod.Pool({ connectionString: url, max: 5, idleTimeoutMillis: 10_000 });
  const wrap = (c: { query: (s: string, p?: unknown[]) => Promise<any> }): Omit<Driver, 'transaction' | 'close'> => ({
    async query(sql, params) {
      const r = await c.query(sql, params);
      return { rows: r.rows, rowCount: r.rowCount ?? 0 };
    },
    async exec(sql) {
      await c.query(sql);
    },
  });
  return {
    ...wrap(pool),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const inner: Driver = { ...wrap(client), transaction: (f) => f(inner), close: async () => {} };
        const result = await fn(inner);
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/**
 * DATABASE_URL set -> that Postgres server. Otherwise PGlite: in memory for ':memory:', or
 * persisted in the given folder for local development.
 */
export async function openDb(target: { url?: string; dir?: string }): Promise<DB> {
  const db: DB = target.url
    ? { driver: await postgresDriver(target.url), kind: 'postgres' }
    : { driver: await pgliteDriver(target.dir === ':memory:' ? undefined : target.dir), kind: 'pglite' };
  await migrate(db);
  return db;
}

async function migrate(db: DB): Promise<void> {
  await db.driver.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at BIGINT NOT NULL)');
  // Serialise concurrent cold starts: only one instance applies migrations.
  await tx(db, async () => {
    if (db.kind === 'postgres') await run(db, 'SELECT pg_advisory_xact_lock(7342001)');
    const row = await one(db, 'SELECT MAX(version) AS v FROM schema_migrations');
    for (let i = Number(row?.v ?? 0); i < MIGRATIONS.length; i++) {
      await current(db).exec(MIGRATIONS[i]);
      await run(db, 'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', i + 1, Date.now());
    }
  });
}

/** The configured database: DATABASE_URL if set, otherwise local PGlite. */
export function openConfiguredDb(config: { databaseUrl: string; pgliteDir: string }): Promise<DB> {
  return openDb(config.databaseUrl ? { url: config.databaseUrl } : { dir: config.pgliteDir });
}

export async function closeDb(db: DB): Promise<void> {
  await db.driver.close();
}
