import { executeSql, getTursoClient, queryOne, queryRows } from '../turso';
import { DatabaseError } from '../errors';
import { DatabaseUser, PaperHistoryRecord, CreatePaperHistoryInput } from '@/types/db';
import { UserRole, UserPlan } from '@/types/auth';

let schemaEnsured: Promise<void> | null = null;

const ADDITIVE_MIGRATIONS: { name: string; sql: string }[] = [
  { name: 'users.plan_expires_at', sql: `ALTER TABLE users ADD COLUMN plan_expires_at TEXT` },
  { name: 'payments.order_id', sql: `ALTER TABLE payments ADD COLUMN order_id TEXT` },
  { name: 'payments.plan', sql: `ALTER TABLE payments ADD COLUMN plan TEXT` },
  { name: 'payments.refunded_amount', sql: `ALTER TABLE payments ADD COLUMN refunded_amount REAL DEFAULT 0` },
  { name: 'payments.refunded_at', sql: `ALTER TABLE payments ADD COLUMN refunded_at TEXT` },
  { name: 'payments.refund_failed_at', sql: `ALTER TABLE payments ADD COLUMN refund_failed_at TEXT` },
];

/**
 * Lazily applies additive schema migrations to existing databases (idempotent).
 * - users.plan_expires_at: expiry for time-limited paid plans (NULL = no expiry).
 * - payments.order_id / payments.plan: which Razorpay order and plan a payment paid for.
 * - payments.refunded_amount / refunded_at / refund_failed_at: refunds reported by Razorpay.
 */
export function ensureSchema(): Promise<void> {
  if (!schemaEnsured) {
    schemaEnsured = (async () => {
      for (const migration of ADDITIVE_MIGRATIONS) {
        try {
          await executeSql(migration.sql);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/duplicate column/i.test(msg)) {
            console.warn(`[ensureSchema] ${migration.name} migration skipped:`, msg);
          }
        }
      }
    })();
  }
  return schemaEnsured;
}

export type ApplyPaidPlanResult = 'applied' | 'duplicate';
export type RecordRefundResult = 'not_found' | 'unchanged' | 'updated';

function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(msg);
}

/** Placeholder email for accounts without one (phone/anonymous); keeps users.email UNIQUE NOT NULL satisfied. */
export function placeholderEmailFor(firebaseUid: string): string {
  return `no-email+${firebaseUid}@users.invalid`;
}

export class UserRepository {
  /**
   * Find a user record by Firebase UID
   */
  static async findUserByFirebaseUid(firebaseUid: string): Promise<DatabaseUser | null> {
    await ensureSchema();
    return queryOne<DatabaseUser>({
      sql: `SELECT * FROM users WHERE firebase_uid = ? LIMIT 1`,
      args: [firebaseUid],
    });
  }

  /**
   * Find a user record by Email Address
   */
  static async findUserByEmail(email: string): Promise<DatabaseUser | null> {
    await ensureSchema();
    return queryOne<DatabaseUser>({
      sql: `SELECT * FROM users WHERE email = ? LIMIT 1`,
      args: [email],
    });
  }

  /**
   * Insert new user record into Turso DB
   */
  static async createUser(user: Partial<DatabaseUser> & { firebase_uid: string; email: string }): Promise<DatabaseUser> {
    await ensureSchema();
    const id = user.id || crypto.randomUUID();
    const email = user.email?.trim() ? user.email.trim().toLowerCase() : placeholderEmailFor(user.firebase_uid);
    const name = user.name || null;
    const photoUrl = user.photo_url || null;
    const provider = user.provider || 'email';
    const emailVerified = user.email_verified ? 1 : 0;
    const role = user.role || 'USER';
    const plan = user.plan || 'FREE';
    const now = new Date().toISOString();

    await executeSql({
      sql: `INSERT INTO users (id, firebase_uid, name, email, photo_url, provider, email_verified, role, plan, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [id, user.firebase_uid, name, email, photoUrl, provider, emailVerified, role, plan, now, now],
    });

    const created = await this.findUserByFirebaseUid(user.firebase_uid);
    if (!created) {
      throw new Error('Failed to create user in database');
    }
    return created;
  }

  /**
   * Update existing user details
   */
  static async updateUser(firebaseUid: string, updates: Partial<DatabaseUser>): Promise<DatabaseUser | null> {
    await ensureSchema();
    const fields: string[] = [];
    const args: (string | number | null)[] = [];

    if (updates.name !== undefined) {
      fields.push('name = ?');
      args.push(updates.name);
    }
    if (updates.photo_url !== undefined) {
      fields.push('photo_url = ?');
      args.push(updates.photo_url);
    }
    if (updates.email_verified !== undefined) {
      fields.push('email_verified = ?');
      args.push(updates.email_verified ? 1 : 0);
    }
    if (updates.role !== undefined) {
      fields.push('role = ?');
      args.push(updates.role);
    }
    if (updates.plan !== undefined) {
      fields.push('plan = ?');
      args.push(updates.plan);
    }
    if (updates.plan_expires_at !== undefined) {
      fields.push('plan_expires_at = ?');
      args.push(updates.plan_expires_at);
    }
    if (updates.email !== undefined && updates.email.trim()) {
      fields.push('email = ?');
      args.push(updates.email.trim().toLowerCase());
    }

    if (fields.length === 0) {
      return this.findUserByFirebaseUid(firebaseUid);
    }

    fields.push('updated_at = ?');
    args.push(new Date().toISOString());

    args.push(firebaseUid);

    await executeSql({
      sql: `UPDATE users SET ${fields.join(', ')} WHERE firebase_uid = ?`,
      args,
    });

    return this.findUserByFirebaseUid(firebaseUid);
  }

  /**
   * Move all rows owned by `oldUid` to `newUid` (Firebase account re-created with the same verified email).
   */
  static async relinkFirebaseUid(oldUid: string, newUid: string): Promise<void> {
    for (const table of ['users', 'daily_usage', 'paper_history', 'subscriptions', 'payments']) {
      await executeSql({
        sql: `UPDATE ${table} SET firebase_uid = ? WHERE firebase_uid = ?`,
        args: [newUid, oldUid],
      });
    }
  }

  /**
   * Update User Plan
   */
  static async updatePlan(firebaseUid: string, plan: UserPlan, expiresAt: string | null = null): Promise<DatabaseUser | null> {
    return this.updateUser(firebaseUid, { plan, plan_expires_at: plan === 'FREE' ? null : expiresAt });
  }

  /**
   * Update User Role
   */
  static async updateRole(firebaseUid: string, role: UserRole): Promise<DatabaseUser | null> {
    return this.updateUser(firebaseUid, { role });
  }

  /**
   * Delete User record
   */
  static async deleteUser(firebaseUid: string): Promise<boolean> {
    for (const table of ['daily_usage', 'paper_history', 'subscriptions', 'users']) {
      await executeSql({
        sql: `DELETE FROM ${table} WHERE firebase_uid = ?`,
        args: [firebaseUid],
      });
    }
    return true;
  }

  /**
   * Helper to format today's date string (YYYY-MM-DD)
   */
  private static getTodayDateString(): string {
    return new Date().toISOString().split('T')[0];
  }

  /**
   * Get daily usage record for user on date
   */
  static async getDailyUsage(firebaseUid: string, date?: string): Promise<number> {
    const targetDate = date || this.getTodayDateString();
    const row = await queryOne<{ papers_generated: number }>({
      sql: `SELECT papers_generated FROM daily_usage WHERE firebase_uid = ? AND date = ? LIMIT 1`,
      args: [firebaseUid, targetDate],
    });
    return row?.papers_generated || 0;
  }

  /**
   * Atomically increment the daily usage counter (single upsert, no read-then-write race).
   */
  static async incrementDailyUsage(firebaseUid: string, date?: string): Promise<number> {
    const targetDate = date || this.getTodayDateString();
    const row = await queryOne<{ papers_generated: number }>({
      sql: `INSERT INTO daily_usage (id, firebase_uid, date, papers_generated) VALUES (?, ?, ?, 1)
            ON CONFLICT(firebase_uid, date) DO UPDATE SET papers_generated = papers_generated + 1
            RETURNING papers_generated`,
      args: [crypto.randomUUID(), firebaseUid, targetDate],
    });
    return row?.papers_generated ?? 1;
  }

  /**
   * Atomically consume one generation from today's quota.
   * Returns the new count, or null if the user has already reached `limit`.
   */
  static async tryConsumeDailyUsage(firebaseUid: string, limit: number, date?: string): Promise<number | null> {
    const targetDate = date || this.getTodayDateString();
    if (limit <= 0) return null;
    const row = await queryOne<{ papers_generated: number }>({
      sql: `INSERT INTO daily_usage (id, firebase_uid, date, papers_generated) VALUES (?, ?, ?, 1)
            ON CONFLICT(firebase_uid, date) DO UPDATE SET papers_generated = papers_generated + 1
            WHERE papers_generated < ?
            RETURNING papers_generated`,
      args: [crypto.randomUUID(), firebaseUid, targetDate, limit],
    });
    return row ? row.papers_generated : null;
  }

  /**
   * Give back one generation (e.g. when the AI call failed after quota was consumed).
   */
  static async refundDailyUsage(firebaseUid: string, date?: string): Promise<void> {
    const targetDate = date || this.getTodayDateString();
    await executeSql({
      sql: `UPDATE daily_usage SET papers_generated = MAX(papers_generated - 1, 0) WHERE firebase_uid = ? AND date = ?`,
      args: [firebaseUid, targetDate],
    });
  }

  /**
   * Reset daily usage counter for a given date
   */
  static async resetDailyUsage(firebaseUid: string, date?: string): Promise<void> {
    const targetDate = date || this.getTodayDateString();
    await executeSql({
      sql: `UPDATE daily_usage SET papers_generated = 0 WHERE firebase_uid = ? AND date = ?`,
      args: [firebaseUid, targetDate],
    });
  }

  /**
   * Insert record into paper_history
   */
  static async insertPaperHistory(input: CreatePaperHistoryInput): Promise<PaperHistoryRecord> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const paperJsonStr = typeof input.paper_json === 'string'
      ? input.paper_json
      : JSON.stringify(input.paper_json);

    await executeSql({
      sql: `INSERT INTO paper_history (id, firebase_uid, class, subject, paper_type, marks, difficulty, paper_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        input.firebase_uid,
        input.class,
        input.subject,
        input.paper_type,
        input.marks,
        input.difficulty,
        paperJsonStr,
        now,
      ],
    });

    return {
      id,
      firebase_uid: input.firebase_uid,
      class: input.class,
      subject: input.subject,
      paper_type: input.paper_type,
      marks: input.marks,
      difficulty: input.difficulty,
      paper_json: paperJsonStr,
      created_at: now,
    };
  }

  /**
   * Fetch Paper History list for a user
   */
  static async fetchPaperHistory(firebaseUid: string, limit = 20, offset = 0): Promise<PaperHistoryRecord[]> {
    const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 100) : 20;
    const safeOffset = Number.isFinite(offset) ? Math.max(Math.trunc(offset), 0) : 0;
    limit = safeLimit;
    offset = safeOffset;
    return queryRows<PaperHistoryRecord>({
      sql: `SELECT * FROM paper_history WHERE firebase_uid = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      args: [firebaseUid, limit, offset],
    });
  }

  /**
   * Find a payment by gateway transaction reference (used for idempotent verification)
   */
  static async findPaymentByReference(reference: string): Promise<{ firebase_uid: string; status: string } | null> {
    return queryOne<{ firebase_uid: string; status: string }>({
      sql: `SELECT firebase_uid, status FROM payments WHERE transaction_reference = ? LIMIT 1`,
      args: [reference],
    });
  }

  /**
   * Records a successful payment AND grants its plan in one write transaction, so a
   * payment can never be stored without its upgrade (or applied twice).
   * `computeExpiry` receives the user's current plan + expiry, read inside the transaction.
   * Returns 'duplicate' if this transaction_reference was already recorded.
   */
  static async recordPaymentAndApplyPlan(input: {
    firebase_uid: string;
    plan: UserPlan;
    gateway: string;
    amount: number;
    currency: string;
    transaction_reference: string;
    order_id: string;
    computeExpiry: (current: { plan: UserPlan; plan_expires_at: string | null }) => string | null;
  }): Promise<ApplyPaidPlanResult> {
    await ensureSchema();
    const tx = await getTursoClient().transaction('write');
    try {
      const existing = await tx.execute({
        sql: `SELECT 1 FROM payments WHERE transaction_reference = ? LIMIT 1`,
        args: [input.transaction_reference],
      });
      if (existing.rows.length > 0) {
        await tx.rollback();
        return 'duplicate';
      }

      const userRs = await tx.execute({
        sql: `SELECT plan, plan_expires_at FROM users WHERE firebase_uid = ? LIMIT 1`,
        args: [input.firebase_uid],
      });
      const userRow = userRs.rows[0] as unknown as { plan: UserPlan; plan_expires_at: string | null } | undefined;
      if (!userRow) {
        throw new DatabaseError('No user row for this payment', 409, 'USER_NOT_FOUND');
      }

      await tx.execute({
        sql: `INSERT INTO payments (id, firebase_uid, gateway, amount, currency, status, transaction_reference, order_id, plan, created_at)
              VALUES (?, ?, ?, ?, ?, 'SUCCESS', ?, ?, ?, CURRENT_TIMESTAMP)`,
        args: [
          crypto.randomUUID(),
          input.firebase_uid,
          input.gateway,
          input.amount,
          input.currency,
          input.transaction_reference,
          input.order_id,
          input.plan,
        ],
      });

      const expiresAt = input.computeExpiry({
        plan: userRow.plan,
        plan_expires_at: userRow.plan_expires_at ?? null,
      });
      await tx.execute({
        sql: `UPDATE users SET plan = ?, plan_expires_at = ?, updated_at = ? WHERE firebase_uid = ?`,
        args: [input.plan, expiresAt, new Date().toISOString(), input.firebase_uid],
      });

      await tx.commit();
      return 'applied';
    } catch (err) {
      await tx.rollback().catch(() => {});
      // A concurrent request (browser verify vs. webhook) recorded it first.
      if (isUniqueViolation(err)) return 'duplicate';
      if (err instanceof DatabaseError) throw err;
      console.error('[recordPaymentAndApplyPlan] transaction failed:', err);
      throw new DatabaseError(
        `Payment transaction failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      tx.close();
    }
  }

  /**
   * Records a refund outcome from Razorpay. `refunded_amount` is Razorpay's cumulative
   * amount actually refunded, so re-delivered or out-of-order events converge (idempotent).
   *
   * - outcome 'processed': status becomes REFUNDED (full) or PARTIALLY_REFUNDED. On the
   *   transition to fully refunded, the paid time is taken back: the plan duration is
   *   subtracted from the user's expiry if they are still on that plan, dropping them to
   *   FREE when nothing is left. Partial refunds leave the plan alone.
   * - outcome 'failed': the money was NOT returned, so the plan stays. refund_failed_at is
   *   set, and the status becomes REFUND_FAILED unless an earlier refund already succeeded.
   */
  static async recordRefund(input: {
    transaction_reference: string;
    refunded_amount: number;
    fully_refunded: boolean;
    outcome: 'processed' | 'failed';
    planDurationDays: (plan: UserPlan) => number | null;
  }): Promise<RecordRefundResult> {
    await ensureSchema();
    const tx = await getTursoClient().transaction('write');
    try {
      const rs = await tx.execute({
        sql: `SELECT firebase_uid, plan, status, refunded_amount, refund_failed_at FROM payments WHERE transaction_reference = ? LIMIT 1`,
        args: [input.transaction_reference],
      });
      const row = rs.rows[0] as unknown as
        | {
            firebase_uid: string;
            plan: UserPlan | null;
            status: string;
            refunded_amount: number | null;
            refund_failed_at: string | null;
          }
        | undefined;
      if (!row) {
        await tx.rollback();
        return 'not_found';
      }

      const failed = input.outcome === 'failed';
      const newStatus = input.fully_refunded
        ? 'REFUNDED'
        : input.refunded_amount > 0
          ? 'PARTIALLY_REFUNDED'
          : failed
            ? 'REFUND_FAILED'
            : row.status;
      const amountChanged = Number(row.refunded_amount || 0) !== input.refunded_amount;
      // The latest outcome wins: a failure sets the flag, a processed refund clears it.
      const failedFlagChanged = failed ? !row.refund_failed_at : !!row.refund_failed_at;
      if (newStatus === row.status && !amountChanged && !failedFlagChanged) {
        await tx.rollback();
        return 'unchanged';
      }

      const now = new Date().toISOString();
      await tx.execute({
        sql: `UPDATE payments
              SET status = ?, refunded_amount = ?,
                  refunded_at = CASE WHEN ? = 1 THEN ? ELSE refunded_at END,
                  refund_failed_at = ?
              WHERE transaction_reference = ?`,
        args: [
          newStatus,
          input.refunded_amount,
          amountChanged && input.refunded_amount > 0 ? 1 : 0,
          now,
          failed ? now : null,
          input.transaction_reference,
        ],
      });

      // Take back the paid time only once, on the transition to fully refunded.
      if (newStatus === 'REFUNDED' && row.status !== 'REFUNDED' && row.plan) {
        const userRs = await tx.execute({
          sql: `SELECT plan, plan_expires_at FROM users WHERE firebase_uid = ? LIMIT 1`,
          args: [row.firebase_uid],
        });
        const user = userRs.rows[0] as unknown as { plan: UserPlan; plan_expires_at: string | null } | undefined;
        const days = input.planDurationDays(row.plan);
        if (user && user.plan === row.plan && user.plan_expires_at && days) {
          const remainingEnd = new Date(user.plan_expires_at).getTime() - days * 24 * 60 * 60 * 1000;
          const now = new Date().toISOString();
          if (remainingEnd <= Date.now()) {
            await tx.execute({
              sql: `UPDATE users SET plan = 'FREE', plan_expires_at = NULL, updated_at = ? WHERE firebase_uid = ?`,
              args: [now, row.firebase_uid],
            });
          } else {
            await tx.execute({
              sql: `UPDATE users SET plan_expires_at = ?, updated_at = ? WHERE firebase_uid = ?`,
              args: [new Date(remainingEnd).toISOString(), now, row.firebase_uid],
            });
          }
        }
      }

      await tx.commit();
      return 'updated';
    } catch (err) {
      await tx.rollback().catch(() => {});
      if (err instanceof DatabaseError) throw err;
      console.error('[recordRefund] transaction failed:', err);
      throw new DatabaseError(`Refund transaction failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      tx.close();
    }
  }
}
