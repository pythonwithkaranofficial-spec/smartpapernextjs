import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { ValidationError } from "@/lib/errors";
import { applyRazorpayPayment, applyRazorpayRefund } from "@/lib/payment-service";

/**
 * Razorpay server-to-server webhook. Upgrades the account even when the browser never
 * reached /api/payment/verify (tab closed, network lost, UPI app switch).
 *
 * Razorpay dashboard -> Webhooks: URL https://<your-domain>/api/payment/webhook,
 * events `payment.captured`, `payment.authorized`, `order.paid`, `refund.processed` and
 * `refund.failed`, and a secret that is also set as RAZORPAY_WEBHOOK_SECRET on the server.
 *
 * Responses: 2xx = done or nothing to do (Razorpay stops retrying);
 * 5xx = temporary failure (Razorpay retries).
 */
const HANDLED_EVENTS = new Set(["payment.captured", "payment.authorized", "order.paid", "refund.processed", "refund.failed"]);

function signatureMatches(rawBody: string, signature: string, secret: string): boolean {
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function POST(req: NextRequest) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    console.error("[Razorpay Webhook] RAZORPAY_WEBHOOK_SECRET is not set; rejecting webhook.");
    return NextResponse.json({ ok: false, error: "Webhook not configured" }, { status: 503 });
  }

  const rawBody = await req.text();
  const signature = req.headers.get("x-razorpay-signature") || "";
  if (!signature || !signatureMatches(rawBody, signature, secret)) {
    return NextResponse.json({ ok: false, error: "Invalid signature" }, { status: 400 });
  }

  let event: {
    event?: string;
    payload?: {
      payment?: { entity?: { id?: string; order_id?: string } };
      refund?: { entity?: { id?: string; payment_id?: string } };
    };
  };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }

  if (!event.event || !HANDLED_EVENTS.has(event.event)) {
    return NextResponse.json({ ok: true, ignored: event.event || "unknown" });
  }

  if (event.event === "refund.processed" || event.event === "refund.failed") {
    const outcome = event.event === "refund.processed" ? "processed" : "failed";
    const refundedPaymentId = event.payload?.refund?.entity?.payment_id || event.payload?.payment?.entity?.id;
    if (!refundedPaymentId) return NextResponse.json({ ok: true, ignored: "no payment" });
    try {
      const result = await applyRazorpayRefund(refundedPaymentId, outcome);
      console.log(`[Razorpay Webhook] ${event.event} ${refundedPaymentId}: ${result}`);
      return NextResponse.json({ ok: true, status: result });
    } catch (error) {
      console.error(`[Razorpay Webhook] ${event.event} ${refundedPaymentId} failed, Razorpay will retry:`, error);
      return NextResponse.json({ ok: false, error: "Temporary failure" }, { status: 500 });
    }
  }

  const paymentId = event.payload?.payment?.entity?.id;
  const orderId = event.payload?.payment?.entity?.order_id;
  if (!paymentId || !orderId || !orderId.startsWith("order_")) {
    // Payments outside our order flow (e.g. payment links) are not ours to apply.
    return NextResponse.json({ ok: true, ignored: "no order" });
  }

  try {
    const result = await applyRazorpayPayment(orderId, paymentId);
    console.log(`[Razorpay Webhook] ${event.event} ${paymentId}: ${result.status} (${result.firebaseUid})`);
    return NextResponse.json({ ok: true, status: result.status });
  } catch (error) {
    if (error instanceof ValidationError) {
      // Permanent: retrying this event cannot help. (For PAYMENT_NOT_CAPTURED, the
      // later payment.captured event applies the payment.)
      console.error(`[Razorpay Webhook] ${event.event} ${paymentId} not applied:`, error.code, error.message);
      return NextResponse.json({ ok: true, applied: false, reason: error.code });
    }
    console.error(`[Razorpay Webhook] ${event.event} ${paymentId} failed, Razorpay will retry:`, error);
    return NextResponse.json({ ok: false, error: "Temporary failure" }, { status: 500 });
  }
}
