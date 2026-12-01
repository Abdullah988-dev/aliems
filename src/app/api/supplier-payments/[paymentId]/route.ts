import { NextResponse } from "next/server";
import {
  jsonError,
  readSafeJsonBody,
  requireApiSession,
  requireRole,
  safeApiError,
} from "@/lib/api-helpers";
import { getDb } from "@/lib/db";
import { enforceApiRateLimit } from "@/lib/rate-limit";
import {
  formatZodError,
  itemIdSchema,
  updateSupplierPaymentSchema,
} from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ paymentId: string }> },
) {
  const limited = enforceApiRateLimit(request, "supplier-payments:edit", 60, 60 * 1000);
  if (limited) return limited;

  if (new URL(request.url).search) {
    return jsonError(
      "Query parameters are not permitted on state-changing requests.",
      400,
    );
  }

  const { session, error } = await requireApiSession();
  if (error) return error;

  const roleErr = requireRole(session, ["owner"]);
  if (roleErr) return roleErr;

  try {
    const { paymentId } = await context.params;
    const validId = itemIdSchema.safeParse(paymentId);
    if (!validId.success) {
      return jsonError("Invalid supplier payment ID.", 400);
    }

    const bodyRes = await readSafeJsonBody(request);
    if (!bodyRes.ok) return bodyRes.error;

    const parsed = updateSupplierPaymentSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return jsonError(formatZodError(parsed.error), 400);
    }

    const db = await getDb();
    const { payment, auditLog } = await db.editSupplierPayment({
      tenantId: session.tenantId,
      userId: session.userId,
      paymentId: validId.data,
      ...parsed.data,
    });
    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json({ payment, auditLog, overview });
  } catch (err) {
    const status =
      err instanceof Error && /not found/i.test(err.message) ? 404 : 400;
    return safeApiError(
      err,
      "Failed to update supplier payment.",
      status,
      "PATCH /api/supplier-payments/[paymentId]",
    );
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ paymentId: string }> },
) {
  const limited = enforceApiRateLimit(request, "supplier-payments:delete");
  if (limited) return limited;

  if (new URL(request.url).search) {
    return jsonError(
      "Query parameters are not permitted on state-changing requests.",
      400,
    );
  }

  const { session, error } = await requireApiSession();
  if (error) return error;

  const roleErr = requireRole(session, ["owner"]);
  if (roleErr) return roleErr;

  try {
    const { paymentId } = await context.params;
    const validId = itemIdSchema.safeParse(paymentId);
    if (!validId.success) {
      return jsonError("Invalid supplier payment ID.", 400);
    }

    const db = await getDb();
    await db.deleteSupplierPayment(session.tenantId, validId.data, session.userId);
    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json({ overview });
  } catch (err) {
    const status =
      err instanceof Error && /not found/i.test(err.message) ? 404 : 400;
    return safeApiError(
      err,
      "Failed to delete supplier payment.",
      status,
      "DELETE /api/supplier-payments/[paymentId]",
    );
  }
}

