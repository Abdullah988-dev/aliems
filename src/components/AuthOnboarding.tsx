"use client";

import { useState } from "react";
import { AlertTriangle, ArrowRight, Database, Lock, ShieldCheck } from "lucide-react";
import { ThemeToggle } from "@/components/ThemeProvider";
import { useLockoutCountdown } from "@/lib/use-lockout-countdown";
import type { BusinessType, TenantOverview } from "@/types/domain";

interface DemoTenantSummary {
  tenantId: string;
  businessName: string;
  businessType: BusinessType;
  email: string;
}

interface AuthOnboardingProps {
  storageMode: "mongodb" | "fallback";
  demoTenants?: DemoTenantSummary[];
  initialMode?: "login" | "register";
  onAuthenticated: (overview: TenantOverview) => void;
}

export function AuthOnboarding({
  storageMode,
  onAuthenticated,
}: AuthOnboardingProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");

  const {
    isLocked,
    formattedCountdown,
    triggerLockout,
    clearLockout,
  } = useLockoutCountdown("aliems_auth_lock_login");

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    if (isLocked || loading) return;
    setError(null);
    setLoading(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: loginEmail.trim(),
          password: loginPassword,
        }),
      });
      const data = await res.json();
      if (res.status === 429) {
        triggerLockout({
          lockUntil: data.lockUntil,
          retryAfterSeconds: data.retryAfterSeconds,
        });
        setError(null);
        return;
      }
      if (!res.ok) throw new Error(data.error || "Sign in failed.");
      clearLockout();
      onAuthenticated(data.overview);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign in failed.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen px-4 py-6 sm:px-6 sm:py-10">
      <div className="mx-auto flex w-full max-w-md flex-col gap-6">
        {/* Top bar */}
        <header className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="neu-btn-primary flex h-9 w-9 items-center justify-center rounded-xl text-sm font-bold">
              A
            </div>
            <div>
              <span className="text-base font-semibold tracking-tight text-ink">
                AliEMS
              </span>
              <p className="text-[11px] text-ink-muted">
                Inventory &amp; Ledger ERP
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="neu-inset inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-medium text-ink-secondary">
              <Database className="h-3 w-3 text-accent" />
              {storageMode === "mongodb" ? "MongoDB Atlas" : "Local Store"}
            </span>
            <ThemeToggle />
          </div>
        </header>

        {/* Single Clean Login Card */}
        <section className="glass-card overflow-hidden rounded-2xl">
          <div className="glass-divider-b flex items-center justify-between gap-3 px-5 py-4 sm:px-6">
            <div>
              <h1 className="text-base font-semibold text-ink sm:text-lg">
                Sign In to Workspace
              </h1>
              <p className="mt-0.5 flex items-center gap-1.5 text-xs text-ink-muted">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-accent" />
                Authorized workspace accounts only
              </p>
            </div>
            <div className="neu-inset flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-accent">
              <Lock className="h-4 w-4" />
            </div>
          </div>

          <div className="p-5 sm:p-6">
            {isLocked && (
              <div
                role="alert"
                className="alert-danger mb-5 flex items-start gap-2.5 rounded-xl px-4 py-3 text-xs font-medium"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <p className="font-semibold">
                    Too many wrong passwords. Try again in{" "}
                    <span className="font-mono-code tabular-nums">
                      {formattedCountdown}
                    </span>
                  </p>
                  <p className="mt-0.5 opacity-90">
                    For your security, login is temporarily locked for 5 minutes after 3 failed attempts.
                  </p>
                </div>
              </div>
            )}

            {!isLocked && error && (
              <div className="alert-danger mb-5 rounded-xl px-4 py-2.5 text-xs font-medium">
                {error}
              </div>
            )}

            <form onSubmit={handleLogin} className="space-y-4">
              <div>
                <label
                  htmlFor="login-email"
                  className="mb-1.5 block text-xs font-medium text-ink-secondary"
                >
                  Account Email
                </label>
                <input
                  id="login-email"
                  type="email"
                  autoComplete="email"
                  required
                  disabled={isLocked || loading}
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  placeholder="Enter your email"
                  className="neu-input min-h-[44px] w-full rounded-xl px-3.5 text-base disabled:cursor-not-allowed disabled:opacity-50 sm:h-10 sm:min-h-[40px] sm:text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="login-password"
                  className="mb-1.5 block text-xs font-medium text-ink-secondary"
                >
                  Password
                </label>
                <input
                  id="login-password"
                  type="password"
                  autoComplete="current-password"
                  required
                  disabled={isLocked || loading}
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  placeholder="Enter password"
                  className="neu-input min-h-[44px] w-full rounded-xl px-3.5 text-base disabled:cursor-not-allowed disabled:opacity-50 sm:h-10 sm:min-h-[40px] sm:text-sm"
                />
              </div>

              <button
                type="submit"
                disabled={isLocked || loading}
                className="neu-btn-primary inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl px-4 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 sm:h-10 sm:min-h-[40px]"
              >
                <span>
                  {isLocked
                    ? `Locked (${formattedCountdown})`
                    : loading
                      ? "Signing In..."
                      : "Sign In to Dashboard"}
                </span>
                {!loading && !isLocked && <ArrowRight className="h-4 w-4" />}
              </button>
            </form>
          </div>
        </section>
      </div>
    </div>
  );
}
