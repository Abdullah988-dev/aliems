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
import { formatZodError, settlementSchema } from "@/lib/validation";

export async function POST(request: Request) {
  const limited = enforceApiRateLimit(request, "settlements:post");
  if (limited) return limited;

  if (new URL(request.url).search) {
    return jsonError("Query parameters are not permitted on state-changing requests.", 400);
  }

  const { session, error } = await requireApiSession();
  if (error) return error;

  let guardRelease: (() => void) | null = null;
  try {
    const bodyRes = await readSafeJsonBody(request);
    if (!bodyRes.ok) return bodyRes.error;

    const parsed = settlementSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return jsonError(formatZodError(parsed.error), 400);
    }

    const data = parsed.data;
    const guard = claimIdempotencyGuard({
      tenantId: session.tenantId,
      scope: "settlements:post",
      idempotencyKey: request.headers.get("x-idempotency-key"),
      fingerprintPayload: data,
      fingerprintTtlMs: 12_000,
    });
    if (!guard.ok) {
      return jsonError(guard.error, 409);
    }
    guardRelease = guard.release;

    const db = await getDb();
    const result = await db.recordWeeklySettlement({
      tenantId: session.tenantId,
      userId: session.userId,
      settledAmount: data.settledAmount,
      weekLabel: data.weekLabel,
      recipientName: data.recipientName,
      settlementMethod: data.settlementMethod,
      reference: data.reference,
      notes: data.notes,
    });

    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json(
      {
        settlement: result.settlement,
        ledgerEntry: result.ledgerEntry,
        overview,
      },
      { status: 201 },
    );
  } catch (err) {
    guardRelease?.();
    return safeApiError(
      err,
      "Failed to record weekly settlement.",
      400,
      "POST /api/settlements",
    );
  }
}
