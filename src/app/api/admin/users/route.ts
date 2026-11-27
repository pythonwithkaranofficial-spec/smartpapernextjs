import { NextRequest, NextResponse } from 'next/server';
import { verifyAuthToken } from '@/lib/auth/middleware';
import { UserRepository } from '@/lib/db/user-repository';
import { computePlanExpiry, isAdminUser, isSuperAdminEmail, isTrustedSuperAdmin } from '@/lib/auth/helpers';
import { AuthenticatedRequestContext } from '@/lib/auth/middleware';
import { queryRows } from '@/lib/turso';
import { DatabaseUser } from '@/types/db';
import { UserRole, UserPlan } from '@/types/auth';
import { handleApiError, AuthError, ValidationError } from '@/lib/errors';

interface AdminPaymentRow {
  id: string;
  firebase_uid: string;
  amount: number;
  currency: string;
  status: string;
  plan: string | null;
  order_id: string | null;
  transaction_reference: string;
  refunded_amount: number | null;
  refunded_at: string | null;
  refund_failed_at: string | null;
  created_at: string;
  user_email: string | null;
  user_name: string | null;
}

const VALID_PLANS: UserPlan[] = ['FREE', 'PRO', 'PREMIUM', 'ENTERPRISE'];

/**
 * Resolve the caller and require admin rights. Super-admin status is derived from the
 * Firebase-verified token email, never from an unverified DB value.
 */
async function requireAdmin(authContext: AuthenticatedRequestContext): Promise<{ caller: DatabaseUser; callerIsSuperAdmin: boolean }> {
  let caller = await UserRepository.findUserByFirebaseUid(authContext.uid);
  if (!caller) {
    throw new AuthError('User account not found', 404, 'NOT_FOUND');
  }

  const callerIsSuperAdmin = isTrustedSuperAdmin(authContext.email, authContext.emailVerified);

  // Auto-lock verified Super Admin accounts to ADMIN role
  if (callerIsSuperAdmin && caller.role !== 'ADMIN') {
    caller = (await UserRepository.updateRole(caller.firebase_uid, 'ADMIN')) || caller;
  }

  if (!callerIsSuperAdmin && !isAdminUser(caller)) {
    throw new AuthError('Admin privileges required', 403, 'FORBIDDEN');
  }

  return { caller, callerIsSuperAdmin };
}

export async function GET(req: NextRequest) {
  try {
    const authContext = await verifyAuthToken(req);
    await requireAdmin(authContext);

    const users = await queryRows<DatabaseUser>({
      sql: `SELECT * FROM users ORDER BY created_at DESC`,
    });

    const todayStr = new Date().toISOString().split('T')[0];
    const usageRows = await queryRows<{ total: number }>({
      sql: `SELECT SUM(papers_generated) as total FROM daily_usage WHERE date = ?`,
      args: [todayStr],
    });

    const papersToday = usageRows[0]?.total || 0;

    // Payments: recent list plus totals over all successful payments.
    const payments = await queryRows<AdminPaymentRow>({
      sql: `SELECT p.id, p.firebase_uid, p.amount, p.currency, p.status, p.plan, p.order_id,
                   p.transaction_reference, p.refunded_amount, p.refunded_at, p.refund_failed_at, p.created_at, u.email AS user_email, u.name AS user_name
            FROM payments p
            LEFT JOIN users u ON u.firebase_uid = p.firebase_uid
            ORDER BY p.created_at DESC
            LIMIT 200`,
    });
    const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    // Revenue is net of refunds; fully refunded payments do not count as paid orders.
    const totals = await queryRows<{
      count: number;
      revenue: number | null;
      count30d: number;
      revenue30d: number | null;
      refundCount: number;
      refunded: number | null;
      refundFailed: number;
    }>({
      sql: `SELECT SUM(CASE WHEN status != 'REFUNDED' THEN 1 ELSE 0 END) AS count,
                   SUM(amount - COALESCE(refunded_amount, 0)) AS revenue,
                   SUM(CASE WHEN created_at >= ? AND status != 'REFUNDED' THEN 1 ELSE 0 END) AS count30d,
                   SUM(CASE WHEN created_at >= ? THEN amount - COALESCE(refunded_amount, 0) ELSE 0 END) AS revenue30d,
                   SUM(CASE WHEN COALESCE(refunded_amount, 0) > 0 THEN 1 ELSE 0 END) AS refundCount,
                   SUM(COALESCE(refunded_amount, 0)) AS refunded,
                   SUM(CASE WHEN refund_failed_at IS NOT NULL THEN 1 ELSE 0 END) AS refundFailed
            FROM payments WHERE status IN ('SUCCESS', 'PARTIALLY_REFUNDED', 'REFUNDED', 'REFUND_FAILED')`,
      args: [since30d, since30d],
    });
    const t = totals[0];

    return NextResponse.json({
      success: true,
      data: {
        users,
        stats: {
          totalUsers: users.length,
          papersGeneratedToday: papersToday,
          proUsers: users.filter((u) => u.plan === 'PRO').length,
          premiumUsers: users.filter((u) => u.plan === 'PREMIUM').length,
          admins: users.filter((u) => u.role === 'ADMIN').length,
        },
        payments,
        paymentStats: {
          paidOrders: Number(t?.count || 0),
          revenueInr: Number(t?.revenue || 0),
          paidOrders30d: Number(t?.count30d || 0),
          revenueInr30d: Number(t?.revenue30d || 0),
          refunds: Number(t?.refundCount || 0),
          refundedInr: Number(t?.refunded || 0),
          refundsFailed: Number(t?.refundFailed || 0),
        },
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authContext = await verifyAuthToken(req);
    const { caller, callerIsSuperAdmin } = await requireAdmin(authContext);

    const body = await req.json();
    const { targetFirebaseUid, action, role, plan } = body;

    if (typeof targetFirebaseUid !== 'string' || !targetFirebaseUid || typeof action !== 'string') {
      throw new ValidationError('Missing targetFirebaseUid or action');
    }

    const targetUser = await UserRepository.findUserByFirebaseUid(targetFirebaseUid);
    if (!targetUser) {
      throw new ValidationError('Target user not found', 404, 'NOT_FOUND');
    }
    // Regular admins cannot modify other admins or themselves; only verified super-admins can.
    if (!callerIsSuperAdmin && (targetUser.role === 'ADMIN' || targetUser.firebase_uid === caller.firebase_uid)) {
      throw new AuthError('Only Super-Admin accounts may modify admin accounts', 403, 'SUPER_ADMIN_REQUIRED');
    }

    if (action === 'update_role') {
      // EXCLUSIVE RULE: Only Super Admin accounts can assign or remove ADMIN role
      if (!callerIsSuperAdmin) {
        throw new AuthError(
          'Permission Denied: Only Super-Admin accounts may promote or demote Admin accounts.',
          403,
          'SUPER_ADMIN_REQUIRED'
        );
      }

      if (!role || (role !== 'USER' && role !== 'ADMIN')) {
        throw new ValidationError('Invalid role specified');
      }

      // Prevent demoting a Super Admin account
      if (targetUser && isSuperAdminEmail(targetUser.email) && role !== 'ADMIN') {
        throw new ValidationError('Super-Admin accounts are permanently locked as ADMIN and cannot be demoted.');
      }

      await UserRepository.updateRole(targetFirebaseUid, role as UserRole);
    } else if (action === 'update_plan') {
      if (!VALID_PLANS.includes(plan)) {
        throw new ValidationError('Invalid plan specified');
      }
      // Admin-granted paid plans follow the normal plan duration.
      await UserRepository.updatePlan(targetFirebaseUid, plan as UserPlan, computePlanExpiry(plan as UserPlan));
    } else if (action === 'delete_user') {
      if (targetUser && isSuperAdminEmail(targetUser.email)) {
        throw new ValidationError('Super-Admin accounts cannot be deleted.');
      }
      await UserRepository.deleteUser(targetFirebaseUid);
    } else {
      throw new ValidationError('Unsupported action');
    }

    const updatedUser = await UserRepository.findUserByFirebaseUid(targetFirebaseUid);

    return NextResponse.json({
      success: true,
      data: updatedUser || { deleted: true },
    });
  } catch (error) {
    return handleApiError(error);
  }
}
