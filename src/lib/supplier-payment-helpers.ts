import { roundMoney } from "@/lib/accounting";
import type {
  SupplierPaymentEntry,
  SupplierPaymentPdfReportData,
  SupplierPaymentPdfRow,
  WeeklyCycle,
} from "@/types/domain";

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function formatIsoToShortDisplay(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  const year = m[1];
  const monthIdx = Number(m[2]) - 1;
  const day = m[3];
  return `${day} ${MONTHS[monthIdx] || m[2]} ${year}`;
}

export function getMondayToSundayCycleBounds(refDate: Date = new Date()): {
  startDate: string;
  endDate: string;
  label: string;
} {
  const local = new Date(
    refDate.getFullYear(),
    refDate.getMonth(),
    refDate.getDate(),
  );
  const day = local.getDay(); // 0=Sun..6=Sat
  const diffToMon = (day + 6) % 7;

  const mon = new Date(local);
  mon.setDate(local.getDate() - diffToMon);
  const sun = new Date(mon);
  sun.setDate(mon.getDate() + 6);

  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
      d.getDate(),
    ).padStart(2, "0")}`;

  const startDate = fmt(mon);
  const endDate = fmt(sun);
  const startDay = String(mon.getDate()).padStart(2, "0");
  const startMonName = MONTHS[mon.getMonth()] || "";
  const endDisplay = formatIsoToShortDisplay(endDate);

  const label =
    mon.getMonth() === sun.getMonth() && mon.getFullYear() === sun.getFullYear()
      ? `Week: ${startDay} – ${endDisplay}`
      : `Week: ${startDay} ${startMonName} – ${endDisplay}`;

  return { startDate, endDate, label };
}

/**
 * Filter ONLY outgoing supplier payments strictly scoped by week/date range and optional
 * Supplier / Party Name. Never includes daily shop expenses, customer sales, or inventory.
 */
export function buildSupplierPaymentReport(params: {
  shopName: string;
  currency: string;
  supplierPayments: SupplierPaymentEntry[];
  weeklyCycles: WeeklyCycle[];
  cycleSelector: string; // "ALL" | "CUSTOM" | <weekCycleId>
  partyQuery?: string;
  customStartDate?: string;
  customEndDate?: string;
}): SupplierPaymentPdfReportData {
  const {
    shopName,
    currency,
    supplierPayments,
    weeklyCycles,
    cycleSelector,
    partyQuery = "",
    customStartDate,
    customEndDate,
  } = params;

  const trimmedParty = partyQuery.trim();
  const lowerParty = trimmedParty.toLowerCase();

  let periodLabel = "All Recorded Weeks";
  let cycleStatus: SupplierPaymentPdfReportData["cycleStatus"] = "active";

  const selectedCycle =
    cycleSelector !== "ALL" && cycleSelector !== "CUSTOM"
      ? weeklyCycles.find((c) => c.id === cycleSelector) ?? null
      : null;

  if (selectedCycle) {
    periodLabel = `${selectedCycle.label}${selectedCycle.status === "archived" ? " (Archived)" : " (Active Week)"}`;
    cycleStatus = selectedCycle.status;
  } else if (cycleSelector === "CUSTOM") {
    const s = (customStartDate || "").trim();
    const e = (customEndDate || "").trim();
    periodLabel =
      s && e
        ? `Custom: ${formatIsoToShortDisplay(s)} – ${formatIsoToShortDisplay(e)}`
        : s
          ? `From ${formatIsoToShortDisplay(s)}`
          : e
            ? `Until ${formatIsoToShortDisplay(e)}`
            : "Custom Date Range";
    cycleStatus = "custom";
  }

  const filtered = supplierPayments
    .filter((p) => {
      // Strictly ignore malformed or non-positive payment records
      if (!p || typeof p.amount !== "number" || p.amount <= 0) return false;

      if (selectedCycle) {
        if (p.weekCycleId !== selectedCycle.id) return false;
      } else if (cycleSelector === "CUSTOM") {
        const d = (p.paymentDate || p.createdAt || "").slice(0, 10);
        if (customStartDate && d < customStartDate) return false;
        if (customEndDate && d > customEndDate) return false;
      }

      if (lowerParty) {
        if (!p.partyName.toLowerCase().includes(lowerParty)) return false;
      }

      return true;
    })
    .sort((a, b) =>
      `${a.paymentDate}|${a.createdAt}`.localeCompare(`${b.paymentDate}|${b.createdAt}`),
    );

  const rows: SupplierPaymentPdfRow[] = filtered.map((p) => ({
    date: (p.paymentDate || p.createdAt || "").slice(0, 10),
    partyName: p.partyName,
    paymentMode: p.paymentMode === "Bank / Online" ? "Bank / Online" : "Cash",
    notes: p.notes?.trim() || "—",
    amount: roundMoney(p.amount),
  }));

  const totalAmountPaid = roundMoney(
    rows.reduce((sum, row) => sum + row.amount, 0),
  );

  return {
    shopName,
    currency,
    periodLabel,
    printDate: new Date().toISOString().slice(0, 10),
    partyFilterLabel: trimmedParty ? trimmedParty : "All Suppliers / Parties",
    cycleStatus,
    rows,
    totalAmountPaid,
  };
}

