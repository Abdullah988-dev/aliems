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
  editLedgerEntrySchema,
  formatZodError,
  itemIdSchema,
} from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ entryId: string }> },
) {
  const limited = enforceApiRateLimit(request, "ledger:edit", 60, 60 * 1000);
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
    const { entryId } = await context.params;
    const validId = itemIdSchema.safeParse(entryId);
    if (!validId.success) {
      return jsonError("Invalid ledger entry ID.", 400);
    }

    const bodyRes = await readSafeJsonBody(request);
    if (!bodyRes.ok) return bodyRes.error;

    const parsed = editLedgerEntrySchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return jsonError(formatZodError(parsed.error), 400);
    }

    const db = await getDb();
    const { ledgerEntry, auditLog } = await db.editLedgerEntry({
      tenantId: session.tenantId,
      userId: session.userId,
      entryId: validId.data,
      ...parsed.data,
    });

    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json({ ledgerEntry, auditLog, overview });
  } catch (err) {
    const status =
      err instanceof Error && /not found/i.test(err.message) ? 404 : 400;
    return safeApiError(
      err,
      "Failed to update ledger entry.",
      status,
      "PATCH /api/ledger/[entryId]",
    );
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ entryId: string }> },
) {
  const limited = enforceApiRateLimit(request, "ledger:delete", 30, 60 * 1000);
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
    const { entryId } = await context.params;
    const validId = itemIdSchema.safeParse(entryId);
    if (!validId.success) {
      return jsonError("Invalid ledger entry ID.", 400);
    }

    const db = await getDb();
    const { auditLog } = await db.deleteLedgerEntry({
      tenantId: session.tenantId,
      userId: session.userId,
      entryId: validId.data,
    });

    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json({ auditLog, overview });
  } catch (err) {
    const status =
      err instanceof Error && /not found/i.test(err.message) ? 404 : 400;
    return safeApiError(
      err,
      "Failed to delete ledger entry.",
      status,
      "DELETE /api/ledger/[entryId]",
    );
  }
}

