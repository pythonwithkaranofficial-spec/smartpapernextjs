import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { verifyAuthToken } from "@/lib/auth/middleware";
import { UserRepository } from "@/lib/db/user-repository";
import { UserSyncService } from "@/lib/auth/sync-service";
import { handleApiError, ValidationError } from "@/lib/errors";
import { getRazorpayCredentials } from "@/lib/razorpay";
import { applyRazorpayPayment } from "@/lib/payment-service";

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/**
 * Browser callback after Razorpay checkout: verifies the payment and upgrades the caller.
 * The same payment is also applied by /api/payment/webhook if this request never arrives
 * (tab closed, network lost); whichever runs first wins and the other is a no-op.
 */
export async function POST(req: NextRequest) {
  try {
    const authContext = await verifyAuthToken(req);
    const body = await req.json().catch(() => ({}));
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body as {
      razorpay_order_id?: string;
      razorpay_payment_id?: string;
      razorpay_signature?: string;
    };

    if (
      typeof razorpay_order_id !== "string" || !razorpay_order_id.startsWith("order_") ||
      typeof razorpay_payment_id !== "string" || !razorpay_payment_id ||
      typeof razorpay_signature !== "string" || !razorpay_signature
    ) {
      throw new ValidationError("Missing or invalid payment verification parameters");
    }

    // Signature check: proves Razorpay issued this payment for this order.
    const { keySecret } = getRazorpayCredentials();
    const expectedSignature = crypto
      .createHmac("sha256", keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");
    if (!timingSafeEqualStr(expectedSignature, razorpay_signature)) {
      throw new ValidationError("Payment signature verification failed", 400, "INVALID_SIGNATURE");
    }

    // The upgrade needs the account row; create it from the verified token if sign-in sync never ran.
    if (!(await UserRepository.findUserByFirebaseUid(authContext.uid))) {
      await UserSyncService.syncFirebaseUser({
        uid: authContext.uid,
        email: authContext.email || "",
        displayName: authContext.token.name || null,
        photoURL: authContext.token.picture || null,
        emailVerified: authContext.emailVerified || false,
        providerId: authContext.token.firebase?.sign_in_provider || "email",
      });
    }

    const result = await applyRazorpayPayment(razorpay_order_id, razorpay_payment_id, authContext.uid);
    const updatedUser = await UserRepository.findUserByFirebaseUid(authContext.uid);

    return NextResponse.json({
      success: true,
      data: updatedUser,
      ...(result.status === "already_processed" ? { alreadyProcessed: true } : {}),
    });
  } catch (error) {
    return handleApiError(error);
  }
}
