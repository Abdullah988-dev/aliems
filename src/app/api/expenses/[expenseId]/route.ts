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

export async function DELETE(
  request: Request,
  context: { params: Promise<{ expenseId: string }> },
) {
  const limited = enforceApiRateLimit(request, "expenses:delete");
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
    const { expenseId } = await context.params;
    const validId = itemIdSchema.safeParse(expenseId);
    if (!validId.success) {
      return jsonError("Invalid expense ID.", 400);
    }

    const db = await getDb();
    await db.deleteExpense(session.tenantId, validId.data);
    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json({ overview });
  } catch (err) {
    const status =
      err instanceof Error && /not found/i.test(err.message) ? 404 : 400;
    return safeApiError(
      err,
      "Failed to delete expense record.",
      status,
      "DELETE /api/expenses/[expenseId]",
    );
  }
}

