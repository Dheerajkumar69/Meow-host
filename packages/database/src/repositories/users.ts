import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { ConflictError, NotFoundError, type UserRole } from '@meowdeploy/shared';

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  totpEnabled: boolean;
  failedLoginAttempts: number;
  lockedUntil: string | null;
  disabledAt: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AuthUserRecord extends PublicUser {
  passwordHash: string;
  totpSecretEnc: string | null;
  totpLastStep: number | null;
  recoveryCodesJson: string | null;
}

interface RawUserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  role: UserRole;
  totp_secret_enc: string | null;
  totp_enabled: number;
  totp_last_step: number | null;
  recovery_codes_json: string | null;
  failed_login_attempts: number;
  locked_until: string | null;
  disabled_at: string | null;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

function toPublicUser(row: RawUserRow): PublicUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    totpEnabled: row.totp_enabled === 1,
    failedLoginAttempts: Number(row.failed_login_attempts),
    lockedUntil: row.locked_until,
    disabledAt: row.disabled_at,
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toAuthUser(row: RawUserRow): AuthUserRecord {
  return {
    ...toPublicUser(row),
    passwordHash: row.password_hash,
    totpSecretEnc: row.totp_secret_enc,
    totpLastStep: row.totp_last_step,
    recoveryCodesJson: row.recovery_codes_json,
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

export class UsersRepository {
  constructor(private readonly db: DatabaseSync) {}

  public count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
    return Number(row.count);
  }

  public create(input: {
    id?: string;
    email: string;
    displayName: string;
    passwordHash: string;
    role: UserRole;
  }): PublicUser {
    const id = input.id ?? generateId('usr');
    const now = new Date().toISOString();
    const email = input.email.trim().toLowerCase();

    try {
      this.db
        .prepare(
          `INSERT INTO users (id, email, display_name, password_hash, role, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, email, input.displayName.trim(), input.passwordHash, input.role, now, now);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictError(`A user with email '${email}' already exists.`);
      }
      throw err;
    }

    return this.findById(id)!;
  }

  public findById(id: string): PublicUser | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
      | RawUserRow
      | undefined;
    return row ? toPublicUser(row) : null;
  }

  public findAuthById(id: string): AuthUserRecord | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
      | RawUserRow
      | undefined;
    return row ? toAuthUser(row) : null;
  }

  public findAuthByEmail(email: string): AuthUserRecord | null {
    const row = this.db
      .prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE')
      .get(email.trim().toLowerCase()) as RawUserRow | undefined;
    return row ? toAuthUser(row) : null;
  }

  public list(): PublicUser[] {
    const rows = this.db
      .prepare('SELECT * FROM users ORDER BY created_at ASC')
      .all() as unknown as RawUserRow[];
    return rows.map(toPublicUser);
  }

  public updatePassword(id: string, passwordHash: string): void {
    const now = new Date().toISOString();
    const result = this.db
      .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(passwordHash, now, id);
    if (result.changes === 0) throw new NotFoundError('User', id);
  }

  public recordFailedLogin(id: string, lockedUntil: string | null): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE users
         SET failed_login_attempts = failed_login_attempts + 1,
             locked_until = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(lockedUntil, now, id);
  }

  public recordSuccessfulLogin(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE users
         SET failed_login_attempts = 0,
             locked_until = NULL,
             last_login_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(now, now, id);
  }

  public updateTotp(
    id: string,
    input: {
      totpSecretEnc: string | null;
      totpEnabled: boolean;
      totpLastStep?: number | null;
      recoveryCodesJson?: string | null;
    },
  ): void {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE users
         SET totp_secret_enc = ?,
             totp_enabled = ?,
             totp_last_step = COALESCE(?, totp_last_step),
             recovery_codes_json = COALESCE(?, recovery_codes_json),
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.totpSecretEnc,
        input.totpEnabled ? 1 : 0,
        input.totpLastStep ?? null,
        input.recoveryCodesJson ?? null,
        now,
        id,
      );
    if (result.changes === 0) throw new NotFoundError('User', id);
  }

  public updateTotpLastStep(id: string, step: number): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE users SET totp_last_step = ?, updated_at = ? WHERE id = ?')
      .run(step, now, id);
  }

  public claimTotpStep(id: string, step: number): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE users
         SET totp_last_step = ?, updated_at = ?
         WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)`,
      )
      .run(step, now, id, step);
    return Number(res.changes) === 1;
  }

  public updateRole(id: string, role: UserRole): void {
    const now = new Date().toISOString();
    const result = this.db
      .prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?')
      .run(role, now, id);
    if (result.changes === 0) throw new NotFoundError('User', id);
  }

  public countByRole(role: UserRole, activeOnly = false): number {
    const sql = activeOnly
      ? 'SELECT COUNT(*) AS count FROM users WHERE role = ? AND disabled_at IS NULL'
      : 'SELECT COUNT(*) AS count FROM users WHERE role = ?';
    const row = this.db.prepare(sql).get(role) as { count: number };
    return Number(row.count);
  }

  public updateProfile(id: string, patch: { displayName?: string }): PublicUser {
    const existing = this.findById(id);
    if (!existing) throw new NotFoundError('User', id);
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?')
      .run(patch.displayName !== undefined ? patch.displayName.trim() : existing.displayName, now, id);
    return this.findById(id)!;
  }

  public setDisabled(id: string, disabledAt: string | null): PublicUser {
    const now = new Date().toISOString();
    const result = this.db
      .prepare('UPDATE users SET disabled_at = ?, updated_at = ? WHERE id = ?')
      .run(disabledAt, now, id);
    if (result.changes === 0) throw new NotFoundError('User', id);
    return this.findById(id)!;
  }

  public updateRecoveryCodes(id: string, recoveryCodesJson: string | null): void {
    const now = new Date().toISOString();
    const result = this.db
      .prepare('UPDATE users SET recovery_codes_json = ?, updated_at = ? WHERE id = ?')
      .run(recoveryCodesJson, now, id);
    if (result.changes === 0) throw new NotFoundError('User', id);
  }
}
