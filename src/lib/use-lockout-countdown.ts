"use client";

import { useCallback, useEffect, useState } from "react";

interface StoredLockPayload {
  lockUntil: string;
}

export function formatCountdownMmSs(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function readStoredLockUntil(storageKey: string): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredLockPayload | null;
    const ms = parsed?.lockUntil ? new Date(parsed.lockUntil).getTime() : NaN;
    if (!Number.isFinite(ms) || ms <= Date.now()) {
      window.localStorage.removeItem(storageKey);
      return null;
    }
    return ms;
  } catch {
    return null;
  }
}

export function useLockoutCountdown(storageKey: string) {
  const [lockUntilMs, setLockUntilMs] = useState<number | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0);

  // Sync persisted lockout state on mount or key change
  useEffect(() => {
    const stored = readStoredLockUntil(storageKey);
    setLockUntilMs(stored);
    if (stored && stored > Date.now()) {
      setRemainingSeconds(Math.ceil((stored - Date.now()) / 1000));
    } else {
      setRemainingSeconds(0);
    }
  }, [storageKey]);

  // Live 1-second MM:SS ticker until 00:00
  useEffect(() => {
    if (!lockUntilMs) {
      setRemainingSeconds(0);
      return;
    }

    const updateRemaining = () => {
      const diffMs = lockUntilMs - Date.now();
      if (diffMs <= 0) {
        setLockUntilMs(null);
        setRemainingSeconds(0);
        if (typeof window !== "undefined") {
          try {
            window.localStorage.removeItem(storageKey);
          } catch {
            // Ignore storage cleanup error
          }
        }
        return false;
      }
      setRemainingSeconds(Math.ceil(diffMs / 1000));
      return true;
    };

    if (!updateRemaining()) return;

    const timer = window.setInterval(() => {
      const active = updateRemaining();
      if (!active) {
        window.clearInterval(timer);
      }
    }, 1000);

    return () => window.clearInterval(timer);
  }, [lockUntilMs, storageKey]);

  const triggerLockout = useCallback(
    (payload: { lockUntil?: string | null; retryAfterSeconds?: number }) => {
      let targetMs = payload.lockUntil
        ? new Date(payload.lockUntil).getTime()
        : NaN;
      if (!Number.isFinite(targetMs) || targetMs <= Date.now()) {
        const secs = Math.max(1, Number(payload.retryAfterSeconds) || 300);
        targetMs = Date.now() + secs * 1000;
      }
      const iso = new Date(targetMs).toISOString();
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem(
            storageKey,
            JSON.stringify({ lockUntil: iso } satisfies StoredLockPayload),
          );
        } catch {
          // Ignore storage write error
        }
      }
      setLockUntilMs(targetMs);
      setRemainingSeconds(Math.max(1, Math.ceil((targetMs - Date.now()) / 1000)));
    },
    [storageKey],
  );

  const clearLockout = useCallback(() => {
    setLockUntilMs(null);
    setRemainingSeconds(0);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.removeItem(storageKey);
      } catch {
        // Ignore storage error
      }
    }
  }, [storageKey]);

  const isLocked = Boolean(lockUntilMs && remainingSeconds > 0);
  const formattedCountdown = formatCountdownMmSs(remainingSeconds);

  return {
    isLocked,
    remainingSeconds,
    formattedCountdown,
    triggerLockout,
    clearLockout,
  };
}

