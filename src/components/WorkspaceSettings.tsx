"use client";

import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Loader2,
  Lock,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { BUSINESS_PRESETS } from "@/lib/presets";
import { useLockoutCountdown } from "@/lib/use-lockout-countdown";
import type {
  BusinessType,
  TenantOverview,
  WorkspaceResetScope,
} from "@/types/domain";

interface WorkspaceSettingsProps {
  overview: TenantOverview;
  onOverviewUpdate: (overview: TenantOverview) => void;
  onSuccessToast?: (message: string) => void;
}

export function WorkspaceSettings({
  overview,
  onOverviewUpdate,
  onSuccessToast,
}: WorkspaceSettingsProps) {
  const { tenant, user, storageMode } = overview;
  const isOwner = user.role === "owner";

  const [businessName, setBusinessName] = useState(tenant.businessName);
  const [businessType, setBusinessType] = useState<BusinessType>(
    tenant.businessType,
  );
  const [customBusinessLabel, setCustomBusinessLabel] = useState(
    tenant.customBusinessLabel || "",
  );
  const [currency, setCurrency] = useState(tenant.currency);
  const [provisionCategories, setProvisionCategories] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  // Danger Zone: Clear & Reset Workspace state
  const [resetScope, setResetScope] = useState<WorkspaceResetScope>("stock_only");
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resetPassword, setResetPassword] = useState("");
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  const {
    isLocked,
    formattedCountdown,
    triggerLockout,
    clearLockout,
  } = useLockoutCountdown(`aliems_auth_lock_reset:${tenant.id}`);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!isOwner) {
      setError("Owner role required to update workspace settings.");
      return;
    }
    setError(null);
    setSavedMsg(null);
    setSaving(true);
    try {
      const res = await fetch("/api/tenant/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessName,
          businessType,
          customBusinessLabel,
          currency,
          provisionPresetCategories: provisionCategories,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to update workspace.");
      onOverviewUpdate(data.overview);
      setSavedMsg("Workspace profile and category preset configuration updated.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update workspace.");
    } finally {
      setSaving(false);
    }
  }

  function openResetModal() {
    if (!isOwner) return;
    setResetPassword("");
    setConfirmChecked(false);
    setResetError(null);
    setResetModalOpen(true);
  }

  async function handleConfirmReset(e: React.FormEvent) {
    e.preventDefault();
    if (!isOwner || isLocked || resetting || !resetPassword.trim() || !confirmChecked) {
      return;
    }

    setResetError(null);
    setResetting(true);
    try {
      const res = await fetch("/api/workspace/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          password: resetPassword,
          resetScope,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 429) {
        triggerLockout({
          lockUntil: data.lockUntil,
          retryAfterSeconds: data.retryAfterSeconds,
        });
        setResetPassword("");
        setResetError(null);
        return;
      }

      if (!res.ok || !data.overview) {
        throw new Error(data.error || "Failed to reset workspace.");
      }

      clearLockout();
      setResetPassword("");
      setConfirmChecked(false);
      setResetModalOpen(false);
      onOverviewUpdate(data.overview as TenantOverview);
      const successMessage = "Workspace cleared successfully. Ready for a fresh start.";
      setSavedMsg(successMessage);
      onSuccessToast?.(successMessage);
    } catch (err) {
      setResetError(
        err instanceof Error ? err.message : "Failed to reset workspace.",
      );
    } finally {
      setResetting(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Security Verification Modal for Clear & Reset */}
      {resetModalOpen && (
        <div
          className="liquid-glass-backdrop fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="workspace-reset-modal-title"
          onClick={() => {
            if (!resetting) setResetModalOpen(false);
          }}
        >
          <form
            onSubmit={handleConfirmReset}
            onClick={(e) => e.stopPropagation()}
            className="liquid-glass-modal max-h-[90vh] w-full max-w-[95vw] overflow-y-auto overscroll-contain p-4 sm:max-w-lg sm:p-6"
          >
            <div className="relative z-10 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="neu-btn-danger flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                    <ShieldAlert className="h-5 w-5" />
                  </div>
                  <div className="min-w-0">
                    <h3
                      id="workspace-reset-modal-title"
                      className="text-base font-semibold text-ink"
                    >
                      Security Verification Required
                    </h3>
                    <p className="mt-0.5 text-xs text-ink-muted">
                      Verify your Owner password to confirm{" "}
                      {resetScope === "stock_only"
                        ? "Stock-Only Clear"
                        : "Full Fresh Start"}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={resetting}
                  onClick={() => setResetModalOpen(false)}
                  aria-label="Close security verification modal"
                  className="neu-btn flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-ink-secondary"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="alert-danger flex items-start gap-2.5 rounded-xl px-4 py-3 text-xs leading-relaxed">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <p className="font-semibold">
                    {resetScope === "stock_only"
                      ? "Warning: All Inventory Items & SKUs will be deleted"
                      : `Warning: All shop data will reset to ${tenant.currency} 0`}
                  </p>
                  <p className="mt-1 opacity-90">
                    {resetScope === "stock_only"
                      ? "This clears every product and stock quantity for this workspace only. Existing sales invoices, expenses, and supplier balances remain intact."
                      : "This permanently clears inventory items, sales, expenses, ledger history, suppliers, weekly settlements, and cycles for this workspace only. Your account login stays active."}
                  </p>
                </div>
              </div>

              {isLocked && (
                <div
                  role="alert"
                  className="alert-danger flex items-start gap-2.5 rounded-xl px-4 py-3 text-xs font-medium"
                >
                  <Lock className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    <p className="font-semibold">
                      Too many wrong passwords. Try again in{" "}
                      <span className="font-mono-code tabular-nums">
                        {formattedCountdown}
                      </span>
                    </p>
                    <p className="mt-0.5 opacity-90">
                      Workspace reset is locked for 5 minutes after 3 failed password attempts.
                    </p>
                  </div>
                </div>
              )}

              {!isLocked && resetError && (
                <div className="alert-danger rounded-xl px-3.5 py-2.5 text-xs font-medium">
                  {resetError}
                </div>
              )}

              <div>
                <label
                  htmlFor="workspace-reset-password"
                  className="mb-1.5 block text-xs font-medium text-ink-secondary"
                >
                  Current Login Password ({user.email})
                </label>
                <input
                  id="workspace-reset-password"
                  type="password"
                  autoComplete="current-password"
                  required
                  disabled={isLocked || resetting}
                  value={resetPassword}
                  onChange={(e) => setResetPassword(e.target.value)}
                  placeholder="Enter your owner password"
                  className="neu-input min-h-[44px] w-full rounded-xl px-3.5 text-base disabled:cursor-not-allowed disabled:opacity-50 sm:h-10 sm:min-h-[40px] sm:text-sm"
                />
              </div>

              <label className="glass-subpanel flex min-h-[44px] cursor-pointer items-start gap-2.5 rounded-xl px-3.5 py-3 text-xs text-ink-secondary">
                <input
                  type="checkbox"
                  disabled={isLocked || resetting}
                  checked={confirmChecked}
                  onChange={(e) => setConfirmChecked(e.target.checked)}
                  className="neu-checkbox mt-0.5 h-4 w-4 shrink-0"
                />
                <span>
                  I understand this action cannot be undone and will permanently clear{" "}
                  <strong className="font-medium text-ink">
                    {resetScope === "stock_only"
                      ? "all inventory stock for this workspace"
                      : `all inventory, sales, expenses, and ledger data for ${tenant.businessName}`}
                  </strong>
                  .
                </span>
              </label>

              <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-end">
                <button
                  type="button"
                  disabled={resetting}
                  onClick={() => setResetModalOpen(false)}
                  className="neu-btn min-h-[42px] rounded-xl px-4 text-xs font-medium text-ink"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    isLocked ||
                    resetting ||
                    !resetPassword.trim() ||
                    !confirmChecked
                  }
                  className="neu-btn-danger inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl px-4 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {resetting ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Clearing Workspace...
                    </>
                  ) : isLocked ? (
                    <>
                      <Lock className="h-3.5 w-3.5" />
                      Locked ({formattedCountdown})
                    </>
                  ) : (
                    <>
                      <RotateCcw className="h-3.5 w-3.5" />
                      Confirm Clear &amp; Reset
                    </>
                  )}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-12">
        <div className="glass-card min-w-0 overflow-hidden rounded-xl lg:col-span-7">
          <div className="glass-divider-b px-4 py-3.5 sm:px-5">
            <h2 className="text-sm font-medium text-ink">Business profile</h2>
          </div>

          <form onSubmit={handleSave} className="space-y-4 p-4 sm:p-5">
            {error && (
              <div className="alert-danger rounded-lg px-3.5 py-2.5 text-xs font-medium">
                {error}
              </div>
            )}
            {savedMsg && (
              <div className="alert-success flex items-center gap-2 rounded-lg px-3.5 py-2.5 text-xs font-medium">
                <CheckCircle2 className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                <span>{savedMsg}</span>
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                  Business name
                </label>
                <input
                  type="text"
                  required
                  value={businessName}
                  onChange={(e) => setBusinessName(e.target.value)}
                  className="neu-input min-h-[44px] w-full rounded-lg px-3.5 text-base sm:h-10 sm:min-h-[40px] sm:px-3 sm:text-sm"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                  Currency code
                </label>
                <select
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                  className="neu-input min-h-[44px] w-full rounded-lg px-3.5 text-base sm:h-10 sm:min-h-[40px] sm:px-3 sm:text-sm"
                >
                  <option value="PKR">PKR</option>
                  <option value="USD">USD</option>
                  <option value="AED">AED</option>
                  <option value="SAR">SAR</option>
                  <option value="GBP">GBP</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                  Business type
                </label>
                <select
                  value={businessType}
                  onChange={(e) => setBusinessType(e.target.value as BusinessType)}
                  className="neu-input min-h-[44px] w-full rounded-lg px-3.5 text-base sm:h-10 sm:min-h-[40px] sm:px-3 sm:text-sm"
                >
                  {(Object.keys(BUSINESS_PRESETS) as BusinessType[]).map((t) => (
                    <option key={t} value={t}>
                      {BUSINESS_PRESETS[t].label}
                    </option>
                  ))}
                </select>
              </div>

              {businessType === "custom" && (
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                    Custom label
                  </label>
                  <input
                    type="text"
                    value={customBusinessLabel}
                    onChange={(e) => setCustomBusinessLabel(e.target.value)}
                    placeholder="Solar & Electrical"
                    className="neu-input min-h-[44px] w-full rounded-lg px-3.5 text-base sm:h-10 sm:min-h-[40px] sm:px-3 sm:text-sm"
                  />
                </div>
              )}
            </div>

            <label className="flex min-h-[44px] cursor-pointer items-center gap-2.5 py-1 text-xs text-ink-secondary">
              <input
                type="checkbox"
                checked={provisionCategories}
                onChange={(e) => setProvisionCategories(e.target.checked)}
                className="neu-checkbox h-4 w-4 shrink-0"
              />
              <span>
                Auto-provision missing preset categories for{" "}
                <strong className="font-medium text-ink">
                  {BUSINESS_PRESETS[businessType].label}
                </strong>
              </span>
            </label>

            <button
              type="submit"
              disabled={saving || !isOwner}
              className="neu-btn-primary min-h-[44px] w-full rounded-lg px-5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 sm:h-10 sm:min-h-[40px] sm:w-auto sm:text-xs"
            >
              {saving
                ? "Updating..."
                : isOwner
                  ? "Save workspace profile"
                  : "Owner access required"}
            </button>
          </form>
        </div>

        <div className="min-w-0 space-y-4 lg:col-span-5">
          <div className="glass-card rounded-xl p-5">
            <div className="flex items-center gap-2">
              <ShieldCheck
                className="h-4 w-4 shrink-0 text-ink-muted"
                strokeWidth={1.75}
              />
              <h3 className="text-sm font-medium text-ink">
                Tenant partition isolation
              </h3>
            </div>
            <dl className="mt-3 space-y-2.5 text-xs">
              <div className="glass-divider-b flex flex-wrap justify-between gap-2 pb-2">
                <dt className="text-ink-secondary">Tenant partition ID</dt>
                <dd className="font-mono-code tabular-nums break-all font-medium text-ink">
                  {tenant.id}
                </dd>
              </div>
              <div className="glass-divider-b flex flex-wrap justify-between gap-2 pb-2">
                <dt className="text-ink-secondary">Authenticated operator</dt>
                <dd className="break-all font-medium text-ink sm:break-words">
                  {user.fullName} ({user.email})
                </dd>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="text-ink-secondary">SKU prefix</dt>
                <dd className="font-mono-code tabular-nums font-medium text-ink">
                  {tenant.skuPrefix}
                </dd>
              </div>
            </dl>
          </div>

          <div className="glass-card rounded-xl p-5">
            <div className="flex items-center gap-2">
              <Database
                className="h-4 w-4 shrink-0 text-ink-muted"
                strokeWidth={1.75}
              />
              <h3 className="text-sm font-medium text-ink">
                Database adapter status
              </h3>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-ink-secondary">
              Active mode:{" "}
              <strong className="font-medium text-ink">
                {storageMode === "mongodb"
                  ? "Live DB (MongoDB Atlas)"
                  : "Local Fallback Mode"}
              </strong>
            </p>
            <p className="mt-2 text-xs leading-relaxed text-ink-muted">
              Set the{" "}
              <code className="font-mono-code glass-chip rounded px-1.5 py-0.5 text-xs">
                MONGODB_URI
              </code>{" "}
              environment variable to switch between local fallback and live MongoDB persistence.
            </p>
          </div>
        </div>
      </div>

      {/* Owner-Only Danger Zone: Clear & Reset Workspace */}
      {isOwner && (
        <section
          aria-labelledby="danger-zone-heading"
          className="glass-card overflow-hidden rounded-xl border border-danger/35"
        >
          <div className="glass-divider-b flex flex-wrap items-center justify-between gap-2 px-4 py-3.5 sm:px-5">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0 text-danger" strokeWidth={1.75} />
              <h2
                id="danger-zone-heading"
                className="text-sm font-semibold text-danger"
              >
                Danger Zone · Clear / Reset Workspace
              </h2>
            </div>
            {isLocked && (
              <span className="alert-danger inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-semibold">
                <Lock className="h-3 w-3" />
                Locked ({formattedCountdown})
              </span>
            )}
          </div>

          <div className="space-y-4 p-4 sm:p-5">
            <p className="text-xs leading-relaxed text-ink-secondary">
              Choose what to clear for{" "}
              <strong className="font-medium text-ink">{tenant.businessName}</strong>.
              Your user account ({user.email}) stays signed in and isolated from every other workspace.
            </p>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label
                className={`flex cursor-pointer items-start gap-3 rounded-xl p-3.5 transition-all ${
                  resetScope === "stock_only"
                    ? "neu-pill-active"
                    : "glass-subpanel text-ink-secondary"
                }`}
              >
                <input
                  type="radio"
                  name="workspace-reset-scope"
                  value="stock_only"
                  checked={resetScope === "stock_only"}
                  onChange={() => setResetScope("stock_only")}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-rose-500"
                />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-ink">
                    Reset Stock Only
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
                    Clears inventory items &amp; SKUs to empty while keeping sales, cash ledger, expenses, and supplier balances intact.
                  </p>
                </div>
              </label>

              <label
                className={`flex cursor-pointer items-start gap-3 rounded-xl p-3.5 transition-all ${
                  resetScope === "full_reset"
                    ? "neu-pill-active"
                    : "glass-subpanel text-ink-secondary"
                }`}
              >
                <input
                  type="radio"
                  name="workspace-reset-scope"
                  value="full_reset"
                  checked={resetScope === "full_reset"}
                  onChange={() => setResetScope("full_reset")}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-rose-500"
                />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-ink">
                    Full Fresh Start (Reset Everything)
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
                    Clears inventory, sales, expenses, ledger, suppliers, settlements &amp; weekly cycles so the shop starts fresh at{" "}
                    {tenant.currency} 0.
                  </p>
                </div>
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <p className="text-[11px] text-ink-muted">
                Requires owner login password verification. 3 wrong passwords trigger a 5-minute lockout.
              </p>
              <button
                type="button"
                disabled={isLocked}
                onClick={openResetModal}
                className="neu-btn-danger inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl px-4 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[38px]"
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                {isLocked ? `Locked (${formattedCountdown})` : "Clear & Reset"}
              </button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
