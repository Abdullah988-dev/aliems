"use client";

import { useMemo, useState } from "react";
import {
  Camera,
  CheckCircle2,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Wallet,
} from "lucide-react";
import { BakiCashCard } from "@/components/BakiCashCard";
import { LiquidGlassModal } from "@/components/LiquidGlassModal";
import {
  EXPENSE_CATEGORIES,
  resolveCashPeriodBounds,
  type CashPeriodFilter,
} from "@/lib/expense-helpers";
import { formatCurrency, formatDateTime } from "@/lib/format";
import type {
  ExpenseCategory,
  ExpensePaymentMode,
  LedgerEntry,
  ShopExpense,
  TenantOverview,
} from "@/types/domain";

interface ExpensesPanelProps {
  currency: string;
  userRole: "owner" | "operator";
  ledger: LedgerEntry[];
  expenses: ShopExpense[];
  onOverviewUpdate: (overview: TenantOverview) => void;
  onOpenScanSlip: () => void;
  onOpenAiCommand: () => void;
}

export function ExpensesPanel({
  currency,
  userRole,
  ledger,
  expenses,
  onOverviewUpdate,
  onOpenScanSlip,
  onOpenAiCommand,
}: ExpensesPanelProps) {
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState<ExpenseCategory>("Tea & Food");
  const [amount, setAmount] = useState("");
  const [expenseDate, setExpenseDate] = useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [paymentMode, setPaymentMode] = useState<ExpensePaymentMode>("Cash");
  const [notes, setNotes] = useState("");

  const [categoryFilter, setCategoryFilter] = useState<ExpenseCategory | "ALL">(
    "ALL",
  );
  const [dateFilter, setDateFilter] = useState<CashPeriodFilter | "all">("all");
  const [searchQuery, setSearchQuery] = useState("");

  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ShopExpense | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const categorySummary = useMemo(() => {
    const map = new Map<ExpenseCategory, { total: number; count: number }>();
    for (const c of EXPENSE_CATEGORIES) {
      map.set(c, { total: 0, count: 0 });
    }
    for (const exp of expenses) {
      const prev = map.get(exp.category) ?? { total: 0, count: 0 };
      map.set(exp.category, {
        total: prev.total + exp.amount,
        count: prev.count + 1,
      });
    }
    return map;
  }, [expenses]);

  const filteredExpenses = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const bounds =
      dateFilter === "all" ? null : resolveCashPeriodBounds(dateFilter);

    return expenses.filter((exp) => {
      if (categoryFilter !== "ALL" && exp.category !== categoryFilter) {
        return false;
      }
      if (bounds) {
        const d = (exp.expenseDate || exp.createdAt || "").slice(0, 10);
        if (d < bounds.startDate || d > bounds.endDate) return false;
      }
      if (!q) return true;
      return (
        exp.title.toLowerCase().includes(q) ||
        exp.category.toLowerCase().includes(q) ||
        (exp.notes || "").toLowerCase().includes(q) ||
        exp.source.toLowerCase().includes(q)
      );
    });
  }, [expenses, categoryFilter, dateFilter, searchQuery]);

  async function handleAddManualExpense(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;

    const parsedAmt = Number(amount);
    if (!title.trim()) {
      setError("Expense title is required.");
      return;
    }
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      setError("Expense amount must be greater than zero.");
      return;
    }

    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `exp_${Date.now()}`;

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
          source: "Manual",
          notes: notes.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.overview) {
        throw new Error(data.error || "Failed to record daily expense.");
      }

      onOverviewUpdate(data.overview as TenantOverview);
      setNotice(
        `Saved expense "${title.trim()}" (${formatCurrency(parsedAmt, currency)}) under ${category}.`,
      );
      setTitle("");
      setAmount("");
      setNotes("");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save daily expense.",
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/expenses/${pendingDelete.id}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok || !data.overview) {
        throw new Error(data.error || "Failed to delete expense.");
      }
      onOverviewUpdate(data.overview as TenantOverview);
      setNotice(`Removed expense "${pendingDelete.title}".`);
      setPendingDelete(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete expense.");
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      <LiquidGlassModal
        open={pendingDelete !== null}
        busy={deleting}
        tone="danger"
        title="Delete Daily Expense"
        description="This daily shop expense entry will be permanently removed and remaining cash will be recalculated immediately."
        details={
          pendingDelete
            ? [
                { label: "Title", value: pendingDelete.title },
                { label: "Category", value: pendingDelete.category },
                {
                  label: "Amount",
                  value: formatCurrency(pendingDelete.amount, currency),
                },
                { label: "Date", value: pendingDelete.expenseDate },
              ]
            : []
        }
        confirmLabel="Confirm Delete"
        onConfirm={handleConfirmDelete}
        onCancel={() => {
          if (!deleting) setPendingDelete(null);
        }}
      />

      {/* Baki Kia Bacha Cash Summary */}
      <BakiCashCard currency={currency} ledger={ledger} expenses={expenses} />

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Quick Manual Expense Entry Form */}
        <section className="glass-card min-w-0 overflow-hidden rounded-xl lg:col-span-5">
          <div className="glass-divider-b flex flex-wrap items-center justify-between gap-2 px-4 py-3.5 sm:px-5">
            <div className="flex items-center gap-2">
              <Wallet className="h-4 w-4 shrink-0 text-accent" />
              <h2 className="text-sm font-medium text-ink">
                Add Rozana Kharcha (Manual)
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={onOpenAiCommand}
                className="neu-btn inline-flex min-h-[32px] items-center gap-1 rounded-lg px-2.5 text-[11px] font-medium text-accent"
              >
                <Sparkles className="h-3 w-3" />
                AI Voice/Text
              </button>
              <button
                type="button"
                onClick={onOpenScanSlip}
                className="neu-btn inline-flex min-h-[32px] items-center gap-1 rounded-lg px-2.5 text-[11px] font-medium text-ink"
              >
                <Camera className="h-3 w-3 text-accent" />
                Scan Slip
              </button>
            </div>
          </div>

          <form onSubmit={handleAddManualExpense} className="space-y-4 p-4 sm:p-5">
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

            <div>
              <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                Expense Title
              </label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g., Chai & Nashta / Bijli Bill / Mazdoori"
                className="neu-input min-h-[44px] w-full rounded-lg px-3.5 text-sm sm:h-10 sm:min-h-[40px]"
              />
            </div>

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                  Category
                </label>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value as ExpenseCategory)}
                  className="neu-input min-h-[44px] w-full rounded-lg px-3 text-xs sm:h-10 sm:min-h-[40px]"
                >
                  {EXPENSE_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                  Amount ({currency})
                </label>
                <input
                  type="number"
                  required
                  min={1}
                  step="any"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="1500"
                  className="neu-input tabular-nums min-h-[44px] w-full rounded-lg px-3.5 text-sm sm:h-10 sm:min-h-[40px]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                  Expense Date
                </label>
                <input
                  type="date"
                  required
                  value={expenseDate}
                  onChange={(e) => setExpenseDate(e.target.value)}
                  className="neu-input min-h-[44px] w-full rounded-lg px-3 text-xs sm:h-10 sm:min-h-[40px]"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                  Payment Mode
                </label>
                <select
                  value={paymentMode}
                  onChange={(e) =>
                    setPaymentMode(e.target.value as ExpensePaymentMode)
                  }
                  className="neu-input min-h-[44px] w-full rounded-lg px-3 text-xs sm:h-10 sm:min-h-[40px]"
                >
                  <option value="Cash">Cash</option>
                  <option value="Online">Online</option>
                </select>
              </div>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
                Notes (Optional)
              </label>
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional receipt details"
                className="neu-input min-h-[44px] w-full rounded-lg px-3.5 text-xs sm:h-10 sm:min-h-[40px]"
              />
            </div>

            <button
              type="submit"
              disabled={saving}
              className="neu-btn-primary inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl px-4 text-sm font-medium sm:h-10 sm:min-h-[40px] sm:text-xs"
            >
              {saving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Saving Expense...</span>
                </>
              ) : (
                <>
                  <Plus className="h-4 w-4" />
                  <span>Save Daily Expense</span>
                </>
              )}
            </button>
          </form>
        </section>

        {/* Category Summary & Searchable History */}
        <section className="glass-card min-w-0 overflow-hidden rounded-xl lg:col-span-7">
          <div className="glass-divider-b space-y-3 p-4 sm:p-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-ink-muted" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search expenses, notes, or source..."
                  className="neu-input min-h-[44px] w-full rounded-lg pl-9 pr-3 text-sm sm:h-10 sm:min-h-[40px]"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: "all", label: "All Dates" },
                    { id: "today", label: "Today" },
                    { id: "week", label: "This Week" },
                    { id: "month", label: "This Month" },
                  ] as const
                ).map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => setDateFilter(d.id)}
                    className={`min-h-[34px] rounded-lg px-2.5 text-xs font-medium ${
                      dateFilter === d.id
                        ? "neu-pill-active"
                        : "neu-btn text-ink-secondary"
                    }`}
                  >
                    {d.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Category-wise Expense Pills */}
            <div className="no-scrollbar flex snap-x touch-pan-x items-center gap-2 overflow-x-auto pb-1 sm:flex-wrap sm:overflow-visible sm:pb-0">
              <button
                type="button"
                onClick={() => setCategoryFilter("ALL")}
                className={`tabular-nums min-h-[34px] shrink-0 snap-start whitespace-nowrap rounded-lg px-3 py-1 text-xs font-medium ${
                  categoryFilter === "ALL"
                    ? "neu-pill-active"
                    : "neu-btn text-ink-secondary"
                }`}
              >
                All ({expenses.length})
              </button>
              {EXPENSE_CATEGORIES.map((cat) => {
                const stat = categorySummary.get(cat) ?? { total: 0, count: 0 };
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setCategoryFilter(cat)}
                    className={`tabular-nums min-h-[34px] shrink-0 snap-start whitespace-nowrap rounded-lg px-3 py-1 text-xs font-medium ${
                      categoryFilter === cat
                        ? "neu-pill-active"
                        : "neu-btn text-ink-secondary"
                    }`}
                  >
                    {cat} · {formatCurrency(stat.total, currency)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="table-scroll-container">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="glass-thead text-xs font-medium text-ink-secondary">
                  <th className="whitespace-nowrap px-4 py-3">Date &amp; Source</th>
                  <th className="min-w-[180px] px-4 py-3">Title &amp; Category</th>
                  <th className="whitespace-nowrap px-4 py-3">Mode</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Amount</th>
                  {userRole === "owner" ? (
                    <th className="whitespace-nowrap px-3 py-3 text-center">Del</th>
                  ) : null}
                </tr>
              </thead>
              <tbody className="glass-tbody">
                {filteredExpenses.length === 0 ? (
                  <tr>
                    <td
                      colSpan={userRole === "owner" ? 5 : 4}
                      className="px-4 py-8 text-center text-xs text-ink-muted"
                    >
                      No shop expenses match the selected filters.
                    </td>
                  </tr>
                ) : (
                  filteredExpenses.map((exp) => (
                    <tr key={exp.id} className="glass-row-hover">
                      <td className="whitespace-nowrap px-4 py-2.5">
                        <div className="tabular-nums font-medium text-ink">
                          {exp.expenseDate}
                        </div>
                        <div className="text-[11px] text-ink-muted">
                          {exp.source} · {formatDateTime(exp.createdAt)}
                        </div>
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-ink">{exp.title}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-muted">
                          <span className="glass-chip rounded px-1.5 py-0.5 text-[10px]">
                            {exp.category}
                          </span>
                          {exp.notes ? <span>· {exp.notes}</span> : null}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-ink-secondary">
                        {exp.paymentMode}
                      </td>
                      <td className="tabular-nums whitespace-nowrap px-4 py-2.5 text-right font-semibold text-danger">
                        {formatCurrency(exp.amount, currency)}
                      </td>
                      {userRole === "owner" ? (
                        <td className="px-3 py-2.5 text-center">
                          <button
                            type="button"
                            onClick={() => setPendingDelete(exp)}
                            aria-label={`Delete expense ${exp.title}`}
                            className="neu-btn-danger inline-flex h-9 w-9 items-center justify-center rounded-lg"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </td>
                      ) : null}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}

