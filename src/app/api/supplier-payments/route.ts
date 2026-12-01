import { NextResponse } from "next/server";
import {
  jsonError,
  readSafeJsonBody,
  requireApiSession,
  safeApiError,
} from "@/lib/api-helpers";
import { getDb } from "@/lib/db";
import { claimIdempotencyGuard } from "@/lib/idempotency";
import { enforceApiRateLimit } from "@/lib/rate-limit";
import { createSupplierPaymentSchema, formatZodError } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const limited = enforceApiRateLimit(request, "supplier-payments:get");
  if (limited) return limited;

  const { session, error } = await requireApiSession();
  if (error) return error;

  try {
    const db = await getDb();
    const [weeklyCycles, supplierPayments] = await Promise.all([
      db.listWeeklyCycles(session.tenantId),
      db.listSupplierPayments(session.tenantId),
    ]);
    return NextResponse.json({ weeklyCycles, supplierPayments });
  } catch (err) {
    return safeApiError(
      err,
      "Unable to load supplier payment ledger.",
      500,
      "GET /api/supplier-payments",
    );
  }
}

export async function POST(request: Request) {
  const limited = enforceApiRateLimit(request, "supplier-payments:post");
  if (limited) return limited;

  if (new URL(request.url).search) {
    return jsonError(
      "Query parameters are not permitted on state-changing requests.",
      400,
    );
  }

  const { session, error } = await requireApiSession();
  if (error) return error;

  let guardRelease: (() => void) | null = null;
  try {
    const bodyRes = await readSafeJsonBody(request);
    if (!bodyRes.ok) return bodyRes.error;

    const parsed = createSupplierPaymentSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return jsonError(formatZodError(parsed.error), 400);
    }

    const data = parsed.data;
    const guard = claimIdempotencyGuard({
      tenantId: session.tenantId,
      scope: "supplier-payments:create",
      idempotencyKey: request.headers.get("x-idempotency-key"),
      fingerprintPayload: data,
      fingerprintTtlMs: 12_000,
    });
    if (!guard.ok) {
      return jsonError(guard.error, 409);
    }
    guardRelease = guard.release;

    const db = await getDb();
    const payment = await db.createSupplierPayment({
      tenantId: session.tenantId,
      userId: session.userId,
      supplierId: data.supplierId,
      partyName: data.partyName,
      amount: data.amount,
      paymentDate: data.paymentDate,
      paymentMode: data.paymentMode,
      weekCycleId: data.weekCycleId,
      notes: data.notes,
    });

    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json({ payment, overview }, { status: 201 });
  } catch (err) {
    guardRelease?.();
    return safeApiError(
      err,
      "Failed to record supplier payment.",
      400,
      "POST /api/supplier-payments",
    );
  }
}

