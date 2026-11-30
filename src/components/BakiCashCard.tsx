"use client";

import { useMemo, useState } from "react";
import { Wallet } from "lucide-react";
import { computeCashBalanceSummary, type CashPeriodFilter } from "@/lib/expense-helpers";
import { formatCurrency } from "@/lib/format";
import type { LedgerEntry, ShopExpense } from "@/types/domain";

interface BakiCashCardProps {
  currency: string;
  ledger: LedgerEntry[];
  expenses: ShopExpense[];
  onOpenExpensesTab?: () => void;
}

const PERIOD_OPTIONS: Array<{ id: CashPeriodFilter; label: string }> = [
  { id: "today", label: "Today" },
  { id: "week", label: "This Week" },
  { id: "month", label: "This Month" },
];

export function BakiCashCard({
  currency,
  ledger,
  expenses,
  onOpenExpensesTab,
}: BakiCashCardProps) {
  const [period, setPeriod] = useState<CashPeriodFilter>("today");

  const summary = useMemo(
    () => computeCashBalanceSummary({ ledger, expenses, period }),
    [ledger, expenses, period],
  );

  return (
    <section className="glass-card rounded-xl p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2">
          <div className="glass-subpanel flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-accent">
            <Wallet className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-ink">
              Baki Kia Bacha · Cash After Expenses
            </h2>
            <p className="text-[11px] text-ink-muted">
              Simple formula: Total Sales ({summary.periodLabel}) − Total Kharcha = Remaining Cash
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {PERIOD_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setPeriod(opt.id)}
              className={`min-h-[32px] rounded-lg px-3 text-xs font-medium transition-colors ${
                period === opt.id ? "neu-pill-active" : "neu-btn text-ink-secondary"
              }`}
            >
              {opt.label}
            </button>
          ))}
          {onOpenExpensesTab ? (
            <button
              type="button"
              onClick={onOpenExpensesTab}
              className="neu-btn min-h-[32px] rounded-lg px-3 text-xs font-medium text-accent"
            >
              Manage Expenses
            </button>
          ) : null}
        </div>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="glass-subpanel rounded-xl p-3.5">
          <div className="text-xs font-medium text-ink-secondary">
            Total Sales ({summary.periodLabel})
          </div>
          <div className="tabular-nums mt-1.5 text-lg font-semibold text-ink sm:text-xl">
            {formatCurrency(summary.totalSales, currency)}
          </div>
          <div className="mt-1 text-[11px] text-ink-muted">
            Cash &amp; dispatched sales
          </div>
        </div>

        <div className="glass-subpanel rounded-xl p-3.5">
          <div className="text-xs font-medium text-ink-secondary">
            Total Expenses (Kharcha)
          </div>
          <div className="tabular-nums mt-1.5 text-lg font-semibold text-danger sm:text-xl">
            − {formatCurrency(summary.totalExpenses, currency)}
          </div>
          <div className="mt-1 text-[11px] text-ink-muted">
            Daily shop expenses ({summary.periodLabel.toLowerCase()})
          </div>
        </div>

        <div className="neu-card-option neu-card-selected rounded-xl p-3.5">
          <div className="neu-card-desc text-xs font-medium">
            Remaining Cash (Baki Bacha Hua Cash)
          </div>
          <div
            className={`tabular-nums mt-1.5 text-lg font-bold sm:text-xl ${
              summary.remainingCash < 0 ? "text-danger" : "neu-card-title"
            }`}
          >
            {formatCurrency(summary.remainingCash, currency)}
          </div>
          <div className="neu-card-desc tabular-nums mt-1 text-[11px]">
            {formatCurrency(summary.totalSales, currency)} −{" "}
            {formatCurrency(summary.totalExpenses, currency)}
          </div>
        </div>
      </div>
    </section>
  );
}

