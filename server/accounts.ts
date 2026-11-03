import type { Request, Response } from 'express';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { hashPassword, newId, randomToken } from './crypto.ts';
import { one, run } from './db.ts';
import { getAuth, oneOf, str, type Role } from './http.ts';

export const ROLES = ['employee', 'admin', 'super_admin'] as const;

/**
 * Who may create which accounts. Admins onboard employees only; letting them create Admins would let
 * an Admin hand themselves a second privileged account. Super Admins may create any role.
 */
export const CREATABLE_ROLES: Record<Role, readonly Role[]> = {
  employee: [],
  admin: ['employee'],
  super_admin: ROLES,
};

export function tempPassword(): string {
  // 18 chars from a random 16-byte value; shown once to the creator, must be changed at first sign-in.
  return randomToken(16).replace(/[-_]/g, 'x').slice(0, 18);
}

export function refExists(ctx: Ctx, table: 'branches' | 'departments' | 'schedules', id: unknown): string | null {
  if (id === null || id === undefined || id === '') return null;
  const row = one(ctx.db, `SELECT id FROM ${table} WHERE id = ?`, String(id));
  if (!row) throw new HttpError(400, 'invalid_reference', `Unknown ${table.slice(0, -1)}`, { field: table });
  return row.id;
}

/** POST handler shared by /api/admin/users and /api/super/users. Callers must require recent auth. */
export function createUserHandler(ctx: Ctx) {
  return async (req: Request, res: Response) => {
    const auth = getAuth(req);
    const role = oneOf(req.body?.role ?? 'employee', 'role', ROLES);
    if (!CREATABLE_ROLES[auth.user.role as Role].includes(role)) {
      audit(ctx, auth.actor, 'user.create_denied', { type: 'user', id: null }, { requestedRole: role });
      throw new HttpError(403, 'role_not_allowed', 'You can only create employee accounts.');
    }
    const email = str(req.body?.email, 'email', { max: 254 }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'invalid_input', 'Email is invalid', { field: 'email' });
    const fullName = str(req.body?.fullName, 'fullName', { max: 120 });
    const employeeNumber = str(req.body?.employeeNumber, 'employeeNumber', { max: 40 });
    if (!/^[A-Za-z0-9_.-]+$/.test(employeeNumber)) throw new HttpError(400, 'invalid_input', 'Employee number may only contain letters, digits, - _ .', { field: 'employeeNumber' });
    const branchId = refExists(ctx, 'branches', req.body?.branchId);
    const departmentId = refExists(ctx, 'departments', req.body?.departmentId);
    const scheduleId = refExists(ctx, 'schedules', req.body?.scheduleId);
    // Only Super Admins can authorise photo reviewers.
    const canReview = role === 'admin' && auth.user.role === 'super_admin' && req.body?.canReviewSelfies === true ? 1 : 0;
    if (one(ctx.db, 'SELECT 1 FROM users WHERE email = ? OR employee_number = ?', email, employeeNumber)) {
      throw new HttpError(409, 'duplicate_user', 'An account with this email or employee number already exists.');
    }
    const password = tempPassword();
    const hash = await hashPassword(password, ctx.config.scryptN);
    const id = newId();
    const now = ctx.now();
    run(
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
    audit(ctx, auth.actor, 'user.created', { type: 'user', id }, { role, email, employeeNumber, canReviewSelfies: !!canReview });
    res.status(201).json({ id, temporaryPassword: password });
  };
}
