"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  FileText,
  Loader2,
  ReceiptText,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { EXPENSE_CATEGORIES } from "@/lib/expense-helpers";
import { formatCurrency } from "@/lib/format";
import type {
  ExpenseCategory,
  ExpensePaymentMode,
  ScannedExpenseSlipPayload,
  TenantOverview,
} from "@/types/domain";

interface ExpenseSlipScannerModalProps {
  open: boolean;
  currency: string;
  onOverviewUpdate: (overview: TenantOverview) => void;
  onSuccessToast: (message: string) => void;
  onClose: () => void;
}

export function ExpenseSlipScannerModal({
  open,
  currency,
  onOverviewUpdate,
  onSuccessToast,
  onClose,
}: ExpenseSlipScannerModalProps) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scannedModel, setScannedModel] = useState<string | null>(null);
  const [hasExtracted, setHasExtracted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Editable extracted expense state
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState<ExpenseCategory>("Other");
  const [amount, setAmount] = useState("");
  const [expenseDate, setExpenseDate] = useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [paymentMode, setPaymentMode] = useState<ExpensePaymentMode>("Cash");
  const [notes, setNotes] = useState("");
  const [slipItems, setSlipItems] = useState<ScannedExpenseSlipPayload["items"]>(
    [],
  );

  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !scanning && !saving) {
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, scanning, saving, onClose]);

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

  function resetScanner() {
    setSelectedFile(null);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);
    setHasExtracted(false);
    setSlipItems([]);
    setScannedModel(null);
    setError(null);
  }

  async function handleExtractSlip() {
    if (!selectedFile || scanning) return;
    setError(null);
    setScanning(true);
    try {
      const formData = new FormData();
      formData.append("file", selectedFile);

      const res = await fetch("/api/ai/scan-expense", {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (!res.ok || !data.extracted) {
        throw new Error(data.error || "Failed to extract expense slip.");
      }

      const extracted = data.extracted as ScannedExpenseSlipPayload;
      setScannedModel(typeof data.model === "string" ? data.model : null);
      setTitle(extracted.vendorOrTitle || "Shop Expense");
      setCategory(extracted.category || "Other");
      setAmount(extracted.totalAmount > 0 ? String(extracted.totalAmount) : "");
      setExpenseDate(
        extracted.expenseDate || new Date().toISOString().slice(0, 10),
      );
      setPaymentMode(extracted.paymentMode || "Cash");
      setNotes(extracted.notes || "");
      setSlipItems(extracted.items || []);
      setHasExtracted(true);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to extract expense slip.",
      );
    } finally {
      setScanning(false);
    }
  }

  async function handleSaveExpense(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;

    const parsedAmt = Number(amount);
    if (!title.trim()) {
      setError("Enter an expense title before saving.");
      return;
    }
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      setError("Expense amount must be greater than zero.");
      return;
    }

    setError(null);
    setSaving(true);
    try {
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `expslip_${Date.now()}`;

      const res = await fetch("/api/expenses", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          title: title.trim(),
          category,
          amount: parsedAmt,
          expenseDate,
          paymentMode,
          source: "AI Slip Scanner",
          notes: notes.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.overview) {
        throw new Error(data.error || "Failed to save scanned expense.");
      }

      onOverviewUpdate(data.overview as TenantOverview);
      onSuccessToast(
        `Saved scanned expense "${title.trim()}" (${formatCurrency(parsedAmt, currency)}) under ${category}.`,
      );
      resetScanner();
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save scanned expense.",
      );
    } finally {
      setSaving(false);
    }
  }

  if (!open) return null;

  return (
    <div
      className="liquid-glass-backdrop fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="expense-slip-modal-title"
      onClick={() => {
        if (!scanning && !saving) onClose();
      }}
    >
      <div
        className="liquid-glass-modal max-h-[90vh] w-full max-w-[95vw] overflow-y-auto overscroll-contain p-4 sm:max-w-2xl sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="relative z-10 space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="neu-btn-primary flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                <ReceiptText className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <h3
                  id="expense-slip-modal-title"
                  className="text-base font-semibold text-ink sm:text-lg"
                >
                  AI Expense Slip &amp; Receipt Scanner
                </h3>
                <p className="text-xs text-ink-muted">
                  Capture utility bills, transport receipts, or handwritten kharcha parchis
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={scanning || saving}
              onClick={onClose}
              aria-label="Close expense slip scanner"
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
                aria-label="Dismiss error"
                className="shrink-0 opacity-75 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : null}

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
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => handleFilePicked(e.target.files?.[0] ?? null)}
            />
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
                      alt="Expense slip preview"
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
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                  <button
                    type="button"
                    disabled={scanning || saving}
                    onClick={() => cameraInputRef.current?.click()}
                    className="neu-btn inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3.5 text-xs font-medium text-ink sm:h-10 sm:min-h-[40px]"
                  >
                    <Camera className="h-3.5 w-3.5 text-accent" />
                    <span>Retake Photo</span>
                  </button>
                  <button
                    type="button"
                    disabled={scanning || saving}
                    onClick={() => fileInputRef.current?.click()}
                    className="neu-btn inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3.5 text-xs font-medium text-ink sm:h-10 sm:min-h-[40px]"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    <span>Choose File</span>
                  </button>
                  <button
                    type="button"
                    disabled={scanning || saving}
                    onClick={handleExtractSlip}
                    className="neu-btn-primary inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl px-4 text-xs font-semibold sm:h-10 sm:min-h-[40px]"
                  >
                    {scanning ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>Scanning Slip...</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>Extract Kharcha</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="space-y-1">
                  <p className="text-xs font-semibold text-ink">
                    Snap an Expense Slip, Utility Bill, or Parchis
                  </p>
                  <p className="text-[11px] text-ink-muted">
                    Supports JPG, PNG, WebP, and PDF up to 8 MB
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

          {hasExtracted ? (
            <form onSubmit={handleSaveExpense} className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="neu-pill-active inline-flex items-center gap-1.5 rounded-md px-2.5 py-0.5 text-[11px] font-semibold">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Verify Extracted Expense
                </span>
                {scannedModel ? (
                  <span className="text-[11px] text-ink-muted">
                    Parsed via {scannedModel}
                  </span>
                ) : null}
              </div>

              {slipItems.length > 0 ? (
                <div className="glass-card rounded-xl p-3 text-xs">
                  <div className="mb-1.5 text-[11px] font-medium text-ink-muted">
                    Detected Line Breakdown ({slipItems.length})
                  </div>
                  <ul className="space-y-1">
                    {slipItems.map((it) => (
                      <li
                        key={it.id}
                        className="flex items-center justify-between gap-2 text-ink-secondary"
                      >
                        <span className="truncate">{it.description}</span>
                        <span className="tabular-nums font-medium text-ink">
                          {formatCurrency(it.amount, currency)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Expense Title / Vendor
                  </label>
                  <input
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Category
                  </label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as ExpenseCategory)}
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  >
                    {EXPENSE_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Total Amount ({currency})
                  </label>
                  <input
                    type="number"
                    required
                    min={1}
                    step="any"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    className="neu-input tabular-nums min-h-[42px] w-full rounded-lg px-3 text-sm sm:h-10"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Expense Date
                  </label>
                  <input
                    type="date"
                    required
                    value={expenseDate}
                    onChange={(e) => setExpenseDate(e.target.value)}
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Payment Mode
                  </label>
                  <select
                    value={paymentMode}
                    onChange={(e) =>
                      setPaymentMode(e.target.value as ExpensePaymentMode)
                    }
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  >
                    <option value="Cash">Cash</option>
                    <option value="Online">Online</option>
                  </select>
                </div>

                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Notes (Optional)
                  </label>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  />
                </div>
              </div>

              <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-end sm:gap-2.5">
                <button
                  type="button"
                  disabled={saving}
                  onClick={onClose}
                  className="neu-btn min-h-[44px] w-full rounded-xl px-4 text-sm font-medium text-ink sm:h-10 sm:min-h-[40px] sm:w-auto sm:text-xs"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="neu-btn-primary inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl px-5 text-sm font-semibold disabled:opacity-50 sm:h-10 sm:min-h-[40px] sm:w-auto sm:text-xs"
                >
                  {saving ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Saving Expense...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="h-4 w-4" />
                      <span>Confirm &amp; Save Expense</span>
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

