"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  CalendarRange,
  Check,
  CheckCircle2,
  ChevronDown,
  FileDown,
  History,
  Loader2,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { LiquidGlassModal } from "@/components/LiquidGlassModal";
import {
  TransactionEditModal,
  type EditTransactionTarget,
} from "@/components/TransactionEditModal";
import { formatCurrency } from "@/lib/format";
import { generateSupplierPaymentPdf } from "@/lib/pdf/supplier-payment-pdf";
import { buildSupplierPaymentReport } from "@/lib/supplier-payment-helpers";
import type {
  SupplierAccount,
  SupplierPaymentEntry,
  SupplierPaymentMode,
  TenantOverview,
  WeeklyCycle,
} from "@/types/domain";

interface SupplierPaymentLedgerProps {
  shopName: string;
  currency: string;
  userRole: "owner" | "operator";
  suppliers: SupplierAccount[];
  weeklyCycles: WeeklyCycle[];
  supplierPayments: SupplierPaymentEntry[];
  preselectedSupplier?: { id: string; name: string; nonce: number } | null;
  onOverviewUpdate: (overview: TenantOverview) => void;
}

export function SupplierPaymentLedger({
  shopName,
  currency,
  userRole,
  suppliers,
  weeklyCycles,
  supplierPayments,
  preselectedSupplier = null,
  onOverviewUpdate,
}: SupplierPaymentLedgerProps) {
  const activeCycle = useMemo(
    () => weeklyCycles.find((c) => c.status === "active") ?? weeklyCycles[0] ?? null,
    [weeklyCycles],
  );

  const [cycleSelector, setCycleSelector] = useState<string>(
    () => activeCycle?.id ?? "ALL",
  );
  const [customStartDate, setCustomStartDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return d.toISOString().slice(0, 10);
  });
  const [customEndDate, setCustomEndDate] = useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [partyFilter, setPartyFilter] = useState("");

  // Form states for logging an outgoing supplier/party payment
  const [selectedSupplierId, setSelectedSupplierId] = useState<string>("");
  const [partyName, setPartyName] = useState("");
  const [supplierMenuOpen, setSupplierMenuOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [paymentDate, setPaymentDate] = useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [paymentMode, setPaymentMode] = useState<SupplierPaymentMode>("Cash");
  const [notes, setNotes] = useState("");

  const supplierDropdownRef = useRef<HTMLDivElement | null>(null);
  const paymentFormRef = useRef<HTMLFormElement | null>(null);

  useEffect(() => {
    if (!preselectedSupplier) return;
    setSelectedSupplierId(preselectedSupplier.id);
    setPartyName(preselectedSupplier.name);
    setSupplierMenuOpen(false);
    setError(null);
    paymentFormRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [preselectedSupplier]);

  const [saving, setSaving] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [archiveModalOpen, setArchiveModalOpen] = useState(false);
  const [pendingDelete, setPendingDelete] =
    useState<SupplierPaymentEntry | null>(null);
  const [editTarget, setEditTarget] = useState<EditTransactionTarget | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Resolve current selector safely if cycles changed after archiving
  const effectiveCycleSelector = useMemo(() => {
    if (cycleSelector === "ALL" || cycleSelector === "CUSTOM") {
      return cycleSelector;
    }
    const found = weeklyCycles.some((c) => c.id === cycleSelector);
    if (found) return cycleSelector;
    return activeCycle?.id ?? "ALL";
  }, [cycleSelector, weeklyCycles, activeCycle]);

  const cycleById = useMemo(
    () => new Map(weeklyCycles.map((c) => [c.id, c])),
    [weeklyCycles],
  );

  useEffect(() => {
    function handleOutsideClick(event: MouseEvent) {
      if (
        supplierDropdownRef.current &&
        !supplierDropdownRef.current.contains(event.target as Node)
      ) {
        setSupplierMenuOpen(false);
      }
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setSupplierMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutsideClick);
    window.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      window.removeEventListener("keydown", handleEscape);
    };
  }, []);

  // Sort active suppliers alphabetically so dropdown reflects any newly added profile immediately
  const sortedSuppliers = useMemo(
    () =>
      [...suppliers].sort((a, b) =>
        a.supplierName.localeCompare(b.supplierName),
      ),
    [suppliers],
  );

  // Live filtered dropdown list based on typed text
  const filteredSuppliers = useMemo(() => {
    const q = partyName.trim().toLowerCase();
    if (!q) return sortedSuppliers;
    return sortedSuppliers.filter((s) =>
      s.supplierName.toLowerCase().includes(q),
    );
  }, [sortedSuppliers, partyName]);

  // Strictly resolved linked SupplierAccount (explicit ID selection or exact case-insensitive match)
  const linkedSupplier = useMemo(() => {
    if (selectedSupplierId) {
      const byId = suppliers.find((s) => s.id === selectedSupplierId);
      if (byId) return byId;
    }
    const trimmedLower = partyName.trim().toLowerCase();
    if (!trimmedLower) return null;
    return (
      suppliers.find(
        (s) => s.supplierName.trim().toLowerCase() === trimmedLower,
      ) ?? null
    );
  }, [suppliers, selectedSupplierId, partyName]);

  const parsedAmountNum = Number(amount);
  const validPaymentPreview =
    amount.trim() !== "" && Number.isFinite(parsedAmountNum) && parsedAmountNum > 0
      ? parsedAmountNum
      : 0;
  const projectedSupplierBalance = linkedSupplier
    ? Math.round((linkedSupplier.runningBalance - validPaymentPreview + Number.EPSILON) * 100) /
      100
    : null;

  // Combine saved suppliers + any manually typed parties from past payments
  const partySuggestions = useMemo(() => {
    const unique = new Map<string, string>();
    for (const s of sortedSuppliers) {
      const name = s.supplierName.trim();
      if (name && !unique.has(name.toLowerCase())) {
        unique.set(name.toLowerCase(), name);
      }
    }
    for (const p of supplierPayments) {
      const name = p.partyName.trim();
      if (name && !unique.has(name.toLowerCase())) {
        unique.set(name.toLowerCase(), name);
      }
    }
    return Array.from(unique.values()).sort((a, b) => a.localeCompare(b));
  }, [sortedSuppliers, supplierPayments]);

  const activeCyclePayments = useMemo(() => {
    if (!activeCycle) return [];
    return supplierPayments.filter((p) => p.weekCycleId === activeCycle.id);
  }, [supplierPayments, activeCycle]);

  const activeCycleTotal = useMemo(
    () => activeCyclePayments.reduce((sum, p) => sum + p.amount, 0),
    [activeCyclePayments],
  );

  const filteredReport = useMemo(
    () =>
      buildSupplierPaymentReport({
        shopName,
        currency,
        supplierPayments,
        weeklyCycles,
        cycleSelector: effectiveCycleSelector,
        partyQuery: partyFilter,
        customStartDate,
        customEndDate,
      }),
    [
      shopName,
      currency,
      supplierPayments,
      weeklyCycles,
      effectiveCycleSelector,
      partyFilter,
      customStartDate,
      customEndDate,
    ],
  );

  // Keep raw entry objects aligned with the exact same filters for table/card rendering & delete controls
  const visiblePayments = useMemo(() => {
    const lowerParty = partyFilter.trim().toLowerCase();
    const selectedCycle =
      effectiveCycleSelector !== "ALL" && effectiveCycleSelector !== "CUSTOM"
        ? cycleById.get(effectiveCycleSelector) ?? null
        : null;

    return supplierPayments
      .filter((p) => {
        if (!p || typeof p.amount !== "number" || p.amount <= 0) return false;
        if (selectedCycle) {
          if (p.weekCycleId !== selectedCycle.id) return false;
        } else if (effectiveCycleSelector === "CUSTOM") {
          const d = (p.paymentDate || p.createdAt || "").slice(0, 10);
          if (customStartDate && d < customStartDate) return false;
          if (customEndDate && d > customEndDate) return false;
        }
        if (lowerParty && !p.partyName.toLowerCase().includes(lowerParty)) {
          return false;
        }
        return true;
      })
      .sort((a, b) =>
        `${b.paymentDate}|${b.createdAt}`.localeCompare(
          `${a.paymentDate}|${a.createdAt}`,
        ),
      );
  }, [
    supplierPayments,
    effectiveCycleSelector,
    cycleById,
    customStartDate,
    customEndDate,
    partyFilter,
  ]);

  const selectedCycleObj =
    effectiveCycleSelector !== "ALL" && effectiveCycleSelector !== "CUSTOM"
      ? cycleById.get(effectiveCycleSelector) ?? null
      : null;

  async function handleRecordPayment(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;

    const cleanParty = partyName.trim();
    const parsedAmt = Number(amount);

    if (!cleanParty) {
      setError("Enter a Supplier or Party Name (existing or new).");
      return;
    }
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      setError("Payment amount must be greater than zero.");
      return;
    }

    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `spay_${Date.now()}`;

      const targetCycleId =
        selectedCycleObj?.status === "active"
          ? selectedCycleObj.id
          : activeCycle?.id;

      const res = await fetch("/api/supplier-payments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          ...(linkedSupplier ? { supplierId: linkedSupplier.id } : {}),
          partyName: linkedSupplier ? linkedSupplier.supplierName : cleanParty,
          amount: parsedAmt,
          paymentDate,
          paymentMode,
          weekCycleId: targetCycleId,
          notes: notes.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.overview) {
        throw new Error(data.error || "Failed to save supplier payment.");
      }

      onOverviewUpdate(data.overview as TenantOverview);
      const savedPayment = data.payment as SupplierPaymentEntry | undefined;
      const balanceNote =
        savedPayment && typeof savedPayment.balanceAfter === "number"
          ? ` Remaining Supplier Balance: ${formatCurrency(savedPayment.balanceAfter, currency)}.`
          : "";
      setNotice(
        `Saved ${paymentMode} payment of ${formatCurrency(parsedAmt, currency)} to "${savedPayment?.partyName || cleanParty}".${balanceNote}`,
      );
      setSelectedSupplierId("");
      setPartyName("");
      setSupplierMenuOpen(false);
      setAmount("");
      setNotes("");

      if (targetCycleId && effectiveCycleSelector !== targetCycleId) {
        setCycleSelector(targetCycleId);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save supplier payment.",
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmArchiveWeek() {
    if (!activeCycle || archiving) return;
    setArchiving(true);
    setError(null);
    setNotice(null);
    try {
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `arch_${Date.now()}`;

      const res = await fetch("/api/weekly-cycles/archive", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          weekCycleId: activeCycle.id,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.overview) {
        throw new Error(data.error || "Failed to archive weekly cycle.");
      }

      onOverviewUpdate(data.overview as TenantOverview);
      const nextId = data.nextActiveCycle?.id as string | undefined;
      if (nextId) {
        setCycleSelector(nextId);
      }
      setNotice(
        `Archived "${data.archivedCycle?.label || activeCycle.label}" (${data.archivedPaymentsCount ?? 0} payment(s) preserved permanently) and opened fresh active week.`,
      );
      setArchiveModalOpen(false);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to archive weekly cycle.",
      );
    } finally {
      setArchiving(false);
    }
  }

  async function handleConfirmDeletePayment() {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/supplier-payments/${pendingDelete.id}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok || !data.overview) {
        throw new Error(data.error || "Failed to delete supplier payment.");
      }
      onOverviewUpdate(data.overview as TenantOverview);
      setNotice(
        `Removed payment entry for "${pendingDelete.partyName}" (${formatCurrency(pendingDelete.amount, currency)}).`,
      );
      setPendingDelete(null);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to delete supplier payment.",
      );
    } finally {
      setDeleting(false);
    }
  }

  function handleDownloadPaymentOnlyPdf() {
    setError(null);
    try {
      generateSupplierPaymentPdf(filteredReport);
      setNotice(
        `Downloaded Payment-Only PDF (${filteredReport.rows.length} entry(s), ${filteredReport.partyFilterLabel}).`,
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to generate supplier payment PDF.",
      );
    }
  }

  return (
    <section className="glass-card overflow-hidden rounded-xl">
      <TransactionEditModal
        target={editTarget}
        currency={currency}
        items={[]}
        suppliers={suppliers}
        onOverviewUpdate={onOverviewUpdate}
        onSuccess={(message) => setNotice(message)}
        onClose={() => setEditTarget(null)}
      />

      <LiquidGlassModal
        open={archiveModalOpen && activeCycle !== null}
        busy={archiving}
        tone="primary"
        title="Mark Week Done & Archive"
        description="Zero Auto-Delete Policy: Archiving closes the active cycle cleanly and starts a fresh Monday–Sunday view without deleting any records. Archived weeks remain permanently saved in MongoDB for future PDF re-downloads."
        details={
          activeCycle
            ? [
                { label: "Active Week", value: activeCycle.label },
                {
                  label: "Cycle Window",
                  value: `${activeCycle.startDate} to ${activeCycle.endDate}`,
                },
                {
                  label: "Payments Archived",
                  value: `${activeCyclePayments.length} outgoing entry(s)`,
                },
                {
                  label: "Total Sent",
                  value: formatCurrency(activeCycleTotal, currency),
                },
                {
                  label: "Data Retention",
                  value: "Permanent Archive (No Deletion)",
                },
              ]
            : []
        }
        confirmLabel="Archive & Start Fresh Week"
        onConfirm={handleConfirmArchiveWeek}
        onCancel={() => {
          if (!archiving) setArchiveModalOpen(false);
        }}
      />

      <LiquidGlassModal
        open={pendingDelete !== null}
        busy={deleting}
        tone="danger"
        title="Delete Supplier Payment Entry"
        description="Only owners can delete an outgoing supplier payment record. This will remove only the selected payment row."
        details={
          pendingDelete
            ? [
                { label: "Supplier / Party", value: pendingDelete.partyName },
                {
                  label: "Amount Sent",
                  value: formatCurrency(pendingDelete.amount, currency),
                },
                { label: "Mode", value: pendingDelete.paymentMode },
                { label: "Date", value: pendingDelete.paymentDate },
              ]
            : []
        }
        confirmLabel="Confirm Delete"
        onConfirm={handleConfirmDeletePayment}
        onCancel={() => {
          if (!deleting) setPendingDelete(null);
        }}
      />

      {/* Shared autocomplete list for manual + saved suppliers */}
      <datalist id="supplier-party-suggestions">
        {partySuggestions.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>

      {/* Section Header & Zero Auto-Delete Week Archive Control */}
      <div className="glass-divider-b flex flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-6">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <History className="h-4 w-4 shrink-0 text-accent" />
            <h2 className="text-base font-semibold text-ink">
              Weekly Supplier Payment Ledger
            </h2>
            <span className="glass-subpanel inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-medium text-ink-secondary">
              <ShieldCheck className="h-3 w-3 text-accent" />
              Zero Auto-Delete · Permanent History
            </span>
          </div>
          <p className="mt-1 text-xs text-ink-muted">
            Log weekly outgoing payments to any Supplier / Party (manual or saved) and export a strict Payment-Only AE statement PDF.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {userRole === "owner" ? (
            <button
              type="button"
              disabled={archiving}
              onClick={() => {
                if (!activeCycle) {
                  setError("No active weekly cycle loaded yet. Try reloading or recording a payment first.");
                  return;
                }
                setArchiveModalOpen(true);
              }}
              className="neu-btn inline-flex min-h-[38px] items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium text-ink disabled:opacity-50"
            >
              <Archive className="h-3.5 w-3.5 text-accent" />
              Mark Week Done &amp; Archive
            </button>
          ) : (
            <span className="glass-subpanel rounded-lg px-3 py-2 text-[11px] text-ink-muted">
              Owner role required to archive weeks
            </span>
          )}
        </div>
      </div>

      <div className="space-y-5 p-4 sm:p-6">
        {error && (
          <div className="alert-danger rounded-lg px-3.5 py-2.5 text-xs font-medium">
            {error}
          </div>
        )}
        {notice && (
          <div className="alert-success flex items-center gap-2 rounded-lg px-3.5 py-2.5 text-xs font-medium">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{notice}</span>
          </div>
        )}

        {/* Record Outgoing Payment Form (Reactive Searchable Supplier Dropdown + Linked Balance Deduction) */}
        <form
          ref={paymentFormRef}
          onSubmit={handleRecordPayment}
          className="glass-subpanel space-y-4 rounded-xl p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-ink">
              Record Outgoing Supplier / Party Payment
            </h3>
            {activeCycle && (
              <span className="rounded-md bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-400 ring-1 ring-cyan-400/30">
                Active Cycle: {activeCycle.label}
              </span>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-12">
            {/* Searchable Reactive Supplier / Party Dropdown */}
            <div ref={supplierDropdownRef} className="relative lg:col-span-4">
              <label className="mb-1.5 flex items-center justify-between gap-2 text-xs font-medium text-ink-secondary">
                <span>Supplier / Party Name *</span>
                <span className="text-[11px] text-ink-muted">
                  {sortedSuppliers.length} active supplier{sortedSuppliers.length === 1 ? "" : "s"}
                </span>
              </label>
              <div className="relative flex items-center">
                <input
                  type="text"
                  role="combobox"
                  aria-expanded={supplierMenuOpen}
                  aria-controls="supplier-payment-combobox-list"
                  aria-autocomplete="list"
                  value={partyName}
                  onFocus={() => setSupplierMenuOpen(true)}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setPartyName(nextVal);
                    setSupplierMenuOpen(true);
                    const exact = sortedSuppliers.find(
                      (s) =>
                        s.supplierName.trim().toLowerCase() ===
                        nextVal.trim().toLowerCase(),
                    );
                    setSelectedSupplierId(exact ? exact.id : "");
                  }}
                  placeholder={
                    sortedSuppliers.length > 0
                      ? "Select supplier or type party name..."
                      : "Type supplier / party name..."
                  }
                  maxLength={120}
                  required
                  className="neu-input w-full rounded-lg py-2.5 pl-3 pr-14 text-sm text-ink outline-none"
                />
                {partyName && (
                  <button
                    type="button"
                    aria-label="Clear selected supplier"
                    onClick={() => {
                      setSelectedSupplierId("");
                      setPartyName("");
                      setSupplierMenuOpen(true);
                    }}
                    className="absolute right-8 rounded p-1 text-ink-muted hover:text-ink"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Toggle suppliers dropdown"
                  onClick={() => setSupplierMenuOpen((prev) => !prev)}
                  className="absolute right-2 rounded p-1 text-ink-muted hover:text-ink"
                >
                  <ChevronDown
                    className={`h-4 w-4 transition-transform ${
                      supplierMenuOpen ? "rotate-180 text-accent" : ""
                    }`}
                  />
                </button>
              </div>

              {supplierMenuOpen && (
                <div
                  id="supplier-payment-combobox-list"
                  role="listbox"
                  className="glass-drawer absolute left-0 right-0 z-30 mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-cyan-400/30 p-1.5 shadow-xl"
                >
                  {filteredSuppliers.length > 0 ? (
                    <>
                      <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
                        Active Suppliers ({filteredSuppliers.length})
                      </div>
                      {filteredSuppliers.map((sup) => {
                        const isSelected = linkedSupplier?.id === sup.id;
                        return (
                          <button
                            key={sup.id}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            onClick={() => {
                              setSelectedSupplierId(sup.id);
                              setPartyName(sup.supplierName);
                              setSupplierMenuOpen(false);
                              setError(null);
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                              isSelected
                                ? "border border-cyan-400 bg-cyan-500/15 font-semibold text-ink"
                                : "text-ink hover:bg-cyan-500/10"
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              {isSelected ? (
                                <Check className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
                              ) : null}
                              <div className="min-w-0">
                                <div className="truncate font-medium text-ink">
                                  {sup.supplierName}
                                </div>
                                {sup.billDate ? (
                                  <div className="text-[10px] text-ink-muted">
                                    Last Bill: {sup.billDate}
                                  </div>
                                ) : null}
                              </div>
                            </div>
                            <span className="tabular-nums shrink-0 rounded-md bg-cyan-500/10 px-2 py-0.5 text-[11px] font-semibold text-accent">
                              Bal: {formatCurrency(sup.runningBalance, currency)}
                            </span>
                          </button>
                        );
                      })}
                    </>
                  ) : (
                    <div className="px-3 py-2 text-xs text-ink-muted">
                      No matching saved supplier profile.
                    </div>
                  )}

                  {partyName.trim() &&
                    !sortedSuppliers.some(
                      (s) =>
                        s.supplierName.trim().toLowerCase() ===
                        partyName.trim().toLowerCase(),
                    ) && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedSupplierId("");
                          setSupplierMenuOpen(false);
                        }}
                        className="mt-1 flex w-full items-center justify-between gap-2 rounded-lg border border-dashed border-cyan-400/40 bg-cyan-500/5 px-2.5 py-2 text-left text-xs text-ink hover:bg-cyan-500/10"
                      >
                        <span>
                          Use one-off party: &ldquo;{partyName.trim()}&rdquo;
                        </span>
                        <span className="text-[10px] font-medium text-ink-muted">
                          Manual entry
                        </span>
                      </button>
                    )}
                </div>
              )}
            </div>

            <div className="lg:col-span-2">
              <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                Amount ({currency}) *
              </label>
              <input
                type="number"
                min="1"
                step="any"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="e.g. 25000"
                required
                className="neu-input w-full rounded-lg px-3 py-2.5 text-sm tabular-nums text-ink outline-none"
              />
            </div>

            <div className="lg:col-span-2">
              <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                Payment Date
              </label>
              <input
                type="date"
                value={paymentDate}
                onChange={(e) => setPaymentDate(e.target.value)}
                className="neu-input w-full rounded-lg px-3 py-2.5 text-sm text-ink outline-none"
              />
            </div>

            <div className="lg:col-span-2">
              <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                Payment Mode
              </label>
              <select
                value={paymentMode}
                onChange={(e) =>
                  setPaymentMode(e.target.value as SupplierPaymentMode)
                }
                className="neu-input w-full rounded-lg px-3 py-2.5 text-sm text-ink outline-none"
              >
                <option value="Cash">Cash</option>
                <option value="Bank / Online">Bank / Online</option>
              </select>
            </div>

            <div className="lg:col-span-2 flex items-end">
              <button
                type="submit"
                disabled={saving}
                className="neu-btn-primary inline-flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-lg px-3 text-sm font-medium disabled:opacity-60"
              >
                {saving ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Saving...
                  </>
                ) : (
                  <>
                    <Plus className="h-4 w-4" />
                    Add Payment
                  </>
                )}
              </button>
            </div>

            <div className="sm:col-span-2 lg:col-span-12">
              <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                Payment Note / Slip Reference (Optional)
              </label>
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                maxLength={240}
                placeholder="e.g. Meezan Online Ref #4412, Cash handed at counter, Partial weekly clearance"
                className="neu-input w-full rounded-lg px-3 py-2 text-xs text-ink outline-none"
              />
            </div>

            {linkedSupplier && (
              <div className="sm:col-span-2 lg:col-span-12">
                <div className="glass-card flex flex-wrap items-center justify-between gap-3 rounded-xl border border-cyan-400/30 bg-cyan-500/10 px-4 py-3 text-xs">
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
                    <div>
                      <span className="text-ink-muted">Linked Supplier: </span>
                      <span className="font-semibold text-ink">
                        {linkedSupplier.supplierName}
                      </span>
                    </div>
                    <div>
                      <span className="text-ink-muted">Current Updated Balance: </span>
                      <span className="tabular-nums font-semibold text-warning">
                        {formatCurrency(linkedSupplier.runningBalance, currency)}
                      </span>
                    </div>
                    {validPaymentPreview > 0 && projectedSupplierBalance !== null && (
                      <div>
                        <span className="text-ink-muted">Remaining After Payment: </span>
                        <span
                          className={`tabular-nums font-semibold ${
                            projectedSupplierBalance <= 0
                              ? "text-success"
                              : "text-accent"
                          }`}
                        >
                          {formatCurrency(projectedSupplierBalance, currency)}
                        </span>
                      </div>
                    )}
                  </div>
                  {linkedSupplier.runningBalance > 0 && (
                    <button
                      type="button"
                      onClick={() => setAmount(String(linkedSupplier.runningBalance))}
                      className="neu-btn rounded-lg px-3 py-1.5 text-[11px] font-medium text-accent"
                    >
                      Pay Full Balance ({formatCurrency(linkedSupplier.runningBalance, currency)})
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </form>

        {/* Week / History Filter + Party Search + Strict Payment-Only PDF Download */}
        <div className="glass-subpanel space-y-3 rounded-xl p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium text-ink-secondary">
              <CalendarRange className="h-4 w-4 text-accent" />
              <span>Filter Ledger &amp; Generate Payment-Only PDF</span>
            </div>
            <span className="text-[11px] font-medium text-ink-muted">
              PDF contains strictly outgoing supplier payments (no expenses, sales, or stock)
            </span>
          </div>

          <div className="grid gap-3 md:grid-cols-12">
            <div className="md:col-span-5">
              <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                Week / History Selector
              </label>
              <select
                value={effectiveCycleSelector}
                onChange={(e) => setCycleSelector(e.target.value)}
                className="neu-input w-full rounded-lg px-3 py-2.5 text-sm text-ink outline-none"
              >
                {weeklyCycles.map((cycle) => (
                  <option key={cycle.id} value={cycle.id}>
                    {cycle.label}{" "}
                    {cycle.status === "active" ? "(Active Week)" : "(Archived)"}
                  </option>
                ))}
                <option value="ALL">All Recorded Weeks (Permanent History)</option>
                <option value="CUSTOM">Custom Date Range</option>
              </select>
            </div>

            <div className="md:col-span-4">
              <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                Filter by Party / Supplier Name
              </label>
              <div className="relative flex items-center">
                <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-ink-muted" />
                <input
                  type="text"
                  list="supplier-party-suggestions"
                  value={partyFilter}
                  onChange={(e) => setPartyFilter(e.target.value)}
                  placeholder="All Parties (type name to filter...)"
                  className="neu-input w-full rounded-lg py-2.5 pl-8 pr-8 text-sm text-ink outline-none"
                />
                {partyFilter && (
                  <button
                    type="button"
                    aria-label="Clear party filter"
                    onClick={() => setPartyFilter("")}
                    className="absolute right-2 rounded p-1 text-ink-muted hover:text-ink"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>

            <div className="md:col-span-3 flex items-end">
              <button
                type="button"
                onClick={handleDownloadPaymentOnlyPdf}
                className="neu-btn inline-flex min-h-[42px] w-full items-center justify-center gap-2 rounded-lg border border-cyan-400/40 bg-cyan-500/10 px-3.5 text-xs font-semibold text-ink hover:bg-cyan-500/20"
              >
                <FileDown className="h-4 w-4 text-accent" />
                Download Payment-Only PDF
              </button>
            </div>
          </div>

          {effectiveCycleSelector === "CUSTOM" && (
            <div className="grid gap-3 pt-1 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                  From Date
                </label>
                <input
                  type="date"
                  value={customStartDate}
                  onChange={(e) => setCustomStartDate(e.target.value)}
                  className="neu-input w-full rounded-lg px-3 py-2 text-sm text-ink outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                  To Date
                </label>
                <input
                  type="date"
                  value={customEndDate}
                  onChange={(e) => setCustomEndDate(e.target.value)}
                  className="neu-input w-full rounded-lg px-3 py-2 text-sm text-ink outline-none"
                />
              </div>
            </div>
          )}

          {/* Filtered Summary Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/10 px-3.5 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ink-secondary">
              <span>
                Period:{" "}
                <strong className="font-semibold text-ink">
                  {filteredReport.periodLabel}
                </strong>
              </span>
              <span>
                Party Scope:{" "}
                <strong className="font-semibold text-ink">
                  {filteredReport.partyFilterLabel}
                </strong>
              </span>
              <span>
                Entries:{" "}
                <strong className="tabular-nums font-semibold text-ink">
                  {filteredReport.rows.length}
                </strong>
              </span>
            </div>
            <div className="tabular-nums text-sm font-semibold text-accent">
              Total Paid: {formatCurrency(filteredReport.totalAmountPaid, currency)}
            </div>
          </div>
        </div>

        {/* Payments Table (Desktop) + Responsive Cards (Mobile) */}
        {visiblePayments.length === 0 ? (
          <div className="glass-subpanel rounded-xl px-4 py-8 text-center text-sm text-ink-muted">
            No supplier payments match the selected week / party filter. Record a payment above or switch weeks in the History Selector.
          </div>
        ) : (
          <>
            <div className="hidden overflow-x-auto rounded-xl md:block">
              <table className="glass-table w-full text-left text-xs sm:text-sm">
                <thead>
                  <tr className="text-ink-muted">
                    <th className="px-4 py-3 font-medium">Date</th>
                    <th className="px-4 py-3 font-medium">Supplier / Party</th>
                    <th className="px-4 py-3 font-medium">Mode</th>
                    <th className="px-4 py-3 font-medium">Week Cycle</th>
                    <th className="px-4 py-3 font-medium">Notes</th>
                    <th className="px-4 py-3 text-right font-medium">
                      Amount Sent
                    </th>
                    {userRole === "owner" && (
                      <th className="px-4 py-3 text-right font-medium">
                        Action
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {visiblePayments.map((payment) => {
                    const cycle = cycleById.get(payment.weekCycleId);
                    return (
                      <tr key={payment.id} className="align-middle">
                        <td className="whitespace-nowrap px-4 py-3 tabular-nums text-ink-secondary">
                          {payment.paymentDate}
                        </td>
                        <td className="px-4 py-3 font-medium text-ink">
                          <button
                            type="button"
                            title="Click to filter by this party"
                            onClick={() => setPartyFilter(payment.partyName)}
                            className="text-left hover:text-accent hover:underline"
                          >
                            {payment.partyName}
                          </button>
                          {typeof payment.balanceAfter === "number" && (
                            <div className="mt-0.5 tabular-nums text-[10px] text-ink-muted">
                              Balance: {formatCurrency(payment.balanceBefore ?? 0, currency)} →{" "}
                              <span className="font-semibold text-accent">
                                {formatCurrency(payment.balanceAfter, currency)}
                              </span>
                            </div>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <span className="glass-subpanel inline-flex rounded-md px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
                            {payment.paymentMode}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <span
                            className={`inline-flex rounded-md px-2 py-0.5 text-[11px] font-medium ${
                              payment.archived || cycle?.status === "archived"
                                ? "bg-slate-500/15 text-ink-secondary ring-1 ring-slate-400/30"
                                : "bg-cyan-500/10 text-cyan-400 ring-1 ring-cyan-400/30"
                            }`}
                          >
                            {cycle?.label || "Week Cycle"}{" "}
                            {payment.archived || cycle?.status === "archived"
                              ? "· Archived"
                              : "· Active"}
                          </span>
                        </td>
                        <td className="max-w-[240px] truncate px-4 py-3 text-xs text-ink-muted">
                          {payment.notes || "—"}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right font-semibold tabular-nums text-ink">
                          {formatCurrency(payment.amount, currency)}
                        </td>
                        {userRole === "owner" && (
                          <td className="whitespace-nowrap px-4 py-3 text-right">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                aria-label={`Edit payment to ${payment.partyName}`}
                                title="Edit payment"
                                onClick={() =>
                                  setEditTarget({
                                    kind: "supplier_payment",
                                    payment,
                                  })
                                }
                                className="neu-btn inline-flex h-8 w-8 items-center justify-center rounded-lg text-accent hover:text-ink"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                aria-label={`Delete payment to ${payment.partyName}`}
                                title="Delete payment"
                                onClick={() => setPendingDelete(payment)}
                                className="neu-btn inline-flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted hover:text-rose-400"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Cards */}
            <div className="space-y-3 md:hidden">
              {visiblePayments.map((payment) => {
                const cycle = cycleById.get(payment.weekCycleId);
                return (
                  <div
                    key={payment.id}
                    className="glass-subpanel space-y-2 rounded-xl p-3.5 text-xs"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <button
                          type="button"
                          onClick={() => setPartyFilter(payment.partyName)}
                          className="block truncate text-left text-sm font-semibold text-ink hover:text-accent"
                        >
                          {payment.partyName}
                        </button>
                        <div className="mt-0.5 tabular-nums text-[11px] text-ink-muted">
                          {payment.paymentDate} · {payment.paymentMode}
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="tabular-nums text-sm font-semibold text-accent">
                          {formatCurrency(payment.amount, currency)}
                        </div>
                        {typeof payment.balanceAfter === "number" && (
                          <div className="tabular-nums text-[10px] text-ink-muted">
                            Rem: {formatCurrency(payment.balanceAfter, currency)}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span
                        className={`inline-flex rounded-md px-2 py-0.5 text-[10px] font-medium ${
                          payment.archived || cycle?.status === "archived"
                            ? "bg-slate-500/15 text-ink-secondary ring-1 ring-slate-400/30"
                            : "bg-cyan-500/10 text-cyan-400 ring-1 ring-cyan-400/30"
                        }`}
                      >
                        {cycle?.label || "Week Cycle"}{" "}
                        {payment.archived || cycle?.status === "archived"
                          ? "· Archived"
                          : "· Active"}
                      </span>

                      {userRole === "owner" && (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              setEditTarget({
                                kind: "supplier_payment",
                                payment,
                              })
                            }
                            className="neu-btn inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] text-accent hover:text-ink"
                          >
                            <Pencil className="h-3 w-3" />
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => setPendingDelete(payment)}
                            className="neu-btn inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] text-ink-muted hover:text-rose-400"
                          >
                            <Trash2 className="h-3 w-3" />
                            Delete
                          </button>
                        </div>
                      )}
                    </div>

                    {payment.notes && (
                      <p className="text-[11px] text-ink-muted">{payment.notes}</p>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

