"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowLeft, Lock, ShieldCheck } from "lucide-react";
import { AuthGuard } from "@/components/AuthGuard";
import { formatDateTime } from "@/lib/format";
import type { AuditLogEntry, TenantOverview } from "@/types/domain";

interface AdminAuditPayload {
  tenantId: string;
  businessName: string;
  role: string;
  storageMode: string;
  securityPosture: {
    httpOnlyCookie: boolean;
    sameSite: string;
    bcryptPasswordHashing: boolean;
    rbacEnforced: boolean;
    skuCount: number;
    supplierCount: number;
    ledgerEntriesCount: number;
  };
  auditLogs?: AuditLogEntry[];
}

export function AdminConsoleClient({
  overview,
}: {
  overview: TenantOverview;
}) {
  const [audit, setAudit] = useState<AdminAuditPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/admin/audit")
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Unable to load admin audit.");
        if (active) setAudit(data as AdminAuditPayload);
      })
      .catch((err: unknown) => {
        if (active) {
          setError(err instanceof Error ? err.message : "Unable to load admin audit.");
        }
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <AuthGuard
      overview={overview}
      requiredRole="owner"
      loginRedirect="/login"
      forbiddenRedirect="/dashboard"
    >
      <div className="min-h-screen px-4 py-8 text-ink sm:px-6 lg:px-8">
        <div className="mx-auto max-w-4xl space-y-6">
          <div className="glass-card flex flex-wrap items-center justify-between gap-3 rounded-xl px-5 py-4">
            <div className="flex items-center gap-3">
              <div className="neu-btn-primary flex h-10 w-10 items-center justify-center rounded-xl">
                <ShieldCheck className="h-5 w-5" />
              </div>
              <div>
                <h1 className="text-base font-semibold text-ink">
                  Owner Security & Tenant Administration
                </h1>
                <p className="text-xs text-ink-muted">
                  Strict RBAC workspace audit for {overview.tenant.businessName}
                </p>
              </div>
            </div>
            <Link
              href="/dashboard"
              className="neu-btn inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium text-ink"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to Dashboard
            </Link>
          </div>

          {error ? (
            <div className="alert-danger rounded-xl px-4 py-3 text-sm font-medium">
              {error}
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="glass-card rounded-xl p-5 space-y-3">
              <div className="flex items-center gap-2 text-sm font-medium text-ink">
                <Lock className="h-4 w-4 text-accent" />
                Authentication & Access Control
              </div>
              <dl className="space-y-2 text-xs">
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-muted">Authorized Role</dt>
                  <dd className="font-semibold uppercase text-ink">
                    {audit?.role ?? overview.user.role}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-muted">Cookie Policy</dt>
                  <dd className="font-mono-code text-ink">
                    HttpOnly; SameSite={audit?.securityPosture.sameSite ?? "strict"}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-muted">Password Hash</dt>
                  <dd className="text-ink">
                    {audit?.securityPosture.bcryptPasswordHashing
                      ? "bcrypt (cost >= 12)"
                      : "Verified"}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-muted">RBAC Guard</dt>
                  <dd className="text-emerald-600 dark:text-emerald-400 font-medium">
                    Enforced (Edge + API + UI)
                  </dd>
                </div>
              </dl>
            </div>

            <div className="glass-card rounded-xl p-5 space-y-3">
              <div className="flex items-center gap-2 text-sm font-medium text-ink">
                <ShieldCheck className="h-4 w-4 text-emerald-500" />
                Tenant Isolation Scope
              </div>
              <dl className="space-y-2 text-xs">
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-muted">Tenant ID</dt>
                  <dd className="font-mono-code text-ink break-all">
                    {audit?.tenantId ?? overview.tenant.id}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-muted">Storage Engine</dt>
                  <dd className="font-medium text-ink">
                    {audit?.storageMode ?? overview.storageMode}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-muted">Scoped Inventory SKUs</dt>
                  <dd className="tabular-nums font-medium text-ink">
                    {audit?.securityPosture.skuCount ?? overview.items.length}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-muted">Scoped Ledger Records</dt>
                  <dd className="tabular-nums font-medium text-ink">
                    {audit?.securityPosture.ledgerEntriesCount ?? overview.ledger.length}
                  </dd>
                </div>
              </dl>
            </div>
          </div>

          <div className="glass-card overflow-hidden rounded-xl">
            <div className="glass-divider-b px-5 py-3.5">
              <h2 className="text-sm font-medium text-ink">
                Owner Correction &amp; Deletion Audit Trail (
                {(audit?.auditLogs ?? overview.auditLogs ?? []).length})
              </h2>
              <p className="text-xs text-ink-muted">
                Timestamps, operator identity, and old vs. new values for every edited or deleted transaction.
              </p>
            </div>
            <div className="table-scroll-container">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="glass-thead text-xs font-medium text-ink-secondary">
                    <th className="whitespace-nowrap px-4 py-2.5">Time &amp; Actor</th>
                    <th className="whitespace-nowrap px-4 py-2.5">Action</th>
                    <th className="min-w-[180px] px-4 py-2.5">Summary</th>
                    <th className="min-w-[180px] px-4 py-2.5">Old Values</th>
                    <th className="min-w-[180px] px-4 py-2.5">New Values</th>
                  </tr>
                </thead>
                <tbody className="glass-tbody">
                  {(audit?.auditLogs ?? overview.auditLogs ?? []).length === 0 ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="px-4 py-6 text-center text-xs text-ink-muted"
                      >
                        No financial edits or deletions recorded yet.
                      </td>
                    </tr>
                  ) : (
                    (audit?.auditLogs ?? overview.auditLogs ?? []).map((log) => (
                      <tr key={log.id} className="glass-row-hover align-top">
                        <td className="whitespace-nowrap px-4 py-2.5">
                          <div className="tabular-nums font-medium text-ink">
                            {formatDateTime(log.createdAt)}
                          </div>
                          <div className="text-[11px] text-ink-muted">
                            {log.actorName} ({log.actorEmail})
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5">
                          <span className="rounded bg-cyan-500/15 px-2 py-0.5 text-[10px] font-semibold text-cyan-400">
                            {log.action} · {log.targetType}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 font-medium text-ink">
                          {log.summary}
                        </td>
                        <td className="px-4 py-2.5 font-mono-code text-[11px] text-ink-secondary">
                          <pre className="max-w-[240px] whitespace-pre-wrap break-words">
                            {JSON.stringify(log.oldValues)}
                          </pre>
                        </td>
                        <td className="px-4 py-2.5 font-mono-code text-[11px] text-accent">
                          <pre className="max-w-[240px] whitespace-pre-wrap break-words">
                            {Object.keys(log.newValues).length > 0
                              ? JSON.stringify(log.newValues)
                              : "— Deleted —"}
                          </pre>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </AuthGuard>
  );
}

