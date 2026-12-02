import { NextResponse } from "next/server";
import type { AuthLockoutStatus } from "@/types/domain";

export const LOCKOUT_MAX_ATTEMPTS = 3;
export const LOCKOUT_DURATION_MS = 5 * 60 * 1000; // 5 minutes
export const LOCKOUT_DURATION_SECONDS = 300;

export function buildAuthLockoutKey(email: string, ip: string): string {
  const safeEmail = String(email || "").trim().toLowerCase();
  const safeIp = String(ip || "").trim() || "127.0.0.1";
  return `${safeEmail}::${safeIp}`;
}

export function evaluateLockoutState(
  record: { failedAttempts?: number; lockUntil?: Date | string | null } | null | undefined,
  nowMs: number = Date.now(),
): AuthLockoutStatus {
  if (!record) {
    return {
      locked: false,
      failedAttempts: 0,
      remainingAttempts: LOCKOUT_MAX_ATTEMPTS,
      lockUntil: null,
      retryAfterSeconds: 0,
    };
  }

  const lockMs = record.lockUntil ? new Date(record.lockUntil).getTime() : NaN;
  if (Number.isFinite(lockMs)) {
    if (lockMs > nowMs) {
      return {
        locked: true,
        failedAttempts: Number(record.failedAttempts) || LOCKOUT_MAX_ATTEMPTS,
        remainingAttempts: 0,
        lockUntil: new Date(lockMs).toISOString(),
        retryAfterSeconds: Math.max(1, Math.ceil((lockMs - nowMs) / 1000)),
      };
    }
    // Previous lockout has expired -> treat as fresh attempt budget until cleared or failed again
    return {
      locked: false,
      failedAttempts: 0,
      remainingAttempts: LOCKOUT_MAX_ATTEMPTS,
      lockUntil: null,
      retryAfterSeconds: 0,
    };
  }

  const failedAttempts = Math.max(0, Number(record.failedAttempts) || 0);
  return {
    locked: false,
    failedAttempts,
    remainingAttempts: Math.max(0, LOCKOUT_MAX_ATTEMPTS - failedAttempts),
    lockUntil: null,
    retryAfterSeconds: 0,
  };
}

export function computeNextFailureLockout(
  record: { failedAttempts?: number; lockUntil?: Date | string | null } | null | undefined,
  nowMs: number = Date.now(),
): {
  status: AuthLockoutStatus;
  failedAttempts: number;
  lockUntilDate: Date | null;
} {
  const current = evaluateLockoutState(record, nowMs);
  if (current.locked) {
    return {
      status: current,
      failedAttempts: current.failedAttempts,
      lockUntilDate: current.lockUntil ? new Date(current.lockUntil) : null,
    };
  }

  const nextFailed = current.failedAttempts + 1;
  if (nextFailed >= LOCKOUT_MAX_ATTEMPTS) {
    const lockUntilDate = new Date(nowMs + LOCKOUT_DURATION_MS);
    return {
      failedAttempts: nextFailed,
      lockUntilDate,
      status: {
        locked: true,
        failedAttempts: nextFailed,
        remainingAttempts: 0,
        lockUntil: lockUntilDate.toISOString(),
        retryAfterSeconds: LOCKOUT_DURATION_SECONDS,
      },
    };
  }

  return {
    failedAttempts: nextFailed,
    lockUntilDate: null,
    status: {
      locked: false,
      failedAttempts: nextFailed,
      remainingAttempts: LOCKOUT_MAX_ATTEMPTS - nextFailed,
      lockUntil: null,
      retryAfterSeconds: 0,
    },
  };
}

export function lockoutLockedResponse(status: AuthLockoutStatus): NextResponse {
  return NextResponse.json(
    {
      error: "Too many failed attempts. Locked for 5 minutes.",
      lockUntil: status.lockUntil,
      retryAfterSeconds: status.retryAfterSeconds,
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(status.retryAfterSeconds),
      },
    },
  );
}

export function failedAttemptResponse(
  status: AuthLockoutStatus,
  context: "login" | "reset",
): NextResponse {
  if (status.locked) {
    return lockoutLockedResponse(status);
  }
  const rem = Math.max(1, status.remainingAttempts);
  const plural = rem === 1 ? "attempt" : "attempts";
  const error =
    context === "login"
      ? `Invalid password. ${rem} ${plural} remaining.`
      : `Incorrect password. ${rem} ${plural} remaining before 5-minute lockout.`;
  return NextResponse.json(
    {
      error,
      remainingAttempts: rem,
    },
    { status: 401 },
  );
}

