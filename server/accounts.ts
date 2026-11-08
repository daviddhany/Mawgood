import type { Request, Response } from 'express';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { hashPassword, newId, randomToken } from './crypto.ts';
import { revokeUserSessions } from './auth.ts';
import { all, one, run, tx, type Row } from './db.ts';
import { getAuth, idParam, oneOf, reason, str, type Role } from './http.ts';

export const ROLES = ['employee', 'admin', 'super_admin', 'reception'] as const;

/**
 * Who may create which accounts. Admins onboard employees only; letting them create Admins would let
 * an Admin hand themselves a second privileged account. Super Admins may create any role.
 */
export const CREATABLE_ROLES: Record<Role, readonly Role[]> = {
  employee: [],
  reception: [],
  admin: ['employee'],
  super_admin: ROLES,
};

export function tempPassword(): string {
  // 18 chars from a random 16-byte value; shown once to the creator, must be changed at first sign-in.
  return randomToken(16).replace(/[-_]/g, 'x').slice(0, 18);
}

export async function refExists(ctx: Ctx, table: 'branches' | 'departments' | 'schedules', id: unknown): Promise<string | null> {
  if (id === null || id === undefined || id === '') return null;
  const row = await one(ctx.db, `SELECT id FROM ${table} WHERE id = ?`, String(id));
  if (!row) throw new HttpError(400, 'invalid_reference', `Unknown ${table.slice(0, -1)}`, { field: table });
  return row.id;
}

/** Next free number for a department prefix: highest existing PREFIX-NNNN + 1, zero-padded to 4. */
export async function nextEmployeeNumber(ctx: Ctx, departmentId: string | null, prefixOverride?: string): Promise<string> {
  const dept = departmentId ? await one(ctx.db, 'SELECT code FROM departments WHERE id = ?', departmentId) : undefined;
  const prefix = prefixOverride || dept?.code || 'EMP';
  let max = 0;
  for (const r of await all(ctx.db, 'SELECT employee_number FROM users WHERE employee_number LIKE ?', `${prefix}-%`)) {
    const m = new RegExp(`^${prefix}-(\\d+)$`).exec(r.employee_number);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${String(max + 1).padStart(4, '0')}`;
}

/**
 * Who may manage (reset password, delete) whom. Admins: employees only, never themselves.
 * Super Admins: anyone but themselves. Mirrors CREATABLE_ROLES.
 */
export function canManage(actor: Row, target: Row): boolean {
  if (actor.id === target.id) return false;
  return CREATABLE_ROLES[actor.role as Role].includes(target.role);
}

async function managedTarget(ctx: Ctx, req: Request): Promise<Row> {
  const auth = getAuth(req);
  const target = await one(ctx.db, 'SELECT * FROM users WHERE id = ?', idParam(req.params.id));
  // Same answer for "missing" and "not yours to see" when an Admin asks about a Super Admin.
  if (!target || (target.role === 'super_admin' && auth.user.role !== 'super_admin')) throw new HttpError(404, 'not_found', 'Not found.');
  if (!canManage(auth.user, target)) {
    await audit(ctx, auth.actor, 'user.manage_denied', { type: 'user', id: target.id }, { path: req.path });
    throw new HttpError(403, 'cannot_manage_user', 'You can only manage employee accounts, and not your own.');
  }
  return target;
}

/** Issues a new one-time temporary password; the person must change it and is signed out everywhere. */
export function resetPasswordHandler(ctx: Ctx) {
  return async (req: Request, res: Response) => {
    const auth = getAuth(req);
    const target = await managedTarget(ctx, req);
    const why = reason(req.body?.reason);
    const password = tempPassword();
    await run(
      ctx.db,
      'UPDATE users SET password_hash = ?, must_change_password = 1, failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
      await hashPassword(password, ctx.config.scryptN),
      ctx.now(),
      target.id,
    );
    await revokeUserSessions(ctx, target.id, 'password_reset');
    await audit(ctx, auth.actor, 'user.password_reset', { type: 'user', id: target.id }, { reason: why });
    res.json({ temporaryPassword: password });
  };
}

const HISTORY_CHECKS = [
  'SELECT 1 FROM attendance_events WHERE user_id = ? LIMIT 1',
  'SELECT 1 FROM shifts WHERE user_id = ? LIMIT 1',
  'SELECT 1 FROM selfies WHERE user_id = ? LIMIT 1',
  'SELECT 1 FROM exception_requests WHERE user_id = ? OR resolved_by = ? LIMIT 1',
  'SELECT 1 FROM adjustments WHERE user_id = ? OR created_by = ? LIMIT 1',
  'SELECT 1 FROM reviews WHERE reviewer_id = ? LIMIT 1',
  'SELECT 1 FROM security_alerts WHERE user_id = ? OR acknowledged_by = ? LIMIT 1',
  // a reception account's screen issued codes that scans refer to
  'SELECT 1 FROM display_devices WHERE user_id = ? LIMIT 1',
];

/**
 * "Delete" an account. With no attendance or review history the account is removed entirely.
 * Otherwise it is deactivated instead: attendance evidence, corrections and the audit trail must
 * survive (the database refuses to delete attendance events).
 */
export function deleteUserHandler(ctx: Ctx) {
  return async (req: Request, res: Response) => {
    const auth = getAuth(req);
    const target = await managedTarget(ctx, req);
    const why = reason(req.body?.reason);
    if (target.role === 'super_admin' && Number((await one(ctx.db, "SELECT COUNT(*) AS n FROM users WHERE role = 'super_admin' AND status = 'active'"))!.n) <= 1) {
      throw new HttpError(409, 'last_super_admin', 'At least one active Super Admin is required.');
    }
    let hasHistory = false;
    for (const sql of HISTORY_CHECKS) {
      if (await one(ctx.db, sql, ...Array(sql.split('?').length - 1).fill(target.id))) {
        hasHistory = true;
        break;
      }
    }
    const details = { reason: why, email: target.email, employeeNumber: target.employee_number, role: target.role };
    if (hasHistory) {
      await run(ctx.db, "UPDATE users SET status = 'deactivated', updated_at = ? WHERE id = ?", ctx.now(), target.id);
      await revokeUserSessions(ctx, target.id, 'deactivated');
      await audit(ctx, auth.actor, 'user.deactivated', { type: 'user', id: target.id }, { ...details, deleteRequested: true });
      res.json({ result: 'deactivated' });
      return;
    }
    await tx(ctx.db, async () => {
      await run(ctx.db, 'UPDATE users SET active_device_key_id = NULL WHERE id = ?', target.id);
      for (const t of ['scan_failures', 'scan_sessions', 'sessions', 'devices', 'device_challenges', 'device_replacement_requests', 'employee_devices']) await run(ctx.db, `DELETE FROM ${t} WHERE user_id = ?`, target.id);
      await run(ctx.db, 'DELETE FROM users WHERE id = ?', target.id);
    });
    await audit(ctx, auth.actor, 'user.deleted', { type: 'user', id: target.id }, details);
    res.json({ result: 'deleted' });
  };
}

/** POST handler shared by /api/admin/users and /api/super/users. Callers must require recent auth. */
export function createUserHandler(ctx: Ctx) {
  return async (req: Request, res: Response) => {
    const auth = getAuth(req);
    const role = oneOf(req.body?.role ?? 'employee', 'role', ROLES);
    if (!CREATABLE_ROLES[auth.user.role as Role].includes(role)) {
      await audit(ctx, auth.actor, 'user.create_denied', { type: 'user', id: null }, { requestedRole: role });
      throw new HttpError(403, 'role_not_allowed', 'You can only create employee accounts.');
    }
    const email = str(req.body?.email, 'email', { max: 254 }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'invalid_input', 'Email is invalid', { field: 'email' });
    const fullName = str(req.body?.fullName, 'fullName', { max: 120 });
    const branchId = await refExists(ctx, 'branches', req.body?.branchId);
    const departmentId = await refExists(ctx, 'departments', req.body?.departmentId);
    // Empty employee number -> generated from the department code (OPS-0001), or EMP-0001 without one.
    const typed = str(req.body?.employeeNumber, 'employeeNumber', { max: 40, optional: true });
    if (typed && !/^[A-Za-z0-9_.-]+$/.test(typed)) throw new HttpError(400, 'invalid_input', 'Employee number may only contain letters, digits, - _ .', { field: 'employeeNumber' });
    if (role === 'reception' && !branchId) throw new HttpError(400, 'reception_no_branch', 'Choose the branch whose QR code this reception screen shows.', { field: 'branchId' });
    const employeeNumber = typed || await nextEmployeeNumber(ctx, role === 'reception' ? null : departmentId, role === 'reception' ? 'RCP' : undefined);
    const scheduleId = await refExists(ctx, 'schedules', req.body?.scheduleId);
    // Only Super Admins can authorise photo reviewers.
    const canReview = role === 'admin' && auth.user.role === 'super_admin' && req.body?.canReviewSelfies === true ? 1 : 0;
    if (await one(ctx.db, 'SELECT 1 FROM users WHERE email = ? OR employee_number = ?', email, employeeNumber)) {
      throw new HttpError(409, 'duplicate_user', 'An account with this email or employee number already exists.');
    }
    const password = tempPassword();
    const hash = await hashPassword(password, ctx.config.scryptN);
    const id = newId();
    const now = ctx.now();
    await run(
      ctx.db,
      `INSERT INTO users (id, employee_number, email, full_name, role, password_hash, must_change_password, branch_id, department_id, schedule_id,
        can_review_selfies, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      id,
      employeeNumber,
      email,
      fullName,
      role,
      hash,
      branchId,
      departmentId,
      scheduleId,
      canReview,
      now,
      now,
    );
    await audit(ctx, auth.actor, 'user.created', { type: 'user', id }, { role, email, employeeNumber, canReviewSelfies: !!canReview });
    res.status(201).json({ id, temporaryPassword: password });
  };
}
