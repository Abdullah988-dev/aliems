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
import { createExpenseSchema, formatZodError } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const limited = enforceApiRateLimit(request, "expenses:get");
  if (limited) return limited;

  const { session, error } = await requireApiSession();
  if (error) return error;

  try {
    const db = await getDb();
    const expenses = await db.listExpenses(session.tenantId);
    return NextResponse.json({ expenses });
  } catch (err) {
    return safeApiError(
      err,
      "Unable to load expenses.",
      500,
      "GET /api/expenses",
    );
  }
}

export async function POST(request: Request) {
  const limited = enforceApiRateLimit(request, "expenses:post");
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

    const parsed = createExpenseSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return jsonError(formatZodError(parsed.error), 400);
    }

    const data = parsed.data;
    const guard = claimIdempotencyGuard({
      tenantId: session.tenantId,
      scope: "expenses:create",
      idempotencyKey: request.headers.get("x-idempotency-key"),
      fingerprintPayload: data,
      fingerprintTtlMs: 10_000,
    });
    if (!guard.ok) {
      return jsonError(guard.error, 409);
    }
    guardRelease = guard.release;

    const db = await getDb();
    const expense = await db.createExpense({
      tenantId: session.tenantId,
      userId: session.userId,
      title: data.title,
      category: data.category,
      amount: data.amount,
      expenseDate: data.expenseDate,
      paymentMode: data.paymentMode,
      source: data.source,
      notes: data.notes,
    });

    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json({ expense, overview }, { status: 201 });
  } catch (err) {
    guardRelease?.();
    return safeApiError(
      err,
      "Failed to save daily expense.",
      400,
      "POST /api/expenses",
    );
  }
}

