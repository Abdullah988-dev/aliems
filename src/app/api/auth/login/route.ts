import { NextResponse } from "next/server";
import { jsonError, readSafeJsonBody, safeApiError } from "@/lib/api-helpers";
import { hashPassword, setSessionCookie, verifyAccountPassword } from "@/lib/auth";
import { failedAttemptResponse, lockoutLockedResponse } from "@/lib/auth-lockout";
import { getDb } from "@/lib/db";
import { enforceApiRateLimit, getClientIp } from "@/lib/rate-limit";
import { formatZodError, loginSchema } from "@/lib/validation";

export async function POST(request: Request) {
  const rateBlocked = enforceApiRateLimit(request, "auth:login", 40, 15 * 60 * 1000);
  if (rateBlocked) return rateBlocked;

  try {
    const bodyRes = await readSafeJsonBody(request);
    if (!bodyRes.ok) return bodyRes.error;

    const parsed = loginSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return jsonError(formatZodError(parsed.error), 400);
    }

    const email = parsed.data.email.trim().toLowerCase();
    const password = parsed.data.password;
    const clientIp = getClientIp(request);

    const db = await getDb();

    // Check persistent MongoDB/adapter 5-minute lockout BEFORE verifying password
    const lockStatus = await db.checkAuthLockout(email, clientIp);
    if (lockStatus.locked) {
      return lockoutLockedResponse(lockStatus);
    }

    const user = await db.findUserByEmail(email);
    if (!user || !verifyAccountPassword(user, password)) {
      const failStatus = await db.recordAuthFailure(email, clientIp);
      return failedAttemptResponse(failStatus, "login");
    }

    // Valid password resets failedAttempts = 0 and lockUntil = null
    await db.clearAuthLockout(email, clientIp);

    // Re-hash with bcrypt(12) on the fly if stored hash was legacy format
    if (!user.passwordHash?.startsWith("$2")) {
      void hashPassword(password);
    }

    await setSessionCookie({
      userId: user.id,
      tenantId: user.tenantId,
      email: user.email,
      role: user.role,
    });

    const overview = await db.getTenantOverview(user.tenantId, user.id);
    return NextResponse.json({ overview });
  } catch (err) {
    return safeApiError(err, "Authentication failed.", 500, "POST /api/auth/login");
  }
}
