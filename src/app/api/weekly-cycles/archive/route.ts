import { NextResponse } from "next/server";
import {
  jsonError,
  readSafeJsonBody,
  requireApiSession,
  requireRole,
  safeApiError,
} from "@/lib/api-helpers";
import { getDb } from "@/lib/db";
import { claimIdempotencyGuard } from "@/lib/idempotency";
import { enforceApiRateLimit } from "@/lib/rate-limit";
import { archiveWeekCycleSchema, formatZodError } from "@/lib/validation";

export async function POST(request: Request) {
  const limited = enforceApiRateLimit(request, "weekly-cycles:archive");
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

  let guardRelease: (() => void) | null = null;
  try {
    const bodyRes = await readSafeJsonBody(request);
    if (!bodyRes.ok) return bodyRes.error;

    const parsed = archiveWeekCycleSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return jsonError(formatZodError(parsed.error), 400);
    }

    const guard = claimIdempotencyGuard({
      tenantId: session.tenantId,
      scope: "weekly-cycles:archive",
      idempotencyKey: request.headers.get("x-idempotency-key"),
      fingerprintPayload: parsed.data,
      fingerprintTtlMs: 12_000,
    });
    if (!guard.ok) {
      return jsonError(guard.error, 409);
    }
    guardRelease = guard.release;

    const db = await getDb();
    const archiveResult = await db.archiveWeeklyCycle({
      tenantId: session.tenantId,
      userId: session.userId,
      weekCycleId: parsed.data.weekCycleId,
      customLabel: parsed.data.customLabel,
    });

    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json({ ...archiveResult, overview }, { status: 201 });
  } catch (err) {
    guardRelease?.();
    return safeApiError(
      err,
      "Failed to archive weekly cycle.",
      400,
      "POST /api/weekly-cycles/archive",
    );
  }
}

