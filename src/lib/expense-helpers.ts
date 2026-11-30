import { roundMoney } from "@/lib/accounting";
import { sanitizePlainText } from "@/lib/sanitize";
import type {
  ExpenseCategory,
  ExpensePaymentMode,
  LedgerEntry,
  ScannedExpenseSlipItem,
  ScannedExpenseSlipPayload,
  ShopExpense,
} from "@/types/domain";

export const EXPENSE_CATEGORIES: ExpenseCategory[] = [
  "Tea & Food",
  "Electricity & Bills",
  "Shop Rent",
  "Transport & Delivery",
  "Staff & Mazdoori",
  "Maintenance",
  "Other",
];

export type CashPeriodFilter = "today" | "week" | "month";

export interface CashBalanceSummary {
  period: CashPeriodFilter;
  periodLabel: string;
  startDate: string;
  endDate: string;
  totalSales: number;
  totalExpenses: number;
  remainingCash: number;
}

export function normalizeExpenseCategory(raw?: string | null): ExpenseCategory {
  const clean = (raw || "").trim().toLowerCase();
  if (!clean) return "Other";
  if (/(tea|chai|food|khana|nashta|lunch|dinner|water|refreshment)/i.test(clean)) {
    return "Tea & Food";
  }
  if (/(electric|bijli|wapda|lesco|kesc|gas|internet|ptcl|bill|utility)/i.test(clean)) {
    return "Electricity & Bills";
  }
  if (/(rent|kiraya.*shop|dukan|kiraya|lease)/i.test(clean) && !/(riksha|auto|transport|van|loader|delivery)/i.test(clean)) {
    return "Shop Rent";
  }
  if (/(transport|delivery|riksha|rickshaw|mazda|suzuki|cargo|freight|petrol|fuel)/i.test(clean)) {
    return "Transport & Delivery";
  }
  if (/(staff|mazdoor|salary|wage|labor|labour|helper|loading|unloading)/i.test(clean)) {
    return "Staff & Mazdoori";
  }
  if (/(maint|repair|service|plumber|electrician|cleaning)/i.test(clean)) {
    return "Maintenance";
  }
  const exact = EXPENSE_CATEGORIES.find((c) => c.toLowerCase() === clean);
  return exact || "Other";
}

function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function resolveCashPeriodBounds(
  period: CashPeriodFilter,
  referenceDate: Date = new Date(),
): { startDate: string; endDate: string; periodLabel: string } {
  const ref = new Date(
    referenceDate.getFullYear(),
    referenceDate.getMonth(),
    referenceDate.getDate(),
  );
  const todayIso = toIsoDate(ref);

  if (period === "today") {
    return { startDate: todayIso, endDate: todayIso, periodLabel: "Today" };
  }

  if (period === "week") {
    const day = ref.getDay(); // 0 = Sun, 1 = Mon...
    const diffToMon = (day + 6) % 7;
    const mon = new Date(ref);
    mon.setDate(ref.getDate() - diffToMon);
    const sun = new Date(mon);
    sun.setDate(mon.getDate() + 6);
    return {
      startDate: toIsoDate(mon),
      endDate: toIsoDate(sun),
      periodLabel: "This Week",
    };
  }

  const first = new Date(ref.getFullYear(), ref.getMonth(), 1);
  const last = new Date(ref.getFullYear(), ref.getMonth() + 1, 0);
  return {
    startDate: toIsoDate(first),
    endDate: toIsoDate(last),
    periodLabel: "This Month",
  };
}

/**
 * Simple shopkeeper cash equation: Total Sales - Total Expenses = Remaining Cash ("Baki Cash").
 */
export function computeCashBalanceSummary(params: {
  ledger: LedgerEntry[];
  expenses: ShopExpense[];
  period: CashPeriodFilter;
  referenceDate?: Date;
}): CashBalanceSummary {
  const { startDate, endDate, periodLabel } = resolveCashPeriodBounds(
    params.period,
    params.referenceDate,
  );

  let totalSales = 0;
  for (const entry of params.ledger) {
    if (entry.type !== "SALE_DISPATCH") continue;
    const entryDate = (entry.createdAt || "").slice(0, 10);
    if (entryDate >= startDate && entryDate <= endDate) {
      totalSales = roundMoney(totalSales + Math.max(0, entry.receivableDelta || 0));
    }
  }

  let totalExpenses = 0;
  for (const exp of params.expenses) {
    const expDate = (exp.expenseDate || exp.createdAt || "").slice(0, 10);
    if (expDate >= startDate && expDate <= endDate) {
      totalExpenses = roundMoney(totalExpenses + Math.max(0, exp.amount || 0));
    }
  }

  return {
    period: params.period,
    periodLabel,
    startDate,
    endDate,
    totalSales,
    totalExpenses,
    remainingCash: roundMoney(totalSales - totalExpenses),
  };
}

export function normalizeExpenseSlipPayload(raw: {
  vendorOrTitle?: string | null;
  category?: string | null;
  expenseDate?: string | null;
  items?: Array<{
    description?: string | null;
    category?: string | null;
    amount?: number | null;
  }>;
  totalAmount?: number | null;
  paymentMode?: string | null;
  notes?: string | null;
}): ScannedExpenseSlipPayload {
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: ScannedExpenseSlipItem[] = rawItems
    .map((row, idx) => {
      const desc =
        sanitizePlainText(String(row.description || "")).slice(0, 120) ||
        `Expense Item ${idx + 1}`;
      const amt = Number(row.amount);
      return {
        id: `exp_slip_${idx}_${crypto.randomUUID().slice(0, 6)}`,
        description: desc,
        category: normalizeExpenseCategory(row.category || raw.category || desc),
        amount: Number.isFinite(amt) && amt >= 0 ? roundMoney(amt) : 0,
      };
    })
    .filter((i) => i.description || i.amount > 0);

  const itemsSum = roundMoney(items.reduce((s, r) => s + r.amount, 0));
  const rawTotal = Number(raw.totalAmount);
  const totalAmount =
    itemsSum > 0
      ? itemsSum
      : Number.isFinite(rawTotal) && rawTotal > 0
        ? roundMoney(rawTotal)
        : 0;

  const vendorOrTitle =
    sanitizePlainText(String(raw.vendorOrTitle || "")).slice(0, 120) ||
    items[0]?.description ||
    "Shop Expense";

  const category = normalizeExpenseCategory(
    raw.category || items[0]?.category || vendorOrTitle,
  );

  const cleanDate = sanitizePlainText(String(raw.expenseDate || "")).slice(0, 10);
  const expenseDate = /^\d{4}-\d{2}-\d{2}$/.test(cleanDate)
    ? cleanDate
    : new Date().toISOString().slice(0, 10);

  const paymentMode: ExpensePaymentMode =
    raw.paymentMode === "Online" ? "Online" : "Cash";
  const notes = sanitizePlainText(String(raw.notes || "")).slice(0, 220);

  return {
    vendorOrTitle,
    category,
    expenseDate,
    items,
    totalAmount,
    paymentMode,
    notes,
  };
}

