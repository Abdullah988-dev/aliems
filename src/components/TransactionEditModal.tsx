"use client";

import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Pencil,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { roundMoney } from "@/lib/accounting";
import { formatCurrency, formatSignedCurrency } from "@/lib/format";
import type {
  InventoryItem,
  LedgerEntry,
  SupplierAccount,
  SupplierPaymentEntry,
  SupplierPaymentMode,
  TenantOverview,
  WeeklySettlement,
} from "@/types/domain";

export type EditTransactionTarget =
  | { kind: "ledger"; entry: LedgerEntry }
  | { kind: "settlement"; settlement: WeeklySettlement }
  | { kind: "supplier_payment"; payment: SupplierPaymentEntry };

interface TransactionEditModalProps {
  target: EditTransactionTarget | null;
  currency: string;
  items: InventoryItem[];
  suppliers: SupplierAccount[];
  onOverviewUpdate: (overview: TenantOverview) => void;
  onSuccess: (message: string) => void;
  onClose: () => void;
}

export function TransactionEditModal({
  target,
  currency,
  items,
  suppliers,
  onOverviewUpdate,
  onSuccess,
  onClose,
}: TransactionEditModalProps) {
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Common + ledger/sale fields
  const [itemId, setItemId] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [unitPrice, setUnitPrice] = useState("0");
  const [amountInput, setAmountInput] = useState("0");
  const [partyName, setPartyName] = useState("");
  const [selectedSupplierId, setSelectedSupplierId] = useState("");
  const [dateInput, setDateInput] = useState("");
  const [reference, setReference] = useState("");
  const [weekLabel, setWeekLabel] = useState("");
  const [settlementMethod, setSettlementMethod] =
    useState<WeeklySettlement["settlementMethod"]>("bank_transfer");
  const [paymentMode, setPaymentMode] = useState<SupplierPaymentMode>("Cash");
  const [notes, setNotes] = useState("");

  const activeItems = useMemo(
    () => items.filter((i) => !i.isDeleted),
    [items],
  );

  useEffect(() => {
    if (!target) return;
    setError(null);
    setSaving(false);
    setDeleting(false);
    setConfirmDelete(false);

    if (target.kind === "ledger") {
      const e = target.entry;
      setItemId(e.itemId || "");
      setQuantity(String(e.quantity ?? 1));
      setUnitPrice(
        String(
          e.type === "SALE_DISPATCH"
            ? e.unitSalePrice ?? 0
            : e.unitCostPrice ?? 0,
        ),
      );
      setAmountInput(
        String(e.type === "WEEKLY_SETTLEMENT" ? Math.abs(e.receivableDelta) : 0),
      );
      setPartyName(e.partyName || "");
      setSelectedSupplierId("");
      setDateInput((e.billDate || e.createdAt).slice(0, 10));
      setReference(e.reference || "");
      setNotes(e.notes || "");
    } else if (target.kind === "settlement") {
      const s = target.settlement;
      setAmountInput(String(s.settledAmount));
      setPartyName(s.recipientName || "");
      setSettlementMethod(s.settlementMethod);
      setWeekLabel(s.weekLabel || "");
      setDateInput(s.createdAt.slice(0, 10));
      setReference(s.reference || "");
      setNotes(s.notes || "");
    } else {
      const p = target.payment;
      setSelectedSupplierId(p.supplierId || "");
      setPartyName(p.partyName || "");
      setAmountInput(String(p.amount));
      setDateInput(p.paymentDate || p.createdAt.slice(0, 10));
      setPaymentMode(p.paymentMode);
      setNotes(p.notes || "");
    }
  }, [target]);

  useEffect(() => {
    if (!target) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !saving && !deleting) onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [target, saving, deleting, onClose]);

  const saleImpactPreview = useMemo(() => {
    if (!target || target.kind !== "ledger") return null;
    const e = target.entry;
    if (e.type !== "SALE_DISPATCH" && e.type !== "STOCK_IN" && e.type !== "OPENING_STOCK") {
      return null;
    }

    const oldQty = e.quantity ?? 0;
    const parsedQty = Math.round(Number(quantity) || 0);
    const parsedPrice = Number(unitPrice);
    const safePrice =
      Number.isFinite(parsedPrice) && parsedPrice >= 0 ? roundMoney(parsedPrice) : 0;
    const selectedSku =
      items.find((i) => i.id === (itemId || e.itemId)) ?? null;

    if (e.type === "SALE_DISPATCH") {
      const isSwapped = Boolean(selectedSku && selectedSku.id !== e.itemId);
      const stockDeltaSame = oldQty - parsedQty; // + returns stock, - deducts stock
      const availableAfter = selectedSku
        ? isSwapped
          ? selectedSku.qtyOnHand - parsedQty
          : selectedSku.qtyOnHand + stockDeltaSame
        : 0;
      const newTotal = roundMoney(parsedQty * safePrice);
      const oldTotal = roundMoney(e.receivableDelta);
      return {
        mode: "sale" as const,
        skuLabel: selectedSku ? `${selectedSku.sku} · ${selectedSku.name}` : e.itemSku || "SKU",
        stockDelta: isSwapped ? -parsedQty : stockDeltaSame,
        availableAfter,
        insufficient: availableAfter < 0,
        oldTotal,
        newTotal,
        financialDiff: roundMoney(newTotal - oldTotal),
      };
    }

    const qtyDelta = parsedQty - oldQty;
    const availableAfter = selectedSku ? selectedSku.qtyOnHand + qtyDelta : 0;
    const newCostTotal = roundMoney(parsedQty * safePrice);
    const oldCostTotal = roundMoney(e.inventoryCostDelta);
    return {
      mode: "stock_in" as const,
      skuLabel: selectedSku ? `${selectedSku.sku} · ${selectedSku.name}` : e.itemSku || "SKU",
      stockDelta: qtyDelta,
      availableAfter,
      insufficient: availableAfter < 0,
      oldTotal: oldCostTotal,
      newTotal: newCostTotal,
      financialDiff: roundMoney(newCostTotal - oldCostTotal),
    };
  }, [target, items, itemId, quantity, unitPrice]);

  const supplierPayPreview = useMemo(() => {
    if (!target || target.kind !== "supplier_payment") return null;
    const p = target.payment;
    const parsedAmt = Number(amountInput);
    const validAmt =
      Number.isFinite(parsedAmt) && parsedAmt > 0 ? roundMoney(parsedAmt) : 0;

    const nextSupplier = selectedSupplierId
      ? suppliers.find((s) => s.id === selectedSupplierId) ?? null
      : suppliers.find(
          (s) =>
            s.supplierName.trim().toLowerCase() === partyName.trim().toLowerCase(),
        ) ?? null;

    if (!nextSupplier) return null;

    // Account cleanly if same supplier as original vs switched supplier
    const baseBalanceBeforePayment =
      p.supplierId === nextSupplier.id
        ? roundMoney(nextSupplier.runningBalance + p.amount)
        : roundMoney(nextSupplier.runningBalance);
    const projectedBalanceAfter = roundMoney(baseBalanceBeforePayment - validAmt);

    return {
      supplierName: nextSupplier.supplierName,
      baseBalanceBeforePayment,
      projectedBalanceAfter,
      diffFromCurrent: roundMoney(projectedBalanceAfter - nextSupplier.runningBalance),
    };
  }, [target, suppliers, selectedSupplierId, partyName, amountInput]);

  if (!target) return null;

  async function handleDeleteRecord() {
    if (!target || deleting || saving) return;
    setError(null);
    setDeleting(true);
    try {
      const url =
        target.kind === "ledger"
          ? target.entry.type === "SALE_DISPATCH"
            ? `/api/sales/${target.entry.id}`
            : `/api/ledger/${target.entry.id}`
          : target.kind === "settlement"
            ? `/api/settlements/${target.settlement.id}`
            : `/api/supplier-payments/${target.payment.id}`;

      const res = await fetch(url, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.overview) {
        throw new Error(data.error || "Failed to delete transaction record.");
      }

      onOverviewUpdate(data.overview as TenantOverview);
      const label =
        target.kind === "ledger"
          ? target.entry.reference
          : target.kind === "settlement"
            ? target.settlement.reference
            : target.payment.partyName;
      onSuccess(
        target.kind === "ledger" && target.entry.type === "SALE_DISPATCH"
          ? `Returned/deleted sale (${label}), restored +${target.entry.quantity ?? 0} units to inventory stock, and recalculated sales, cash & receivables.`
          : `Deleted record (${label}), reversed stock/balance impact, and logged deletion in Audit Trail.`,
      );
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to delete transaction record.",
      );
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!target || saving) return;

    setError(null);
    setSaving(true);
    try {
      let url = "";
      let body: Record<string, unknown> = {};

      if (target.kind === "ledger") {
        const entry = target.entry;
        url = `/api/ledger/${entry.id}`;

        if (entry.type === "SALE_DISPATCH") {
          const parsedQty = Number(quantity);
          const parsedPrice = Number(unitPrice);
          if (!Number.isInteger(parsedQty) || parsedQty < 1) {
            throw new Error("Sold quantity must be a whole number of at least 1.");
          }
          if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
            throw new Error("Unit sale price must be a non-negative number.");
          }
          body = {
            itemId: itemId || entry.itemId,
            quantity: parsedQty,
            unitSalePrice: roundMoney(parsedPrice),
            partyName: partyName.trim(),
            date: dateInput,
            reference: reference.trim(),
            notes: notes.trim(),
          };
        } else if (
          (entry.type === "STOCK_IN" || entry.type === "OPENING_STOCK") &&
          entry.itemId
        ) {
          const parsedQty = Number(quantity);
          const parsedCost = Number(unitPrice);
          if (!Number.isInteger(parsedQty) || parsedQty < 1) {
            throw new Error("Stock quantity must be a whole number of at least 1.");
          }
          if (!Number.isFinite(parsedCost) || parsedCost < 0) {
            throw new Error("Unit cost price must be a non-negative number.");
          }
          body = {
            quantity: parsedQty,
            unitCostPrice: roundMoney(parsedCost),
            partyName: partyName.trim(),
            date: dateInput,
            reference: reference.trim(),
            notes: notes.trim(),
          };
        } else if (entry.type === "WEEKLY_SETTLEMENT") {
          const parsedAmt = Number(amountInput);
          if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
            throw new Error("Settlement amount must be greater than zero.");
          }
          body = {
            settledAmount: roundMoney(parsedAmt),
            partyName: partyName.trim(),
            date: dateInput,
            reference: reference.trim(),
            notes: notes.trim(),
          };
        } else {
          body = {
            partyName: partyName.trim(),
            date: dateInput,
            reference: reference.trim(),
            notes: notes.trim(),
          };
        }
      } else if (target.kind === "settlement") {
        const parsedAmt = Number(amountInput);
        if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
          throw new Error("Settlement amount must be greater than zero.");
        }
        url = `/api/settlements/${target.settlement.id}`;
        body = {
          settledAmount: roundMoney(parsedAmt),
          recipientName: partyName.trim(),
          settlementMethod,
          weekLabel: weekLabel.trim(),
          date: dateInput,
          reference: reference.trim(),
          notes: notes.trim(),
        };
      } else {
        const parsedAmt = Number(amountInput);
        if (!partyName.trim()) {
          throw new Error("Supplier / Party name is required.");
        }
        if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
          throw new Error("Payment amount must be greater than zero.");
        }
        url = `/api/supplier-payments/${target.payment.id}`;
        body = {
          supplierId: selectedSupplierId || null,
          partyName: partyName.trim(),
          amount: roundMoney(parsedAmt),
          paymentDate: dateInput,
          paymentMode,
          notes: notes.trim(),
        };
      }

      const res = await fetch(url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.overview) {
        throw new Error(data.error || "Failed to save transaction edit.");
      }

      onOverviewUpdate(data.overview as TenantOverview);
      const auditSummary =
        (data.auditLog?.summary as string | undefined) ||
        "Transaction updated and balances recalculated.";
      onSuccess(`${auditSummary} (Logged in Audit Trail)`);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save transaction edit.",
      );
    } finally {
      setSaving(false);
    }
  }

  const modalTitle =
    target.kind === "ledger"
      ? target.entry.type === "SALE_DISPATCH"
        ? "Edit Sale Dispatch & Stock"
        : `Edit Ledger Entry (${target.entry.reference})`
      : target.kind === "settlement"
        ? `Edit Weekly Settlement (${target.settlement.reference})`
        : `Edit Supplier Payment (${target.payment.partyName})`;

  return (
    <div
      className="liquid-glass-backdrop fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="tx-edit-modal-title"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="liquid-glass-modal max-h-[90vh] w-full max-w-[95vw] overflow-y-auto overscroll-contain p-4 sm:max-w-xl sm:p-6"
      >
        <div className="relative z-10 space-y-4">
          {/* Header */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="neu-btn-primary flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                <Pencil className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h3
                  id="tx-edit-modal-title"
                  className="break-words text-base font-semibold text-ink"
                >
                  {modalTitle}
                </h3>
                <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-ink-muted">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-accent" />
                  Owner-only correction · Logged in Audit Trail with old vs. new values
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              aria-label="Close edit modal"
              className="neu-btn flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-ink-secondary sm:h-9 sm:w-9 sm:rounded-lg"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {error && (
            <div className="alert-danger flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Fields by transaction kind */}
          {target.kind === "ledger" && (
            <div className="space-y-3.5">
              {target.entry.type === "SALE_DISPATCH" && (
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Item SKU
                  </label>
                  <select
                    value={itemId}
                    onChange={(e) => setItemId(e.target.value)}
                    className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  >
                    {activeItems.map((it) => (
                      <option key={it.id} value={it.id}>
                        [{it.sku}] {it.brand ? `${it.brand} ` : ""}
                        {it.name} ({it.qtyOnHand} left)
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {(target.entry.type === "SALE_DISPATCH" ||
                ((target.entry.type === "STOCK_IN" ||
                  target.entry.type === "OPENING_STOCK") &&
                  target.entry.itemId)) && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs font-medium text-ink-secondary">
                      Quantity
                    </label>
                    <input
                      type="number"
                      min={1}
                      step={1}
                      required
                      value={quantity}
                      onChange={(e) => setQuantity(e.target.value)}
                      className="neu-input tabular-nums min-h-[42px] w-full rounded-xl px-3 text-sm sm:h-10"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-ink-secondary">
                      {target.entry.type === "SALE_DISPATCH"
                        ? `Unit Sale Price (${currency})`
                        : `Unit Cost Price (${currency})`}
                    </label>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      required
                      value={unitPrice}
                      onChange={(e) => setUnitPrice(e.target.value)}
                      className="neu-input tabular-nums min-h-[42px] w-full rounded-xl px-3 text-sm sm:h-10"
                    />
                  </div>
                </div>
              )}

              {target.entry.type === "WEEKLY_SETTLEMENT" && (
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Settlement Amount ({currency})
                  </label>
                  <input
                    type="number"
                    min={0.01}
                    step="0.01"
                    required
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                    className="neu-input tabular-nums min-h-[42px] w-full rounded-xl px-3 text-sm sm:h-10"
                  />
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    {target.entry.type === "SALE_DISPATCH"
                      ? "Customer Name"
                      : target.entry.type === "WEEKLY_SETTLEMENT"
                        ? "Recipient / Party"
                        : "Supplier / Party Name"}
                  </label>
                  <input
                    type="text"
                    maxLength={120}
                    value={partyName}
                    onChange={(e) => setPartyName(e.target.value)}
                    placeholder="Optional"
                    className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Transaction Date
                  </label>
                  <input
                    type="date"
                    value={dateInput}
                    onChange={(e) => setDateInput(e.target.value)}
                    className="neu-input tabular-nums min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Reference
                  </label>
                  <input
                    type="text"
                    maxLength={60}
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Notes
                  </label>
                  <input
                    type="text"
                    maxLength={240}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  />
                </div>
              </div>

              {saleImpactPreview && (
                <div className="glass-subpanel space-y-1.5 rounded-xl border border-cyan-400/30 bg-cyan-500/10 p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-muted">Stock Adjustment</span>
                    <span
                      className={`tabular-nums font-semibold ${
                        saleImpactPreview.insufficient ? "text-danger" : "text-ink"
                      }`}
                    >
                      {saleImpactPreview.stockDelta >= 0
                        ? `+${saleImpactPreview.stockDelta} pcs returned`
                        : `${saleImpactPreview.stockDelta} pcs deducted`}{" "}
                      (After: {saleImpactPreview.availableAfter} pcs)
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-muted">
                      {saleImpactPreview.mode === "sale"
                        ? "New Sale Total"
                        : "New Cost Total"}
                    </span>
                    <span className="tabular-nums font-semibold text-accent">
                      {formatCurrency(saleImpactPreview.newTotal, currency)} (
                      {formatSignedCurrency(saleImpactPreview.financialDiff, currency)})
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          {target.kind === "settlement" && (
            <div className="space-y-3.5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Settlement Amount ({currency}) *
                  </label>
                  <input
                    type="number"
                    min={0.01}
                    step="0.01"
                    required
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                    className="neu-input tabular-nums min-h-[42px] w-full rounded-xl px-3 text-sm sm:h-10"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Clearing Method
                  </label>
                  <select
                    value={settlementMethod}
                    onChange={(e) =>
                      setSettlementMethod(
                        e.target.value as WeeklySettlement["settlementMethod"],
                      )
                    }
                    className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  >
                    <option value="bank_transfer">Bank Transfer</option>
                    <option value="cash_handover">Cash Handover</option>
                    <option value="cheque">Cheque Clearing</option>
                    <option value="other">Other</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Recipient / Party Name
                  </label>
                  <input
                    type="text"
                    maxLength={120}
                    value={partyName}
                    onChange={(e) => setPartyName(e.target.value)}
                    className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Settlement Date
                  </label>
                  <input
                    type="date"
                    value={dateInput}
                    onChange={(e) => setDateInput(e.target.value)}
                    className="neu-input tabular-nums min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Week Label
                  </label>
                  <input
                    type="text"
                    maxLength={60}
                    value={weekLabel}
                    onChange={(e) => setWeekLabel(e.target.value)}
                    className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Reference ID
                  </label>
                  <input
                    type="text"
                    maxLength={60}
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-ink-secondary">
                  Notes
                </label>
                <input
                  type="text"
                  maxLength={240}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                />
              </div>
            </div>
          )}

          {target.kind === "supplier_payment" && (
            <div className="space-y-3.5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Link Supplier Account
                  </label>
                  <select
                    value={selectedSupplierId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setSelectedSupplierId(nextId);
                      const sup = suppliers.find((s) => s.id === nextId);
                      if (sup) setPartyName(sup.supplierName);
                    }}
                    className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  >
                    <option value="">-- Manual / Custom Party --</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.supplierName} (Bal: {formatCurrency(s.runningBalance, currency)})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Supplier / Party Name *
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={120}
                    value={partyName}
                    onChange={(e) => {
                      setPartyName(e.target.value);
                      const exact = suppliers.find(
                        (s) =>
                          s.supplierName.trim().toLowerCase() ===
                          e.target.value.trim().toLowerCase(),
                      );
                      setSelectedSupplierId(exact ? exact.id : "");
                    }}
                    className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Amount Sent ({currency}) *
                  </label>
                  <input
                    type="number"
                    min={1}
                    step="any"
                    required
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                    className="neu-input tabular-nums min-h-[42px] w-full rounded-xl px-3 text-sm sm:h-10"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Payment Date
                  </label>
                  <input
                    type="date"
                    value={dateInput}
                    onChange={(e) => setDateInput(e.target.value)}
                    className="neu-input tabular-nums min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-ink-secondary">
                    Payment Mode
                  </label>
                  <select
                    value={paymentMode}
                    onChange={(e) =>
                      setPaymentMode(e.target.value as SupplierPaymentMode)
                    }
                    className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                  >
                    <option value="Cash">Cash</option>
                    <option value="Bank / Online">Bank / Online</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-ink-secondary">
                  Notes / Slip Reference
                </label>
                <input
                  type="text"
                  maxLength={240}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="neu-input min-h-[42px] w-full rounded-xl px-3 text-xs sm:h-10"
                />
              </div>

              {supplierPayPreview && (
                <div className="glass-subpanel space-y-1.5 rounded-xl border border-cyan-400/30 bg-cyan-500/10 p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-muted">
                      Supplier Base Balance (Before Payment)
                    </span>
                    <span className="tabular-nums font-medium text-warning">
                      {formatCurrency(supplierPayPreview.baseBalanceBeforePayment, currency)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-muted">Projected Remaining Balance</span>
                    <span className="tabular-nums font-semibold text-accent">
                      {formatCurrency(supplierPayPreview.projectedBalanceAfter, currency)}
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Footer Buttons */}
          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              {confirmDelete ? (
                <div className="flex flex-col gap-2">
                  {target.kind === "ledger" &&
                    target.entry.type === "SALE_DISPATCH" && (
                      <p className="text-[11px] font-medium text-warning">
                        Deleting/returning this sale will add{" "}
                        {target.entry.quantity ?? 0}{" "}
                        {(target.entry.quantity ?? 0) === 1 ? "unit" : "units"}{" "}
                        back to inventory stock. Continue?
                      </p>
                    )}
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={deleting || saving}
                      onClick={handleDeleteRecord}
                      className="neu-btn-danger inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold disabled:opacity-50"
                    >
                      {deleting ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          Processing...
                        </>
                      ) : (
                        <>
                          <Trash2 className="h-3.5 w-3.5" />
                          {target.kind === "ledger" &&
                          target.entry.type === "SALE_DISPATCH"
                            ? "Confirm Return & Restock"
                            : "Confirm Delete"}
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={() => setConfirmDelete(false)}
                      className="neu-btn min-h-[40px] rounded-xl px-3 text-xs text-ink-secondary"
                    >
                      Keep
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={saving || deleting}
                  onClick={() => setConfirmDelete(true)}
                  className="neu-btn-danger inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-xl px-3.5 text-xs font-medium sm:w-auto"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {target.kind === "ledger" &&
                  target.entry.type === "SALE_DISPATCH"
                    ? "Return / Delete Sale"
                    : "Delete"}
                </button>
              )}
            </div>

            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
              <button
                type="button"
                disabled={saving || deleting}
                onClick={onClose}
                className="neu-btn min-h-[42px] rounded-xl px-4 text-xs font-medium text-ink"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || deleting || Boolean(saleImpactPreview?.insufficient)}
                className="neu-btn-primary inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl px-5 text-xs font-semibold disabled:opacity-50"
              >
                {saving ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Recalculating &amp; Saving...
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Save Changes &amp; Recalculate
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}

