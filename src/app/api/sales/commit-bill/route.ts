import { NextResponse } from "next/server";
import { roundMoney } from "@/lib/accounting";
import {
  jsonError,
  readSafeJsonBody,
  requireApiSession,
  safeApiError,
} from "@/lib/api-helpers";
import { getDb } from "@/lib/db";
import { claimIdempotencyGuard } from "@/lib/idempotency";
import { enforceApiRateLimit } from "@/lib/rate-limit";
import { validateSaleBillCommit } from "@/lib/sale-bill-helpers";
import { commitSaleBillSchema, formatZodError } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const limited = enforceApiRateLimit(request, "sales:commit-bill", 30, 60 * 1000);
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

    const parsed = commitSaleBillSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return jsonError(formatZodError(parsed.error), 400);
    }

    const data = parsed.data;
    const guard = claimIdempotencyGuard({
      tenantId: session.tenantId,
      scope: "sales:commit-bill",
      idempotencyKey: request.headers.get("x-idempotency-key"),
      fingerprintPayload: {
        customerName: data.customerName || "",
        invoiceNumber: data.invoiceNumber || "",
        billDate: data.billDate || "",
        items: data.items,
      },
      fingerprintTtlMs: 30_000,
    });
    if (!guard.ok) {
      return jsonError(guard.error, 409);
    }
    guardRelease = guard.release;
    const db = await getDb();
    const initialOverview = await db.getTenantOverview(session.tenantId, session.userId);
    if (!initialOverview) {
      return jsonError("Tenant workspace not found.", 404);
    }

    const validation = validateSaleBillCommit({
      rows: data.items,
      tenantItems: initialOverview.items,
    });
    if (!validation.ok) {
      guardRelease?.();
      return jsonError(validation.error, 400);
    }

    const itemMap = new Map(
      initialOverview.items.filter((i) => !i.isDeleted).map((i) => [i.id, i]),
    );
    const customerName = data.customerName?.trim() || "Walk-in Customer";
    const invoiceTag = data.invoiceNumber?.trim() || "";
    const baseRef = invoiceTag || `SBILL-${Date.now().toString().slice(-5)}`;

    let totalSaleAmount = 0;
    let totalCostAmount = 0;

    for (let idx = 0; idx < data.items.length; idx += 1) {
      const row = data.items[idx];
      const item = itemMap.get(row.matchedItemId)!;
      const lineSale = roundMoney(row.quantity * row.saleUnitPrice);
      const lineCost = roundMoney(row.quantity * item.unitCostPrice);
      const lineProfit = roundMoney(lineSale - lineCost);

      totalSaleAmount = roundMoney(totalSaleAmount + lineSale);
      totalCostAmount = roundMoney(totalCostAmount + lineCost);

      const ref =
        data.items.length > 1 ? `${baseRef}-${idx + 1}` : baseRef;
      const noteParts = [
        invoiceTag ? `Customer Bill #${invoiceTag}` : "Scanned Customer Bill",
        customerName,
        data.billDate ? `Date: ${data.billDate}` : "",
        row.notes?.trim() || data.notes?.trim() || "",
        `Est. Profit: ${lineProfit >= 0 ? "+" : ""}${lineProfit}`,
      ].filter(Boolean);

      await db.recordSaleDispatch({
        tenantId: session.tenantId,
        userId: session.userId,
        itemId: row.matchedItemId,
        quantity: row.quantity,
        unitSalePrice: row.saleUnitPrice,
        customerName,
        reference: ref,
        notes: noteParts.join(" · "),
      });
    }

    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json(
      {
        committedCount: data.items.length,
        totalSaleAmount,
        totalEstimatedProfit: roundMoney(totalSaleAmount - totalCostAmount),
        overview,
      },
      { status: 201 },
    );
  } catch (err) {
    guardRelease?.();
    return safeApiError(
      err,
      "Failed to commit customer sale bill.",
      400,
      "POST /api/sales/commit-bill",
    );
  }
}

