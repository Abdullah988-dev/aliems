"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  FileText,
  Loader2,
  Plus,
  ReceiptText,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { roundMoney } from "@/lib/accounting";
import { formatCurrency, formatSignedCurrency } from "@/lib/format";
import type {
  Category,
  InventoryItem,
  ScannedSaleBillItem,
  ScannedSaleBillPayload,
  TenantOverview,
} from "@/types/domain";

interface CustomerSaleBillModalProps {
  open: boolean;
  currency: string;
  items: InventoryItem[];
  categories: Category[];
  onOverviewUpdate: (overview: TenantOverview) => void;
  onSuccessToast: (message: string) => void;
  onClose: () => void;
}

const CONFIDENCE_STYLES: Record<ScannedSaleBillItem["confidence"], string> = {
  high: "alert-success",
  medium: "glass-subpanel text-warning",
  low: "alert-danger",
};

export function CustomerSaleBillModal({
  open,
  currency,
  items,
  categories,
  onOverviewUpdate,
  onSuccessToast,
  onClose,
}: CustomerSaleBillModalProps) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [scannedModel, setScannedModel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Editable invoice review state
  const [hasExtracted, setHasExtracted] = useState(false);
  const [customerName, setCustomerName] = useState("Walk-in Customer");
  const [customerPhone, setCustomerPhone] = useState("");
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [billDate, setBillDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [amountPaid, setAmountPaid] = useState("");
  const [amountPaidTouched, setAmountPaidTouched] = useState(false);
  const [ocrGrandTotal, setOcrGrandTotal] = useState<number | null>(null);
  const [notes, setNotes] = useState("");
  const [rows, setRows] = useState<ScannedSaleBillItem[]>([]);

  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeItems = useMemo(
    () => items.filter((it) => !it.isDeleted),
    [items],
  );
  const itemMap = useMemo(
    () => new Map(activeItems.map((it) => [it.id, it])),
    [activeItems],
  );
  const categoryMap = useMemo(
    () => new Map(categories.map((c) => [c.id, c.name])),
    [categories],
  );

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !scanning && !committing) {
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, scanning, committing, onClose]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  function handleFilePicked(file: File | null) {
    if (!file) return;
    setError(null);
    setSelectedFile(file);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    if (file.type.startsWith("image/")) {
      setPreviewUrl(URL.createObjectURL(file));
    } else {
      setPreviewUrl(null);
    }
  }

  function resetBill() {
    setSelectedFile(null);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);
    setHasExtracted(false);
    setRows([]);
    setScannedModel(null);
    setOcrGrandTotal(null);
    setAmountPaid("");
    setAmountPaidTouched(false);
    setError(null);
  }

  async function handleScanInvoice() {
    if (!selectedFile) {
      setError("Capture or upload a customer bill image or PDF first.");
      return;
    }

    setError(null);
    setScanning(true);
    try {
      const formData = new FormData();
      formData.append("file", selectedFile);

      const res = await fetch("/api/ai/scan-sale-bill", {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (!res.ok || !data.extracted) {
        throw new Error(data.error || "Failed to extract sold items from customer bill.");
      }

      const payload = data.extracted as ScannedSaleBillPayload;
      setScannedModel(typeof data.model === "string" ? data.model : null);
      setCustomerName(payload.customerName || "Walk-in Customer");
      setCustomerPhone(payload.customerPhone || "");
      setInvoiceNumber(payload.invoiceNumber || "");
      setBillDate(payload.billDate || new Date().toISOString().slice(0, 10));
      setOcrGrandTotal(
        typeof payload.ocrGrandTotal === "number" ? payload.ocrGrandTotal : null,
      );
      setAmountPaid(String(payload.amountPaid ?? payload.grandTotal ?? 0));
      setAmountPaidTouched(false);
      setNotes(payload.notes || "");
      setRows(payload.items || []);
      setHasExtracted(true);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to scan customer invoice.",
      );
    } finally {
      setScanning(false);
    }
  }

  function updateRow(
    id: string,
    patch: Partial<Pick<ScannedSaleBillItem, "matchedItemId" | "quantity" | "saleUnitPrice" | "rawItemName">>,
  ) {
    setRows((prev) => {
      const next = prev.map((row) => {
        if (row.id !== id) return row;
        const nextQty =
          patch.quantity !== undefined
            ? Math.max(1, Math.round(Number(patch.quantity) || 1))
            : row.quantity;
        const nextPrice =
          patch.saleUnitPrice !== undefined
            ? Math.max(0, Number(patch.saleUnitPrice) || 0)
            : row.saleUnitPrice;
        const nextLineTotal = roundMoney(nextQty * nextPrice);
        const nextMatchedId =
          patch.matchedItemId !== undefined ? patch.matchedItemId : row.matchedItemId;
        return {
          ...row,
          ...patch,
          quantity: nextQty,
          saleUnitPrice: roundMoney(nextPrice),
          lineTotal: nextLineTotal,
          mathMismatch:
            nextPrice <= 0 ||
            (row.ocrLineTotal !== undefined &&
              Math.abs(nextLineTotal - row.ocrLineTotal) >= 0.01),
          confidence:
            patch.matchedItemId !== undefined && nextMatchedId
              ? "high"
              : row.confidence,
        };
      });
      if (!amountPaidTouched) {
        const nextSum = roundMoney(
          next.reduce((sum, r) => sum + roundMoney(r.quantity * r.saleUnitPrice), 0),
        );
        setAmountPaid(String(nextSum));
      }
      return next;
    });
  }

  function handleAddEmptyRow() {
    const firstAvailable = activeItems.find((i) => i.qtyOnHand > 0) ?? activeItems[0];
    setRows((prev) => [
      ...prev,
      {
        id: `manual_${Date.now()}_${prev.length}`,
        matchedItemId: firstAvailable?.id ?? null,
        rawItemName: firstAvailable ? firstAvailable.name : "Manual Line Item",
        brandOrName: firstAvailable?.brand || "",
        modelOrType: firstAvailable?.sku || "",
        quantity: 1,
        saleUnitPrice: 0,
        lineTotal: 0,
        confidence: "high",
      },
    ]);
  }

  function handleRemoveRow(id: string) {
    setRows((prev) => {
      const next = prev.filter((r) => r.id !== id);
      if (!amountPaidTouched) {
        const nextSum = roundMoney(
          next.reduce((sum, r) => sum + roundMoney(r.quantity * r.saleUnitPrice), 0),
        );
        setAmountPaid(String(nextSum));
      }
      return next;
    });
  }

  const summary = useMemo(() => {
    const requestedTotals = new Map<string, number>();
    let totalBill = 0;
    let totalCost = 0;
    let unmatchedCount = 0;
    let zeroPriceCount = 0;
    let rowMismatchCount = 0;
    const liveWarnings: string[] = [];

    rows.forEach((row, idx) => {
      const lineTotal = roundMoney(row.quantity * row.saleUnitPrice);
      totalBill = roundMoney(totalBill + lineTotal);

      if (row.saleUnitPrice <= 0) {
        zeroPriceCount += 1;
        liveWarnings.push(
          `Row ${idx + 1} (${row.rawItemName || "Item"}): Unit price is ${formatCurrency(0, currency)} — enter exact bill rate.`,
        );
      } else if (
        row.ocrLineTotal !== undefined &&
        Math.abs(lineTotal - row.ocrLineTotal) >= 0.01
      ) {
        rowMismatchCount += 1;
        liveWarnings.push(
          `Row ${idx + 1} (${row.rawItemName || "Item"}): Qty × Price = ${formatCurrency(lineTotal, currency)}, bill printed ${formatCurrency(row.ocrLineTotal, currency)}.`,
        );
      }

      if (!row.matchedItemId || row.quantity <= 0) {
        unmatchedCount += 1;
        return;
      }
      const matched = itemMap.get(row.matchedItemId);
      if (!matched) {
        unmatchedCount += 1;
        return;
      }
      totalCost = roundMoney(totalCost + roundMoney(row.quantity * matched.unitCostPrice));
      requestedTotals.set(
        matched.id,
        (requestedTotals.get(matched.id) ?? 0) + row.quantity,
      );
    });

    const overStockIds = new Set<string>();
    const overStockNames: string[] = [];
    for (const [itemId, totalQty] of requestedTotals.entries()) {
      const item = itemMap.get(itemId);
      if (!item || totalQty > item.qtyOnHand) {
        overStockIds.add(itemId);
        if (item) {
          overStockNames.push(`${item.sku} (need ${totalQty}, have ${item.qtyOnHand})`);
        }
      }
    }

    const grandMismatch =
      ocrGrandTotal !== null &&
      ocrGrandTotal > 0 &&
      Math.abs(totalBill - ocrGrandTotal) >= 0.01;
    if (grandMismatch && ocrGrandTotal !== null) {
      liveWarnings.push(
        `Printed bill total (${formatCurrency(ocrGrandTotal, currency)}) differs from itemized sum (${formatCurrency(totalBill, currency)}).`,
      );
    }

    const hasValidationIssue =
      rows.length === 0 || unmatchedCount > 0 || overStockIds.size > 0;

    return {
      totalBill,
      totalEstimatedProfit: roundMoney(totalBill - totalCost),
      overStockIds,
      overStockNames,
      unmatchedCount,
      zeroPriceCount,
      rowMismatchCount,
      grandMismatch,
      liveWarnings,
      hasValidationIssue,
    };
  }, [rows, itemMap, ocrGrandTotal, currency]);

  async function handleCommitAllSales(e: React.FormEvent) {
    e.preventDefault();
    if (committing) return;
    if (rows.length === 0) {
      setError("Add at least one sold item row before confirming the bill.");
      return;
    }
    if (summary.unmatchedCount > 0) {
      setError(
        `${summary.unmatchedCount} row(s) are not matched to an active inventory SKU. Select the matching SKU in each row before confirming.`,
      );
      return;
    }
    if (summary.overStockNames.length > 0) {
      setError(
        `Insufficient stock for: ${summary.overStockNames.join(", ")}. Adjust quantity before confirming.`,
      );
      return;
    }

    setError(null);
    setCommitting(true);
    try {
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `sbill_${Date.now()}`;

      const res = await fetch("/api/sales/commit-bill", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          customerName: customerName.trim() || "Walk-in Customer",
          customerPhone: customerPhone.trim() || undefined,
          invoiceNumber: invoiceNumber.trim() || undefined,
          billDate: billDate.trim() || undefined,
          amountPaid: amountPaid.trim() ? Number(amountPaid) : undefined,
          notes: notes.trim() || undefined,
          items: rows.map((row) => ({
            matchedItemId: row.matchedItemId!,
            quantity: row.quantity,
            saleUnitPrice: row.saleUnitPrice,
            notes: row.rawItemName || undefined,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.overview) {
        throw new Error(data.error || "Failed to record customer bill sales.");
      }

      onOverviewUpdate(data.overview as TenantOverview);
      const count = Number(data.committedCount || rows.length);
      const total = Number(data.totalSaleAmount ?? summary.totalBill);
      const profit = Number(data.totalEstimatedProfit ?? summary.totalEstimatedProfit);
      onSuccessToast(
        `Recorded ${count} sold item(s) from customer bill${invoiceNumber.trim() ? ` #${invoiceNumber.trim()}` : ""} (${customerName.trim() || "Walk-in Customer"}): Revenue ${formatCurrency(total, currency)}, Est. Profit ${formatSignedCurrency(profit, currency)}.`,
      );
      resetBill();
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to record customer bill sales.",
      );
    } finally {
      setCommitting(false);
    }
  }

  if (!open) return null;

  return (
    <div
      className="liquid-glass-backdrop fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="customer-sale-bill-modal-title"
      onClick={() => {
        if (!scanning && !committing) onClose();
      }}
    >
      <div
        className="liquid-glass-modal max-h-[90vh] w-full max-w-[95vw] overflow-y-auto overscroll-contain p-4 sm:max-w-4xl sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="relative z-10 space-y-5">
          {/* Modal Header */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="neu-btn-primary flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                <ReceiptText className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <h3
                  id="customer-sale-bill-modal-title"
                  className="text-base font-semibold text-ink sm:text-lg"
                >
                  AI Customer Sale Bill Scanner
                </h3>
                <p className="text-xs text-ink-muted">
                  Snap or upload your handwritten/printed bill book invoice to deduct stock &amp; record customer revenue
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={scanning || committing}
              onClick={onClose}
              aria-label="Close customer bill scanner"
              className="neu-btn flex h-11 w-11 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-ink-secondary sm:h-9 sm:w-9 sm:min-h-[36px] sm:min-w-[36px] sm:rounded-lg"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {error ? (
            <div
              role="alert"
              className="alert-danger flex items-start justify-between gap-2 rounded-xl px-4 py-3 text-xs font-medium"
            >
              <span className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{error}</span>
              </span>
              <button
                type="button"
                onClick={() => setError(null)}
                aria-label="Dismiss alert"
                className="shrink-0 opacity-75 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : null}

          {/* Camera & Upload Zone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragActive(false);
              handleFilePicked(e.dataTransfer.files?.[0] ?? null);
            }}
            className={`glass-subpanel flex flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed p-4 text-center transition-colors sm:p-5 ${
              dragActive ? "neu-dropzone-active" : ""
            }`}
          >
            {/* Direct back-camera capture for phones */}
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => handleFilePicked(e.target.files?.[0] ?? null)}
            />
            {/* Gallery / PDF file picker */}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*,application/pdf"
              className="hidden"
              onChange={(e) => handleFilePicked(e.target.files?.[0] ?? null)}
            />

            {selectedFile ? (
              <div className="flex w-full flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 items-center gap-3">
                  {previewUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img
                      src={previewUrl}
                      alt="Customer sale bill preview"
                      className="h-16 w-16 shrink-0 rounded-xl object-cover"
                    />
                  ) : (
                    <div className="glass-chip flex h-16 w-16 shrink-0 items-center justify-center rounded-xl">
                      <FileText className="h-7 w-7 text-accent" />
                    </div>
                  )}
                  <div className="min-w-0 text-left">
                    <div className="truncate text-xs font-semibold text-ink">
                      {selectedFile.name}
                    </div>
                    <div className="tabular-nums text-[11px] text-ink-muted">
                      {(selectedFile.size / 1024).toFixed(1)} KB
                      {selectedFile.type ? ` · ${selectedFile.type}` : ""}
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                  <button
                    type="button"
                    disabled={scanning || committing}
                    onClick={() => cameraInputRef.current?.click()}
                    className="neu-btn inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3.5 text-xs font-medium text-ink sm:h-10 sm:min-h-[40px]"
                  >
                    <Camera className="h-3.5 w-3.5 text-accent" />
                    <span>Retake Photo</span>
                  </button>
                  <button
                    type="button"
                    disabled={scanning || committing}
                    onClick={() => fileInputRef.current?.click()}
                    className="neu-btn inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3.5 text-xs font-medium text-ink sm:h-10 sm:min-h-[40px]"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    <span>Choose File</span>
                  </button>
                  <button
                    type="button"
                    disabled={scanning || committing}
                    onClick={handleScanInvoice}
                    className="neu-btn-primary inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl px-4 text-xs font-semibold sm:h-10 sm:min-h-[40px]"
                  >
                    {scanning ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>Reading Bill Book...</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>{hasExtracted ? "Re-scan Bill" : "Extract Sold Items"}</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-col items-center gap-1">
                  <p className="text-xs font-semibold text-ink">
                    Capture a Customer Bill Book Photo or Upload Invoice
                  </p>
                  <p className="text-[11px] text-ink-muted">
                    Reads English, Urdu &amp; Roman Urdu handwritten or printed bills (JPG, PNG, WebP, PDF)
                  </p>
                </div>
                <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
                  <button
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                    className="neu-btn-primary inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl px-4 text-xs font-semibold"
                  >
                    <Camera className="h-4 w-4" />
                    <span>Take Photo (Camera)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="neu-btn inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl px-4 text-xs font-medium text-ink"
                  >
                    <Upload className="h-4 w-4 text-accent" />
                    <span>Upload Image / PDF</span>
                  </button>
                </div>
              </>
            )}
          </div>

          {/* Step 2: Editable Sale Review Table */}
          {hasExtracted ? (
            <form onSubmit={handleCommitAllSales} className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="neu-pill-active inline-flex items-center gap-1.5 rounded-md px-2.5 py-0.5 text-[11px] font-semibold">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Review Extracted Sales ({rows.length} row{rows.length === 1 ? "" : "s"})
                  </span>
                  {scannedModel ? (
                    <span className="text-[11px] text-ink-muted">
                      Parsed via {scannedModel}
                    </span>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={handleAddEmptyRow}
                  className="neu-btn inline-flex min-h-[36px] items-center gap-1 rounded-lg px-3 text-xs font-medium text-accent"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Row
                </button>
              </div>

              {/* Customer & Receipt Metadata */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Customer Name
                  </label>
                  <input
                    type="text"
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="Walk-in Customer"
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Customer Phone
                  </label>
                  <input
                    type="text"
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(e.target.value)}
                    placeholder="Optional"
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Invoice / Receipt #
                  </label>
                  <input
                    type="text"
                    value={invoiceNumber}
                    onChange={(e) => setInvoiceNumber(e.target.value)}
                    placeholder="Optional serial #"
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Bill Date
                  </label>
                  <input
                    type="date"
                    value={billDate}
                    onChange={(e) => setBillDate(e.target.value)}
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  />
                </div>
              </div>

              {/* Editable Extracted Items Table (Desktop) & Mobile Item Cards */}
              <div className="glass-card overflow-hidden rounded-xl">
                <div className="hidden md:block">
                  <div className="table-scroll-container">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="glass-thead text-[11px] font-medium text-ink-secondary">
                          <th className="min-w-[160px] px-3 py-2.5">Bill Line / Confidence</th>
                          <th className="min-w-[230px] px-3 py-2.5">Matched Inventory SKU</th>
                          <th className="w-24 px-3 py-2.5">Sold Qty</th>
                          <th className="w-32 px-3 py-2.5">Unit Price ({currency})</th>
                          <th className="whitespace-nowrap px-3 py-2.5 text-right">Stock</th>
                          <th className="whitespace-nowrap px-3 py-2.5 text-right">Qty × Price &amp; Profit</th>
                          <th className="w-12 px-2 py-2.5 text-center">Del</th>
                        </tr>
                      </thead>
                      <tbody className="glass-tbody">
                        {rows.length === 0 ? (
                          <tr>
                            <td
                              colSpan={7}
                              className="px-4 py-6 text-center text-xs text-ink-muted"
                            >
                              No items in bill review. Click &ldquo;Add Row&rdquo; to add a SKU manually.
                            </td>
                          </tr>
                        ) : (
                          rows.map((row) => {
                            const matched = row.matchedItemId
                              ? itemMap.get(row.matchedItemId) ?? null
                              : null;
                            const availQty = matched?.qtyOnHand ?? 0;
                            const overStock =
                              !matched ||
                              availQty < row.quantity ||
                              (matched && summary.overStockIds.has(matched.id));
                            const lineTotal = roundMoney(row.quantity * row.saleUnitPrice);
                            const lineProfit = matched
                              ? roundMoney(lineTotal - row.quantity * matched.unitCostPrice)
                              : 0;
                            const rowHasDiscrepancy =
                              row.saleUnitPrice <= 0 ||
                              (row.ocrLineTotal !== undefined &&
                                Math.abs(lineTotal - row.ocrLineTotal) >= 0.01);

                            return (
                              <tr key={row.id} className="align-top">
                                <td className="px-3 py-2.5">
                                  <input
                                    type="text"
                                    value={row.rawItemName}
                                    onChange={(e) =>
                                      updateRow(row.id, { rawItemName: e.target.value })
                                    }
                                    className="neu-input min-h-[36px] w-full rounded-lg px-2.5 text-xs"
                                  />
                                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                    <span
                                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${CONFIDENCE_STYLES[row.confidence]}`}
                                    >
                                      {row.confidence}
                                    </span>
                                    {row.modelOrType ? (
                                      <span className="text-[10px] text-ink-muted">
                                        {row.modelOrType}
                                      </span>
                                    ) : null}
                                  </div>
                                </td>

                                <td className="px-3 py-2.5">
                                  <select
                                    value={row.matchedItemId || ""}
                                    onChange={(e) =>
                                      updateRow(row.id, {
                                        matchedItemId: e.target.value || null,
                                      })
                                    }
                                    className="neu-input min-h-[36px] w-full rounded-lg px-2 text-xs"
                                  >
                                    <option value="">-- Select matching SKU --</option>
                                    {activeItems.map((it) => {
                                      const catName =
                                        categoryMap.get(it.categoryId) || "Stock";
                                      return (
                                        <option key={it.id} value={it.id}>
                                          [{it.sku}] {it.brand ? `${it.brand} ` : ""}
                                          {it.name} · {catName} ({it.qtyOnHand} left)
                                        </option>
                                      );
                                    })}
                                  </select>
                                  {!matched ? (
                                    <div className="mt-1 inline-flex items-center gap-1 text-[10px] font-medium text-danger">
                                      <AlertTriangle className="h-3 w-3 shrink-0" />
                                      Unmatched SKU — select item
                                    </div>
                                  ) : null}
                                </td>

                                <td className="px-3 py-2.5">
                                  <input
                                    type="number"
                                    min={1}
                                    step={1}
                                    value={row.quantity}
                                    onChange={(e) =>
                                      updateRow(row.id, {
                                        quantity: Number(e.target.value),
                                      })
                                    }
                                    className="neu-input tabular-nums min-h-[36px] w-20 rounded-lg px-2 text-xs"
                                  />
                                </td>

                                <td className="px-3 py-2.5">
                                  <input
                                    type="number"
                                    min={0}
                                    step="any"
                                    value={row.saleUnitPrice}
                                    onChange={(e) =>
                                      updateRow(row.id, {
                                        saleUnitPrice: Number(e.target.value),
                                      })
                                    }
                                    className={`neu-input tabular-nums min-h-[36px] w-28 rounded-lg px-2 text-xs ${
                                      row.saleUnitPrice <= 0 ? "ring-1 ring-amber-400" : ""
                                    }`}
                                  />
                                  {row.ocrLineTotal !== undefined &&
                                  Math.abs(lineTotal - row.ocrLineTotal) >= 0.01 ? (
                                    <div className="mt-1 text-[10px] font-medium text-warning">
                                      Bill printed: {formatCurrency(row.ocrLineTotal, currency)}
                                    </div>
                                  ) : null}
                                </td>

                                <td className="tabular-nums whitespace-nowrap px-3 py-2.5 text-right">
                                  {matched ? (
                                    <span
                                      className={`inline-flex items-center gap-1 font-semibold ${
                                        overStock ? "text-danger" : "text-ink"
                                      }`}
                                    >
                                      {overStock ? (
                                        <AlertTriangle className="h-3 w-3 shrink-0" />
                                      ) : null}
                                      {availQty} pcs
                                    </span>
                                  ) : (
                                    <span className="text-ink-muted">—</span>
                                  )}
                                </td>

                                <td className="tabular-nums whitespace-nowrap px-3 py-2.5 text-right">
                                  <div
                                    className={`font-semibold ${
                                      rowHasDiscrepancy ? "text-warning" : "text-ink"
                                    }`}
                                  >
                                    {formatCurrency(lineTotal, currency)}
                                  </div>
                                  <div
                                    className={`text-[11px] font-medium ${
                                      lineProfit >= 0 ? "text-success" : "text-danger"
                                    }`}
                                  >
                                    {matched
                                      ? formatSignedCurrency(lineProfit, currency)
                                      : "—"}
                                  </div>
                                </td>

                                <td className="px-2 py-2.5 text-center">
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveRow(row.id)}
                                    aria-label="Remove row"
                                    className="neu-btn-danger inline-flex h-9 w-9 items-center justify-center rounded-lg"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Mobile Editable Itemized Review Cards (< md) */}
                <div className="space-y-3 p-3 md:hidden">
                  {rows.length === 0 ? (
                    <div className="py-5 text-center text-xs text-ink-muted">
                      No items in bill review. Tap &ldquo;Add Row&rdquo; to add a SKU manually.
                    </div>
                  ) : (
                    rows.map((row, idx) => {
                      const matched = row.matchedItemId
                        ? itemMap.get(row.matchedItemId) ?? null
                        : null;
                      const availQty = matched?.qtyOnHand ?? 0;
                      const overStock =
                        !matched ||
                        availQty < row.quantity ||
                        (matched && summary.overStockIds.has(matched.id));
                      const lineTotal = roundMoney(row.quantity * row.saleUnitPrice);
                      const lineProfit = matched
                        ? roundMoney(lineTotal - row.quantity * matched.unitCostPrice)
                        : 0;

                      return (
                        <div
                          key={row.id}
                          className="glass-subpanel space-y-2.5 rounded-xl p-3 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[11px] font-semibold text-ink-muted">
                                #{idx + 1}
                              </span>
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${CONFIDENCE_STYLES[row.confidence]}`}
                              >
                                {row.confidence}
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleRemoveRow(row.id)}
                              aria-label="Remove item row"
                              className="neu-btn-danger inline-flex h-8 w-8 items-center justify-center rounded-lg"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>

                          <div>
                            <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                              Printed Item Name
                            </label>
                            <input
                              type="text"
                              value={row.rawItemName}
                              onChange={(e) =>
                                updateRow(row.id, { rawItemName: e.target.value })
                              }
                              className="neu-input min-h-[38px] w-full rounded-lg px-2.5 text-xs"
                            />
                          </div>

                          <div>
                            <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                              Matched Inventory SKU
                            </label>
                            <select
                              value={row.matchedItemId || ""}
                              onChange={(e) =>
                                updateRow(row.id, {
                                  matchedItemId: e.target.value || null,
                                })
                              }
                              className="neu-input min-h-[38px] w-full rounded-lg px-2 text-xs"
                            >
                              <option value="">-- Select matching SKU --</option>
                              {activeItems.map((it) => {
                                const catName =
                                  categoryMap.get(it.categoryId) || "Stock";
                                return (
                                  <option key={it.id} value={it.id}>
                                    [{it.sku}] {it.brand ? `${it.brand} ` : ""}
                                    {it.name} · {catName} ({it.qtyOnHand} left)
                                  </option>
                                );
                              })}
                            </select>
                            {!matched ? (
                              <div className="mt-1 inline-flex items-center gap-1 text-[10px] font-medium text-danger">
                                <AlertTriangle className="h-3 w-3 shrink-0" />
                                Select matching SKU
                              </div>
                            ) : null}
                          </div>

                          <div className="grid grid-cols-2 gap-2.5">
                            <div>
                              <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                                Sold Qty
                              </label>
                              <input
                                type="number"
                                min={1}
                                step={1}
                                value={row.quantity}
                                onChange={(e) =>
                                  updateRow(row.id, {
                                    quantity: Number(e.target.value),
                                  })
                                }
                                className="neu-input tabular-nums min-h-[38px] w-full rounded-lg px-2.5 text-xs"
                              />
                            </div>
                            <div>
                              <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                                Unit Price ({currency})
                              </label>
                              <input
                                type="number"
                                min={0}
                                step="any"
                                value={row.saleUnitPrice}
                                onChange={(e) =>
                                  updateRow(row.id, {
                                    saleUnitPrice: Number(e.target.value),
                                  })
                                }
                                className="neu-input tabular-nums min-h-[38px] w-full rounded-lg px-2.5 text-xs"
                              />
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-2">
                            <div className="text-[11px]">
                              Stock:{" "}
                              <span
                                className={`font-semibold ${
                                  overStock ? "text-danger" : "text-ink"
                                }`}
                              >
                                {matched ? `${availQty} pcs` : "Unmatched"}
                              </span>
                            </div>
                            <div className="tabular-nums text-right">
                              <span className="font-semibold text-ink">
                                {formatCurrency(lineTotal, currency)}
                              </span>
                              {matched ? (
                                <span
                                  className={`ml-2 text-[11px] font-medium ${
                                    lineProfit >= 0 ? "text-success" : "text-danger"
                                  }`}
                                >
                                  ({formatSignedCurrency(lineProfit, currency)})
                                </span>
                              ) : null}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Mandatory Mathematical Verification Readout */}
              {rows.length > 0 && (
                summary.liveWarnings.length > 0 ? (
                  <div className="glass-subpanel space-y-1.5 rounded-xl border border-amber-400/40 bg-amber-500/10 px-4 py-3 text-xs">
                    <div className="flex items-center gap-2 font-semibold text-warning">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      <span>Mathematical Verification Check</span>
                    </div>
                    <ul className="list-disc space-y-0.5 pl-5 text-[11px] text-ink-secondary">
                      {summary.liveWarnings.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <div className="alert-success flex flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-2.5 text-xs font-medium">
                    <span className="flex items-center gap-2">
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                      <span>
                        Math Verified: {rows.length} itemized row(s) recalculated (Qty × Unit Price)
                        {ocrGrandTotal !== null && ocrGrandTotal > 0
                          ? ` — matches printed total ${formatCurrency(ocrGrandTotal, currency)}`
                          : ""}
                      </span>
                    </span>
                  </div>
                )
              )}

              {/* Totals Summary Strip */}
              <div className="glass-subpanel grid grid-cols-1 gap-3 rounded-xl p-4 text-xs sm:grid-cols-3">
                <div>
                  <div className="text-[11px] text-ink-muted">
                    Calculated Bill Total (Sum of Rows)
                  </div>
                  <div className="tabular-nums mt-0.5 text-base font-semibold text-ink">
                    {formatCurrency(summary.totalBill, currency)}
                  </div>
                  {ocrGrandTotal !== null && ocrGrandTotal > 0 && summary.grandMismatch ? (
                    <div className="mt-0.5 text-[11px] text-warning">
                      Printed on bill: {formatCurrency(ocrGrandTotal, currency)}
                    </div>
                  ) : null}
                </div>
                <div>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                    <span>Amount Paid (on Receipt)</span>
                    <button
                      type="button"
                      onClick={() => {
                        setAmountPaid(String(summary.totalBill));
                        setAmountPaidTouched(false);
                      }}
                      className="text-[11px] font-medium text-accent hover:underline"
                    >
                      Match Total
                    </button>
                  </div>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={amountPaid}
                    onChange={(e) => {
                      setAmountPaid(e.target.value);
                      setAmountPaidTouched(true);
                    }}
                    className="neu-input tabular-nums mt-1 min-h-[36px] w-full rounded-lg px-2.5 text-xs sm:max-w-[160px]"
                  />
                </div>
                <div className="sm:text-right">
                  <div className="text-[11px] text-ink-muted">
                    Total Estimated Profit
                  </div>
                  <div
                    className={`tabular-nums mt-0.5 text-base font-semibold ${
                      summary.totalEstimatedProfit >= 0
                        ? "text-success"
                        : "text-danger"
                    }`}
                  >
                    {formatSignedCurrency(summary.totalEstimatedProfit, currency)}
                  </div>
                </div>
              </div>

              <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-end sm:gap-2.5">
                <button
                  type="button"
                  disabled={committing}
                  onClick={onClose}
                  className="neu-btn min-h-[44px] w-full rounded-xl px-4 text-sm font-medium text-ink sm:h-10 sm:min-h-[40px] sm:w-auto sm:text-xs"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={committing || rows.length === 0}
                  className="neu-btn-primary inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl px-5 text-sm font-semibold disabled:opacity-50 sm:h-10 sm:min-h-[40px] sm:w-auto sm:text-xs"
                >
                  {committing ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Recording Sales &amp; Deducting Stock...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="h-4 w-4" />
                      <span>Confirm &amp; Record All Sales</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          ) : null}
        </div>
      </div>
    </div>
  );
}

