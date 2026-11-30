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
import { commitBillSchema, formatZodError } from "@/lib/validation";

export async function POST(request: Request) {
  const limited = enforceApiRateLimit(request, "commit-bill:post");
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

    const parsed = commitBillSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return jsonError(formatZodError(parsed.error), 400);
    }

    const data = parsed.data;
    const guard = claimIdempotencyGuard({
      tenantId: session.tenantId,
      scope: "inventory:commit-bill",
      idempotencyKey: request.headers.get("x-idempotency-key"),
      fingerprintPayload: {
        supplierName: data.supplierName || "",
        billDate: data.billDate || "",
        oldBalance: data.oldBalance ?? 0,
        billTotal: data.billTotal ?? 0,
        items: data.items,
      },
      fingerprintTtlMs: 30_000,
    });
    if (!guard.ok) {
      return jsonError(guard.error, 409);
    }
    guardRelease = guard.release;
    let parsedOldBalance: number | undefined;
    if (
      data.oldBalance !== undefined &&
      data.oldBalance !== null &&
      String(data.oldBalance).trim() !== ""
    ) {
      parsedOldBalance = Number(data.oldBalance);
      if (!Number.isFinite(parsedOldBalance) || parsedOldBalance < 0) {
        return jsonError("Supplier old balance must be a non-negative number.");
      }
    }

    const db = await getDb();
    const summary = await db.commitScannedBill({
      tenantId: session.tenantId,
      userId: session.userId,
      supplierName: data.supplierName,
      billDate: data.billDate,
      oldBalance: parsedOldBalance,
      items: data.items,
    });

    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json({ summary, overview }, { status: 201 });
  } catch (err) {
    guardRelease?.();
    return safeApiError(
      err,
      "Failed to save scanned bill to stock.",
      400,
      "POST /api/inventory/commit-bill",
    );
  }
}
