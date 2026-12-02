import { NextResponse } from "next/server";
import {
  jsonError,
  requireApiSession,
  requireRole,
  safeApiError,
} from "@/lib/api-helpers";
import { getDb } from "@/lib/db";
import { enforceApiRateLimit } from "@/lib/rate-limit";
import { itemIdSchema } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ saleId: string }> },
) {
  const limited = enforceApiRateLimit(request, "sales:delete", 30, 60 * 1000);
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
    const { saleId } = await context.params;
    const validId = itemIdSchema.safeParse(saleId);
    if (!validId.success) {
      return jsonError("Invalid sale ID.", 400);
    }

    const db = await getDb();
    const { auditLog, restoredQty } = await db.deleteLedgerEntry({
      tenantId: session.tenantId,
      userId: session.userId,
      entryId: validId.data,
      expectedType: "SALE_DISPATCH",
    });

    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json({
      deletedSaleId: validId.data,
      restoredQty: restoredQty ?? 0,
      auditLog,
      overview,
    });
  } catch (err) {
    const status =
      err instanceof Error && /not found/i.test(err.message) ? 404 : 400;
    return safeApiError(
      err,
      "Failed to delete/return sale record.",
      status,
      "DELETE /api/sales/[saleId]",
    );
  }
}

