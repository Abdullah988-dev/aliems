"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Loader2,
  Mic,
  MicOff,
  Sparkles,
  X,
} from "lucide-react";
import {
  EXPENSE_CATEGORIES,
  normalizeExpenseCategory,
} from "@/lib/expense-helpers";
import { formatCurrency, formatSignedCurrency } from "@/lib/format";
import { computeQuickSalePreview } from "@/lib/quick-command-helpers";
import type {
  Category,
  ExpenseCategory,
  ExpensePaymentMode,
  InventoryItem,
  QuickCommandResult,
  SupplierAccount,
  SupplierPaymentEntry,
  SupplierPaymentMode,
  TenantOverview,
} from "@/types/domain";

interface QuickCommandBarProps {
  currency: string;
  items: InventoryItem[];
  categories: Category[];
  suppliers: SupplierAccount[];
  onOverviewUpdate: (overview: TenantOverview) => void;
  onSuccessToast?: (message: string) => void;
  onOpenCustomerBillScanner?: () => void;
  onOpenExpenseSlipScanner?: () => void;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionInstanceLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((e: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionInstanceLike;

const EXAMPLE_PLACEHOLDERS = [
  'e.g., "mene royal fan ac/dc ceiling 10000 ka sell kia ha"',
  'e.g., "1500 bijli bill aur 500 chai khana ka kharcha"',
  'e.g., "2 SuperAsia 770 washing machine 14500 ki bechi hain"',
  'e.g., "2000 mazdoori aur riksha kiraya diya"',
];

export function QuickCommandBar({
  currency,
  items,
  categories,
  suppliers,
  onOverviewUpdate,
  onSuccessToast,
  onOpenCustomerBillScanner,
  onOpenExpenseSlipScanner,
}: QuickCommandBarProps) {
  const [command, setCommand] = useState("");
  const [placeholderIdx, setPlaceholderIdx] = useState(0);
  const [speechLang, setSpeechLang] = useState<"en-PK" | "ur-PK">("en-PK");
  const [listening, setListening] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localSuccess, setLocalSuccess] = useState<string | null>(null);
  const [parsedModel, setParsedModel] = useState<string | null>(null);
  const [preview, setPreview] = useState<QuickCommandResult | null>(null);

  // Editable Preview Card state
  const [selectedItemId, setSelectedItemId] = useState("");
  const [qtyInput, setQtyInput] = useState("1");
  const [unitPriceInput, setUnitPriceInput] = useState("");
  const [partyNameInput, setPartyNameInput] = useState("");
  const [selectedSupplierId, setSelectedSupplierId] = useState("");
  const [notesInput, setNotesInput] = useState("");
  const [supplierPayMode, setSupplierPayMode] =
    useState<SupplierPaymentMode>("Cash");
  const [expenseTitleInput, setExpenseTitleInput] = useState("");
  const [expenseCategoryInput, setExpenseCategoryInput] =
    useState<ExpenseCategory>("Other");
  const [expenseDateInput, setExpenseDateInput] = useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [expensePaymentMode, setExpensePaymentMode] =
    useState<ExpensePaymentMode>("Cash");

  const recognitionRef = useRef<SpeechRecognitionInstanceLike | null>(null);

  const activeItems = useMemo(
    () => items.filter((i) => !i.isDeleted),
    [items],
  );
  const categoryMap = useMemo(
    () => new Map(categories.map((c) => [c.id, c.name])),
    [categories],
  );

  useEffect(() => {
    const id = window.setInterval(() => {
      setPlaceholderIdx((prev) => (prev + 1) % EXAMPLE_PLACEHOLDERS.length);
    }, 5500);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {
          // Ignore cleanup stop errors
        }
      }
    };
  }, []);

  function applyPreviewData(next: QuickCommandResult) {
    setPreview(next);
    setSelectedItemId(next.matchedItemId || "");
    setQtyInput(String(Math.max(1, next.quantity || 1)));
    setUnitPriceInput(next.unitPrice > 0 ? String(next.unitPrice) : "");
    setPartyNameInput(next.partyName || "");
    const matchedSup = suppliers.find(
      (s) =>
        s.supplierName.trim().toLowerCase() ===
        (next.partyName || "").trim().toLowerCase(),
    );
    setSelectedSupplierId(matchedSup?.id || "");
    setNotesInput(next.notes || "");
    setSupplierPayMode(next.paymentMode === "Online" ? "Bank / Online" : "Cash");
    setExpenseTitleInput(next.brandOrName || "Daily Shop Expense");
    setExpenseCategoryInput(normalizeExpenseCategory(next.category));
    setExpenseDateInput(
      next.expenseDate || new Date().toISOString().slice(0, 10),
    );
    setExpensePaymentMode(next.paymentMode || "Cash");
  }

  function handleToggleVoice() {
    setError(null);
    setLocalSuccess(null);

    if (listening && recognitionRef.current) {
      recognitionRef.current.stop();
      return;
    }

    const win = window as unknown as {
      SpeechRecognition?: SpeechRecognitionConstructor;
      webkitSpeechRecognition?: SpeechRecognitionConstructor;
    };
    const SpeechRec = win.SpeechRecognition || win.webkitSpeechRecognition;

    if (!SpeechRec) {
      setError(
        "Voice recognition is not supported in this browser. Try Chrome or Edge, or type your command above.",
      );
      return;
    }

    try {
      const rec = new SpeechRec();
      rec.lang = speechLang;
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;

      rec.onstart = () => setListening(true);
      rec.onend = () => {
        setListening(false);
        recognitionRef.current = null;
      };
      rec.onerror = (ev) => {
        setListening(false);
        recognitionRef.current = null;
        if (ev?.error === "not-allowed" || ev?.error === "service-not-allowed") {
          setError("Microphone access denied. Enable microphone permission in your browser settings.");
        } else if (ev?.error && ev.error !== "aborted" && ev.error !== "no-speech") {
          setError(`Microphone error: ${ev.error}. Ensure mic permission is allowed.`);
        }
      };
      rec.onresult = (ev) => {
        let transcript = "";
        for (let i = 0; i < ev.results.length; i += 1) {
          transcript += ev.results[i][0]?.transcript || "";
        }
        if (transcript.trim()) {
          setCommand(transcript.trim());
        }
      };

      recognitionRef.current = rec;
      rec.start();
    } catch {
      setListening(false);
      setError("Could not start voice input. Check microphone permissions.");
    }
  }

  async function handleProcessCommand(e?: React.FormEvent) {
    if (e) e.preventDefault();
    const trimmed = command.trim();
    if (!trimmed) {
      setError("Type or speak a sale/payment command first.");
      return;
    }

    if (listening && recognitionRef.current) {
      recognitionRef.current.stop();
    }

    setError(null);
    setLocalSuccess(null);
    setParsing(true);
    try {
      const res = await fetch("/api/ai/quick-command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: trimmed }),
      });
      const data = await res.json();
      if (!res.ok || !data.parsed) {
        throw new Error(data.error || "Unable to parse command with AI.");
      }
      setParsedModel(typeof data.model === "string" ? data.model : "gemini-3.8-flash");
      applyPreviewData(data.parsed as QuickCommandResult);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to parse command.");
    } finally {
      setParsing(false);
    }
  }

  const matchedItem = useMemo(
    () => activeItems.find((i) => i.id === selectedItemId) ?? null,
    [activeItems, selectedItemId],
  );

  const parsedQtyNum = Number(qtyInput);
  const validQty =
    Number.isInteger(parsedQtyNum) && parsedQtyNum >= 1 ? parsedQtyNum : 0;

  const parsedPriceNum = Number(unitPriceInput);
  const validUnitPrice =
    unitPriceInput.trim() !== "" && Number.isFinite(parsedPriceNum) && parsedPriceNum >= 0
      ? parsedPriceNum
      : -1;

  const saleStats = useMemo(
    () =>
      computeQuickSalePreview({
        item: matchedItem,
        quantity: validQty,
        unitPrice: validUnitPrice >= 0 ? validUnitPrice : 0,
      }),
    [matchedItem, validQty, validUnitPrice],
  );

  const isSaleIntent = preview?.intent === "SALE_DISPATCH";
  const isExpenseIntent = preview?.intent === "SHOP_EXPENSE";

  async function handleConfirmCommit(e: React.FormEvent) {
    e.preventDefault();
    if (!preview || committing) return;
    setError(null);

    const idempotencyKey =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `qcmd_${Date.now()}`;

    if (isExpenseIntent) {
      const expenseAmt =
        validUnitPrice > 0
          ? Math.round((validQty || 1) * validUnitPrice * 100) / 100
          : 0;
      if (!expenseTitleInput.trim()) {
        setError("Enter an expense title before saving.");
        return;
      }
      if (expenseAmt <= 0) {
        setError("Enter a valid expense amount greater than zero.");
        return;
      }

      setCommitting(true);
      try {
        const res = await fetch("/api/expenses", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify({
            title: expenseTitleInput.trim(),
            category: expenseCategoryInput,
            amount: expenseAmt,
            expenseDate: expenseDateInput,
            paymentMode: expensePaymentMode,
            source: "AI Command",
            notes: notesInput.trim() || undefined,
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.overview) {
          throw new Error(data.error || "Failed to save shop expense.");
        }

        onOverviewUpdate(data.overview as TenantOverview);
        const msg = `Saved expense "${expenseTitleInput.trim()}" (${formatCurrency(expenseAmt, currency)}) under ${expenseCategoryInput}.`;
        setPreview(null);
        setCommand("");
        setLocalSuccess(msg);
        onSuccessToast?.(msg);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to save shop expense.",
        );
      } finally {
        setCommitting(false);
      }
      return;
    }

    if (isSaleIntent) {
      if (!matchedItem) {
        setError("Select a matching inventory SKU before confirming sale.");
        return;
      }
      if (validQty <= 0) {
        setError("Sale quantity must be a whole number of at least 1.");
        return;
      }
      if (validUnitPrice < 0) {
        setError("Enter a valid unit sale price.");
        return;
      }
      if (saleStats.insufficientStock) {
        setError(
          `Insufficient stock for ${matchedItem.sku}: only ${matchedItem.qtyOnHand} available.`,
        );
        return;
      }

      setCommitting(true);
      try {
        const res = await fetch("/api/sales", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify({
            itemId: matchedItem.id,
            quantity: validQty,
            unitSalePrice: validUnitPrice,
            customerName: partyNameInput.trim() || undefined,
            notes: notesInput.trim() || undefined,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to record sale.");

        onOverviewUpdate(data.overview as TenantOverview);
        const msg = `Recorded sale: ${validQty}x ${matchedItem.brand ? `${matchedItem.brand} ` : ""}${matchedItem.name} [${matchedItem.sku}] @ ${formatCurrency(validUnitPrice, currency)} (Total ${formatCurrency(saleStats.totalAmount, currency)}).`;
        setPreview(null);
        setCommand("");
        setLocalSuccess(msg);
        onSuccessToast?.(msg);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to record sale.");
      } finally {
        setCommitting(false);
      }
      return;
    }

    // SUPPLIER_PAYMENT intent -> records outgoing supplier payment & deducts supplier Updated Balance
    const paymentAmount =
      validUnitPrice >= 0 ? Math.round((validQty || 1) * validUnitPrice * 100) / 100 : 0;
    if (paymentAmount <= 0) {
      setError("Enter a valid payment amount greater than zero.");
      return;
    }

    const linkedSupplier = selectedSupplierId
      ? suppliers.find((s) => s.id === selectedSupplierId)
      : suppliers.find(
          (s) =>
            s.supplierName.trim().toLowerCase() ===
            partyNameInput.trim().toLowerCase(),
        );
    const resolvedParty =
      linkedSupplier?.supplierName || partyNameInput.trim() || "Walk-in Supplier";

    setCommitting(true);
    try {
      const res = await fetch("/api/supplier-payments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          ...(linkedSupplier ? { supplierId: linkedSupplier.id } : {}),
          partyName: resolvedParty,
          amount: paymentAmount,
          paymentMode: supplierPayMode,
          notes: notesInput.trim() || "AI Quick Payment Entry",
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.overview) {
        throw new Error(data.error || "Failed to record payment.");
      }

      onOverviewUpdate(data.overview as TenantOverview);
      const savedPay = data.payment as SupplierPaymentEntry | undefined;
      const remNote =
        savedPay && typeof savedPay.balanceAfter === "number"
          ? ` (Remaining Balance: ${formatCurrency(savedPay.balanceAfter, currency)})`
          : "";
      const msg = `Recorded payment of ${formatCurrency(paymentAmount, currency)} to ${savedPay?.partyName || resolvedParty}.${remNote}`;
      setPreview(null);
      setCommand("");
      setLocalSuccess(msg);
      onSuccessToast?.(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to record payment.");
    } finally {
      setCommitting(false);
    }
  }

  return (
    <section className="glass-card rounded-xl p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="neu-btn-primary flex h-7 w-7 shrink-0 items-center justify-center rounded-lg">
            <Sparkles className="h-3.5 w-3.5" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-ink">
              AI Quick Sale &amp; Command Bar
            </h2>
            <p className="text-[11px] text-ink-muted">
              Type or speak in Roman Urdu / Urdu / English — verify preview before saving
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenCustomerBillScanner ? (
            <button
              type="button"
              onClick={onOpenCustomerBillScanner}
              className="neu-btn inline-flex min-h-[36px] items-center gap-1.5 rounded-lg px-3 text-xs font-medium text-accent sm:min-h-[32px]"
            >
              <Camera className="h-3.5 w-3.5 shrink-0" />
              <span>Scan Customer Bill</span>
            </button>
          ) : null}
          {onOpenExpenseSlipScanner ? (
            <button
              type="button"
              onClick={onOpenExpenseSlipScanner}
              className="neu-btn inline-flex min-h-[36px] items-center gap-1.5 rounded-lg px-3 text-xs font-medium text-ink sm:min-h-[32px]"
            >
              <Camera className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span>Scan Expense Slip</span>
            </button>
          ) : null}

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSpeechLang("en-PK")}
              className={`min-h-[30px] rounded-md px-2 text-[11px] font-medium ${
                speechLang === "en-PK" ? "neu-pill-active" : "neu-btn text-ink-secondary"
              }`}
            >
              en-PK
            </button>
            <button
              type="button"
              onClick={() => setSpeechLang("ur-PK")}
              className={`min-h-[30px] rounded-md px-2 text-[11px] font-medium ${
                speechLang === "ur-PK" ? "neu-pill-active" : "neu-btn text-ink-secondary"
              }`}
            >
              ur-PK
            </button>
          </div>
        </div>
      </div>

      <form
        onSubmit={handleProcessCommand}
        className="mt-3 flex flex-col gap-2.5 sm:flex-row sm:items-center"
      >
        <div className="relative flex-1">
          <input
            type="text"
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            placeholder={EXAMPLE_PLACEHOLDERS[placeholderIdx]}
            aria-label="AI Quick Sale or Ledger Command"
            className="neu-input min-h-[44px] w-full rounded-xl px-3.5 text-sm sm:h-11"
          />
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleToggleVoice}
            aria-label={listening ? "Stop voice recognition" : "Start voice command"}
            className={`inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 rounded-xl px-3.5 text-xs font-medium transition-all sm:h-11 ${
              listening
                ? "neu-btn-danger-solid animate-pulse"
                : "neu-btn text-ink"
            }`}
          >
            {listening ? (
              <>
                <MicOff className="h-4 w-4 shrink-0" />
                <span>Listening...</span>
              </>
            ) : (
              <>
                <Mic className="h-4 w-4 shrink-0 text-accent" />
                <span>Voice</span>
              </>
            )}
          </button>

          <button
            type="submit"
            disabled={parsing || !command.trim()}
            className="neu-btn-primary inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-xl px-5 text-xs font-semibold sm:h-11 sm:flex-initial"
          >
            {parsing ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Parsing...</span>
              </>
            ) : (
              <>
                <Sparkles className="h-3.5 w-3.5" />
                <span>Process</span>
              </>
            )}
          </button>
        </div>
      </form>

      {error ? (
        <div
          role="alert"
          className="alert-danger mt-3 flex items-start justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium"
        >
          <span>{error}</span>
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

      {localSuccess ? (
        <div
          role="status"
          className="alert-success mt-3 flex items-start justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium"
        >
          <span className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {localSuccess}
          </span>
          <button
            type="button"
            onClick={() => setLocalSuccess(null)}
            aria-label="Dismiss confirmation"
            className="shrink-0 opacity-75 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      {/* 1-Click Editable AI Parsed Preview Card */}
      {preview ? (
        <form
          onSubmit={handleConfirmCommit}
          className="glass-subpanel mt-4 space-y-4 rounded-xl p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="neu-pill-active rounded-md px-2.5 py-0.5 text-[11px] font-semibold">
                {isExpenseIntent
                  ? "AI Expense Preview"
                  : isSaleIntent
                    ? "AI Sale Preview"
                    : "AI Supplier Payment Preview"}
              </span>
              {preview.itemTypeOrModel ? (
                <span className="glass-chip rounded-md px-2.5 py-0.5 text-[11px] font-medium">
                  {preview.itemTypeOrModel}
                </span>
              ) : null}
              {parsedModel ? (
                <span className="text-[11px] text-ink-muted">
                  Parsed via {parsedModel}
                </span>
              ) : null}
            </div>

            {isSaleIntent && saleStats.insufficientStock ? (
              <span className="alert-danger inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                {!matchedItem
                  ? "Select a SKU to verify stock"
                  : matchedItem.qtyOnHand <= 0
                    ? "Out of stock (0 available)"
                    : `Only ${matchedItem.qtyOnHand} in stock`}
              </span>
            ) : null}
          </div>

          {preview.warning ? (
            <div className="alert-danger flex items-start gap-2 rounded-lg px-3 py-2 text-xs">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{preview.warning}</span>
            </div>
          ) : null}

          {isExpenseIntent ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  Expense Title
                </label>
                <input
                  type="text"
                  required
                  value={expenseTitleInput}
                  onChange={(e) => setExpenseTitleInput(e.target.value)}
                  className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  Category
                </label>
                <select
                  value={expenseCategoryInput}
                  onChange={(e) =>
                    setExpenseCategoryInput(e.target.value as ExpenseCategory)
                  }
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
                  Amount ({currency})
                </label>
                <input
                  type="number"
                  min={1}
                  step="any"
                  required
                  value={unitPriceInput}
                  onChange={(e) => setUnitPriceInput(e.target.value)}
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
                  value={expenseDateInput}
                  onChange={(e) => setExpenseDateInput(e.target.value)}
                  className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  Payment Mode
                </label>
                <select
                  value={expensePaymentMode}
                  onChange={(e) =>
                    setExpensePaymentMode(e.target.value as ExpensePaymentMode)
                  }
                  className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                >
                  <option value="Cash">Cash</option>
                  <option value="Online">Online</option>
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  Notes
                </label>
                <input
                  type="text"
                  value={notesInput}
                  onChange={(e) => setNotesInput(e.target.value)}
                  className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                />
              </div>
            </div>
          ) : isSaleIntent ? (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Matched Inventory SKU
                  </label>
                  <select
                    value={selectedItemId}
                    onChange={(e) => {
                      setSelectedItemId(e.target.value);
                      setError(null);
                    }}
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  >
                    <option value="">-- Select matching inventory SKU --</option>
                    {activeItems.map((it) => {
                      const cat = categoryMap.get(it.categoryId) || "Stock";
                      return (
                        <option key={it.id} value={it.id}>
                          [{it.sku}] {it.brand ? `${it.brand} ` : ""}
                          {it.name} · {cat} ({it.qtyOnHand} left)
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Quantity
                  </label>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    required
                    value={qtyInput}
                    onChange={(e) => setQtyInput(e.target.value)}
                    className="neu-input tabular-nums min-h-[42px] w-full rounded-lg px-3 text-sm sm:h-10"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Unit Sale Price ({currency})
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    required
                    value={unitPriceInput}
                    onChange={(e) => setUnitPriceInput(e.target.value)}
                    className="neu-input tabular-nums min-h-[42px] w-full rounded-lg px-3 text-sm sm:h-10"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Customer Name (Optional)
                  </label>
                  <input
                    type="text"
                    value={partyNameInput}
                    onChange={(e) => setPartyNameInput(e.target.value)}
                    placeholder="Walk-in / Customer name"
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                    Formatted Ledger Note
                  </label>
                  <input
                    type="text"
                    value={notesInput}
                    onChange={(e) => setNotesInput(e.target.value)}
                    className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                  />
                </div>
              </div>

              <div className="glass-card grid grid-cols-2 gap-3 rounded-lg p-3 text-xs sm:grid-cols-4">
                <div>
                  <div className="text-[11px] text-ink-muted">Total Sale</div>
                  <div className="tabular-nums mt-0.5 font-semibold text-ink">
                    {formatCurrency(saleStats.totalAmount, currency)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-ink-muted">Available Stock</div>
                  <div className="tabular-nums mt-0.5 font-semibold text-ink">
                    {saleStats.availableQty} pcs
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-ink-muted">Remaining After</div>
                  <div
                    className={`tabular-nums mt-0.5 font-semibold ${
                      saleStats.insufficientStock ? "text-danger" : "text-ink"
                    }`}
                  >
                    {saleStats.remainingQty} pcs
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-ink-muted">Est. Profit</div>
                  <div
                    className={`tabular-nums mt-0.5 font-semibold ${
                      saleStats.estimatedProfit >= 0 ? "text-success" : "text-danger"
                    }`}
                  >
                    {matchedItem
                      ? formatSignedCurrency(saleStats.estimatedProfit, currency)
                      : "—"}
                  </div>
                </div>
              </div>
            </>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  Select Saved Supplier
                </label>
                <select
                  value={selectedSupplierId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setSelectedSupplierId(id);
                    const found = suppliers.find((s) => s.id === id);
                    if (found) setPartyNameInput(found.supplierName);
                  }}
                  className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                >
                  <option value="">-- Custom / Manual Party --</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.supplierName} (Bal: {formatCurrency(s.runningBalance, currency)})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  Supplier / Party Name
                </label>
                <input
                  type="text"
                  value={partyNameInput}
                  onChange={(e) => {
                    setPartyNameInput(e.target.value);
                    const exact = suppliers.find(
                      (s) =>
                        s.supplierName.trim().toLowerCase() ===
                        e.target.value.trim().toLowerCase(),
                    );
                    setSelectedSupplierId(exact ? exact.id : "");
                  }}
                  placeholder="Supplier or party name"
                  className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  Payment Amount ({currency})
                </label>
                <input
                  type="number"
                  min={1}
                  step="any"
                  required
                  value={unitPriceInput}
                  onChange={(e) => setUnitPriceInput(e.target.value)}
                  className="neu-input tabular-nums min-h-[42px] w-full rounded-lg px-3 text-sm sm:h-10"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  Payment Mode
                </label>
                <select
                  value={supplierPayMode}
                  onChange={(e) =>
                    setSupplierPayMode(e.target.value as SupplierPaymentMode)
                  }
                  className="neu-input min-h-[42px] w-full rounded-lg px-3 text-xs sm:h-10"
                >
                  <option value="Cash">Cash</option>
                  <option value="Bank / Online">Bank / Online</option>
                </select>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
            <button
              type="button"
              disabled={committing}
              onClick={() => {
                setPreview(null);
                setError(null);
              }}
              className="neu-btn min-h-[40px] rounded-lg px-4 text-xs font-medium text-ink"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={
                committing ||
                (isSaleIntent &&
                  (!matchedItem ||
                    validQty <= 0 ||
                    validUnitPrice < 0 ||
                    saleStats.insufficientStock))
              }
              className="neu-btn-primary inline-flex min-h-[40px] items-center gap-2 rounded-lg px-5 text-xs font-semibold disabled:opacity-50"
            >
              {committing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Recording...</span>
                </>
              ) : isExpenseIntent ? (
                "Confirm & Save Expense"
              ) : isSaleIntent ? (
                "Confirm & Record Sale"
              ) : (
                "Confirm & Record Payment"
              )}
            </button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

