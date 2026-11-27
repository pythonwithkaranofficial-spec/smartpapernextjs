import { RecordRefundResult, UserRepository } from './db/user-repository';
import { AppError, ValidationError } from './errors';
import { PLAN_DURATION_DAYS, PLAN_PRICES_INR, computePlanExpiry } from './auth/helpers';
import { getRazorpayClient } from './razorpay';
import { UserPlan } from '@/types/auth';

export const PURCHASABLE_PLANS: UserPlan[] = ['PRO', 'PREMIUM', 'ENTERPRISE'];

export interface ApplyPaymentResult {
  status: 'applied' | 'already_processed';
  firebaseUid: string;
  /** Plan granted by this payment; null when it had already been recorded earlier. */
  plan: UserPlan | null;
}

/**
 * Expiry for a newly paid plan: renewing the same plan early extends from the
 * current expiry; anything else starts now.
 */
function expiryAfterPurchase(plan: UserPlan, current: { plan: UserPlan; plan_expires_at: string | null }): string | null {
  const currentExpiry =
    current.plan === plan && current.plan_expires_at ? new Date(current.plan_expires_at) : null;
  const base = currentExpiry && currentExpiry.getTime() > Date.now() ? currentExpiry : new Date();
  return computePlanExpiry(plan, base);
}

/**
 * Applies a Razorpay payment to the account that created its order. Shared by the
 * browser callback (/api/payment/verify) and the server-to-server webhook, so a user
 * who closes the tab after paying is still upgraded.
 *
 * Every fact used (owner, plan, amount, status) is read from Razorpay's own order
 * and payment records. Safe to call any number of times for the same payment.
 *
 * @param callerUid when set (browser flow), the order must belong to this user.
 */
export async function applyRazorpayPayment(
  orderId: string,
  paymentId: string,
  callerUid?: string
): Promise<ApplyPaymentResult> {
  const existing = await UserRepository.findPaymentByReference(paymentId);
  if (existing) {
    if (callerUid && existing.firebase_uid !== callerUid) {
      throw new ValidationError('This payment belongs to another account', 403, 'PAYMENT_OWNERSHIP_MISMATCH');
    }
    return { status: 'already_processed', firebaseUid: existing.firebase_uid, plan: null };
  }

  const razorpay = getRazorpayClient();
  let order;
  let payment;
  try {
    order = await razorpay.orders.fetch(orderId);
    payment = await razorpay.payments.fetch(paymentId);
  } catch (rzpErr) {
    console.error('[Razorpay Fetch Error]:', rzpErr);
    throw new AppError(
      'Could not confirm the payment with Razorpay. Please contact support if you were charged.',
      502,
      'PAYMENT_GATEWAY_ERROR'
    );
  }

  const notes = (order.notes || {}) as Record<string, string>;
  const plan = notes.target_plan as UserPlan;
  const ownerUid = notes.firebase_uid;

  if (!ownerUid) {
    throw new ValidationError('Order has no account attached', 400, 'PAYMENT_OWNER_MISSING');
  }
  if (callerUid && ownerUid !== callerUid) {
    throw new ValidationError('This order belongs to another account', 403, 'PAYMENT_OWNERSHIP_MISMATCH');
  }
  if (!PURCHASABLE_PLANS.includes(plan)) {
    throw new ValidationError('Order does not reference a valid plan');
  }
  const expectedAmount = PLAN_PRICES_INR[plan] * 100;
  if (Number(order.amount) !== expectedAmount || order.currency !== 'INR') {
    throw new ValidationError('Order amount does not match the plan price');
  }
  if (payment.order_id !== orderId || Number(payment.amount) !== expectedAmount) {
    throw new ValidationError('Payment does not match the order');
  }

  // Ensure funds are captured (capture if only authorized).
  if (payment.status === 'authorized') {
    try {
      payment = await razorpay.payments.capture(paymentId, expectedAmount, 'INR');
    } catch (capErr) {
      console.error('[Razorpay Capture Error]:', capErr);
      // A concurrent caller may have captured it already: re-read before giving up.
      try {
        payment = await razorpay.payments.fetch(paymentId);
      } catch {
        /* keep the authorized record; reported below */
      }
    }
  }
  if (payment.status !== 'captured') {
    throw new ValidationError('Payment is not completed yet', 402, 'PAYMENT_NOT_CAPTURED');
  }

  const result = await UserRepository.recordPaymentAndApplyPlan({
    firebase_uid: ownerUid,
    plan,
    gateway: 'RAZORPAY',
    amount: expectedAmount / 100,
    currency: 'INR',
    transaction_reference: paymentId,
    order_id: orderId,
    computeExpiry: (current) => expiryAfterPurchase(plan, current),
  });

  return {
    status: result === 'applied' ? 'applied' : 'already_processed',
    firebaseUid: ownerUid,
    plan,
  };
}

/**
 * Syncs a payment's refund state from Razorpay (`refund.processed` / `refund.failed` webhooks).
 * Reads the payment's cumulative `amount_refunded` from Razorpay, so re-delivered or
 * out-of-order events always converge on the right total.
 */
export async function applyRazorpayRefund(
  paymentId: string,
  outcome: 'processed' | 'failed'
): Promise<RecordRefundResult> {
  let payment;
  try {
    payment = await getRazorpayClient().payments.fetch(paymentId);
  } catch (rzpErr) {
    console.error('[Razorpay Fetch Error]:', rzpErr);
    throw new AppError('Could not read the payment from Razorpay.', 502, 'PAYMENT_GATEWAY_ERROR');
  }

  const amountPaise = Number(payment.amount) || 0;
  const refundedPaise = Number(payment.amount_refunded) || 0;
  const fullyRefunded = payment.refund_status === 'full' || (amountPaise > 0 && refundedPaise >= amountPaise);

  return UserRepository.recordRefund({
    transaction_reference: paymentId,
    refunded_amount: refundedPaise / 100,
    fully_refunded: fullyRefunded,
    outcome,
    planDurationDays: (plan) => PLAN_DURATION_DAYS[plan],
  });
}

/** Rank of each plan's ongoing value, used to spot purchases that would replace a better plan. */
const PLAN_TIER: Record<UserPlan, number> = { FREE: 0, PRO: 1, PREMIUM: 2, ENTERPRISE: 3 };

/**
 * Returns a user-facing reason when buying `target` would throw away paid time on the
 * user's current, still-active plan; null when the purchase is fine.
 * (Paid plans replace each other; they do not stack.)
 */
export function purchaseConflict(
  current: { plan: UserPlan; plan_expires_at?: string | null } | null,
  target: UserPlan
): string | null {
  if (!current || current.plan === 'FREE' || current.plan === target) return null;

  const currentEnd = current.plan_expires_at ? new Date(current.plan_expires_at).getTime() : Infinity;
  if (currentEnd <= Date.now()) return null;

  const targetEnd = new Date(computePlanExpiry(target) || 0).getTime();
  if (targetEnd < currentEnd || PLAN_TIER[target] < PLAN_TIER[current.plan]) {
    const until = Number.isFinite(currentEnd)
      ? ` until ${new Date(currentEnd).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}`
      : '';
    return `You already have an active ${current.plan} plan${until}. Buying ${target} would replace it and you would lose the remaining time.`;
  }
  return null;
}
