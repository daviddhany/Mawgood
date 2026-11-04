import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type DB = DatabaseSync;
export type Row = Record<string, any>;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER,
    updated_by TEXT
  );

  CREATE TABLE branches (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    code TEXT NOT NULL UNIQUE,
    timezone TEXT NOT NULL,
    address TEXT,
    latitude REAL,
    longitude REAL,
    geofence_enabled INTEGER NOT NULL DEFAULT 0,
    geofence_radius_m INTEGER NOT NULL DEFAULT 200,
    qr_single_use INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE departments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE schedules (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    grace_minutes INTEGER NOT NULL DEFAULT 10,
    early_clock_in_minutes INTEGER NOT NULL DEFAULT 120,
    max_shift_hours INTEGER NOT NULL DEFAULT 16,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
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
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX idx_holidays_unique ON holidays(date, IFNULL(branch_id, ''));

  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    employee_number TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    full_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('employee', 'admin', 'super_admin')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deactivated')),
    password_hash TEXT NOT NULL,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    password_changed_at INTEGER,
    branch_id TEXT REFERENCES branches(id),
    department_id TEXT REFERENCES departments(id),
    schedule_id TEXT REFERENCES schedules(id),
    can_review_selfies INTEGER NOT NULL DEFAULT 0,
    selfie_exempt INTEGER NOT NULL DEFAULT 0,
    selfie_exempt_reason TEXT,
    totp_secret_enc TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    totp_last_step INTEGER,
    failed_login_count INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER,
    notice_ack_at INTEGER,
    locale TEXT NOT NULL DEFAULT 'en',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    token_hash TEXT NOT NULL,
    label TEXT,
    status TEXT NOT NULL CHECK (status IN ('trusted', 'pending', 'revoked')),
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    decided_by TEXT,
    decided_at INTEGER,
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
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    auth_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    revoked_reason TEXT
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);

  CREATE TABLE display_devices (
    id TEXT PRIMARY KEY,
    branch_id TEXT NOT NULL REFERENCES branches(id),
    name TEXT NOT NULL,
    token_hash TEXT UNIQUE,
    pairing_code_hash TEXT,
    pairing_expires_at INTEGER,
    status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'revoked')),
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER
  );

  CREATE TABLE qr_tokens (
    id TEXT PRIMARY KEY,
    branch_id TEXT NOT NULL REFERENCES branches(id),
    display_id TEXT NOT NULL REFERENCES display_devices(id),
    nonce_hash TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    display_until INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    single_use INTEGER NOT NULL DEFAULT 0,
    consumed_at INTEGER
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
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    completed_at INTEGER,
    UNIQUE (qr_token_id, user_id)
  );
  CREATE INDEX idx_scan_sessions_user ON scan_sessions(user_id, created_at);

  CREATE TABLE scan_failures (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL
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
    created_at INTEGER NOT NULL,
    legal_hold INTEGER NOT NULL DEFAULT 0,
    legal_hold_reason TEXT,
    legal_hold_by TEXT,
    deleted_at INTEGER,
    deleted_reason TEXT
  );
  CREATE INDEX idx_selfies_created ON selfies(created_at) WHERE deleted_at IS NULL;

  CREATE TABLE shifts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    branch_id TEXT REFERENCES branches(id),
    work_date TEXT NOT NULL,
    schedule_id TEXT,
    segment_start_at INTEGER,
    segment_end_at INTEGER,
    outside_schedule INTEGER NOT NULL DEFAULT 0,
    clock_in_event_id TEXT,
    clock_out_event_id TEXT,
    clock_in_at INTEGER,
    clock_out_at INTEGER,
    effective_in_at INTEGER,
    effective_out_at INTEGER,
    status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'missed_clock_out', 'void')),
    late_minutes INTEGER NOT NULL DEFAULT 0,
    early_leave_minutes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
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
    server_time INTEGER NOT NULL,
    verification_status TEXT NOT NULL CHECK (verification_status IN ('captured', 'pending_review', 'approved', 'rejected', 'exception')),
    risk_flags TEXT NOT NULL DEFAULT '[]',
    selfie_id TEXT REFERENCES selfies(id),
    exception_category TEXT,
    exception_note TEXT,
    reviewed_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_events_user_time ON attendance_events(user_id, server_time);
  CREATE INDEX idx_events_review ON attendance_events(verification_status, reviewed_at);

  -- Attendance events are evidence: identity, type and server time can never change.
  CREATE TRIGGER events_immutable BEFORE UPDATE OF user_id, shift_id, event_type, server_time, scan_session_id, branch_id
  ON attendance_events BEGIN SELECT RAISE(ABORT, 'attendance events are immutable'); END;
  CREATE TRIGGER events_no_delete BEFORE DELETE ON attendance_events
  BEGIN SELECT RAISE(ABORT, 'attendance events cannot be deleted'); END;

  CREATE TABLE reviews (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES attendance_events(id),
    reviewer_id TEXT NOT NULL REFERENCES users(id),
    decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
    previous_status TEXT NOT NULL,
    reason TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TRIGGER reviews_append_only BEFORE UPDATE ON reviews BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER reviews_no_delete BEFORE DELETE ON reviews BEGIN SELECT RAISE(ABORT, 'append-only'); END;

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
    resolved_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_exceptions_status ON exception_requests(status, created_at);

  CREATE TABLE adjustments (
    id TEXT PRIMARY KEY,
    shift_id TEXT NOT NULL REFERENCES shifts(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('set_clock_in', 'set_clock_out', 'add_shift', 'void_shift')),
    original_value INTEGER,
    adjusted_value INTEGER,
    reason TEXT NOT NULL CHECK (length(trim(reason)) >= 5),
    exception_request_id TEXT REFERENCES exception_requests(id),
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_adjustments_user ON adjustments(user_id, created_at);
  CREATE TRIGGER adjustments_append_only BEFORE UPDATE ON adjustments BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER adjustments_no_delete BEFORE DELETE ON adjustments BEGIN SELECT RAISE(ABORT, 'append-only'); END;

  CREATE TABLE security_alerts (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
    user_id TEXT REFERENCES users(id),
    branch_id TEXT REFERENCES branches(id),
    details TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged')),
    created_at INTEGER NOT NULL,
    acknowledged_by TEXT,
    acknowledged_at INTEGER,
    ack_note TEXT
  );
  CREATE INDEX idx_alerts_status ON security_alerts(status, created_at);

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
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
  CREATE TRIGGER audit_append_only BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
  CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
  `,
  // 2: department codes, used as the prefix of generated employee numbers (e.g. OPS-0001).
  `
  ALTER TABLE departments ADD COLUMN code TEXT;
  CREATE UNIQUE INDEX idx_departments_code ON departments(code) WHERE code IS NOT NULL;
  `,
  // 3: "reception" accounts that only show their branch's QR code. SQLite can't alter a CHECK
  // constraint, so the users table is rebuilt (same columns, same order) and renamed back.
  `
  CREATE TABLE users_new (
    id TEXT PRIMARY KEY,
    employee_number TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    full_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('employee', 'admin', 'super_admin', 'reception')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deactivated')),
    password_hash TEXT NOT NULL,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    password_changed_at INTEGER,
    branch_id TEXT REFERENCES branches(id),
    department_id TEXT REFERENCES departments(id),
    schedule_id TEXT REFERENCES schedules(id),
    can_review_selfies INTEGER NOT NULL DEFAULT 0,
    selfie_exempt INTEGER NOT NULL DEFAULT 0,
    selfie_exempt_reason TEXT,
    totp_secret_enc TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    totp_last_step INTEGER,
    failed_login_count INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER,
    notice_ack_at INTEGER,
    locale TEXT NOT NULL DEFAULT 'en',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  INSERT INTO users_new SELECT * FROM users;
  DROP TABLE users;
  ALTER TABLE users_new RENAME TO users;
  -- A reception account gets its own display record, so issued codes stay traceable to it.
  ALTER TABLE display_devices ADD COLUMN user_id TEXT REFERENCES users(id);
  CREATE UNIQUE INDEX idx_display_user ON display_devices(user_id) WHERE user_id IS NOT NULL;
  `,
];

export function openDb(file: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  migrate(db);
  return db;
}

function migrate(db: DB): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as Row;
  const current = Number(row?.v ?? 0);
  if (current >= MIGRATIONS.length) return;
  // Table rebuilds need foreign keys paused (the pragma has no effect inside a transaction).
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    for (let i = current; i < MIGRATIONS.length; i++) {
      tx(db, () => {
        db.exec(MIGRATIONS[i]);
        const broken = db.prepare('PRAGMA foreign_key_check').all();
        if (broken.length) throw new Error(`Migration ${i + 1} broke ${broken.length} foreign key reference(s)`);
        db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(i + 1, Date.now());
      });
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/** Runs fn inside BEGIN IMMEDIATE so concurrent writers (other processes) serialize. */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function one(db: DB, sql: string, ...params: any[]): Row | undefined {
  return db.prepare(sql).get(...params) as Row | undefined;
}

export function all(db: DB, sql: string, ...params: any[]): Row[] {
  return db.prepare(sql).all(...params) as Row[];
}

export function run(db: DB, sql: string, ...params: any[]) {
  return db.prepare(sql).run(...params);
}
