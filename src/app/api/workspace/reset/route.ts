import { NextResponse } from "next/server";
import {
  jsonError,
  readSafeJsonBody,
  requireApiSession,
  requireRole,
  safeApiError,
} from "@/lib/api-helpers";
import { verifyAccountPassword } from "@/lib/auth";
import { failedAttemptResponse, lockoutLockedResponse } from "@/lib/auth-lockout";
import { getDb } from "@/lib/db";
import { enforceApiRateLimit, getClientIp } from "@/lib/rate-limit";
import { formatZodError, workspaceResetSchema } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const limited = enforceApiRateLimit(request, "workspace:reset", 40, 15 * 60 * 1000);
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
    const bodyRes = await readSafeJsonBody(request);
    if (!bodyRes.ok) return bodyRes.error;

    const parsed = workspaceResetSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return jsonError(formatZodError(parsed.error), 400);
    }

    const db = await getDb();
    const user = await db.findUserAuthRecord({
      tenantId: session.tenantId,
      userId: session.userId,
      email: session.email,
    });
    if (!user) {
      return jsonError("Authenticated workspace user not found.", 401);
    }

    const lockEmail = user.email.trim().toLowerCase();
    const clientIp = getClientIp(request);

    // Enforce server-side 5-minute lockout check BEFORE verifying password
    const lockStatus = await db.checkAuthLockout(lockEmail, clientIp);
    if (lockStatus.locked) {
      return lockoutLockedResponse(lockStatus);
    }

    if (!verifyAccountPassword(user, parsed.data.password)) {
      const failStatus = await db.recordAuthFailure(lockEmail, clientIp);
      return failedAttemptResponse(failStatus, "reset");
    }

    // Valid password resets lockout counter & clears lockUntil
    await db.clearAuthLockout(lockEmail, clientIp);

    const resetRes = await db.resetTenantWorkspace({
      tenantId: session.tenantId,
      userId: session.userId,
      scope: parsed.data.resetScope,
    });

    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    return NextResponse.json({
      ok: true,
      scope: resetRes.scope,
      clearedCollections: resetRes.clearedCollections,
      overview,
    });
  } catch (err) {
    return safeApiError(
      err,
      "Failed to reset workspace data.",
      400,
      "POST /api/workspace/reset",
    );
  }
}

