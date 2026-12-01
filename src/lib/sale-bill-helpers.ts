import { roundMoney } from "@/lib/accounting";
import { findBestInventoryMatch } from "@/lib/quick-command-helpers";
import { sanitizePlainText } from "@/lib/sanitize";
import type {
  Category,
  InventoryItem,
  SaleItemConfidence,
  ScannedSaleBillItem,
  ScannedSaleBillPayload,
} from "@/types/domain";

export function normalizeScannedSaleItem(params: {
  raw: {
    matchedItemId?: string | null;
    rawItemName?: string | null;
    brandOrName?: string | null;
    modelOrType?: string | null;
    quantity?: number | null;
    saleUnitPrice?: number | null;
    lineTotal?: number | null;
    confidence?: string | null;
  };
  index: number;
  items: InventoryItem[];
  categories: Category[];
}): ScannedSaleBillItem {
  const { raw, index, items, categories } = params;
  const activeItems = items.filter((item) => !item.isDeleted);

  const rawItemName = sanitizePlainText(String(raw.rawItemName || "")).slice(0, 140);
  const brandOrName = sanitizePlainText(String(raw.brandOrName || "")).slice(0, 100);
  const modelOrType = sanitizePlainText(String(raw.modelOrType || "")).slice(0, 80);

  const rawQty = Number(raw.quantity);
  const quantity =
    Number.isFinite(rawQty) && rawQty >= 1 ? Math.min(100_000, Math.round(rawQty)) : 1;

  const rawUnitPrice = Number(raw.saleUnitPrice);
  const rawLineTotal = Number(raw.lineTotal);
  const ocrLineTotal =
    Number.isFinite(rawLineTotal) && rawLineTotal > 0 ? roundMoney(rawLineTotal) : undefined;

  let saleUnitPrice =
    Number.isFinite(rawUnitPrice) && rawUnitPrice >= 0 ? roundMoney(rawUnitPrice) : 0;
  if (saleUnitPrice === 0 && ocrLineTotal !== undefined && ocrLineTotal > 0) {
    saleUnitPrice = roundMoney(ocrLineTotal / quantity);
  }
  // Independent mandatory recalculation: Qty × Unit Sale Price
  const lineTotal = roundMoney(quantity * saleUnitPrice);

  // Detect discrepancy between physical printed lineTotal and independent Qty × Unit Price
  const lineMismatch =
    saleUnitPrice <= 0 ||
    (ocrLineTotal !== undefined && Math.abs(lineTotal - ocrLineTotal) >= 0.01);

  let matchedItem: InventoryItem | null = null;
  const candidateId = typeof raw.matchedItemId === "string" ? raw.matchedItemId.trim() : "";
  if (candidateId) {
    matchedItem = activeItems.find((i) => i.id === candidateId) ?? null;
  }
  if (!matchedItem) {
    matchedItem = findBestInventoryMatch(activeItems, categories, [
      rawItemName,
      brandOrName,
      modelOrType,
    ]);
  }

  let confidence: SaleItemConfidence =
    raw.confidence === "high" || raw.confidence === "medium" || raw.confidence === "low"
      ? raw.confidence
      : matchedItem
        ? "medium"
        : "low";

  if (!matchedItem || saleUnitPrice <= 0) {
    confidence = "low";
  }

  return {
    id: `sale_scan_${index}_${crypto.randomUUID().slice(0, 8)}`,
    matchedItemId: matchedItem?.id ?? null,
    rawItemName: rawItemName || brandOrName || `Item ${index + 1}`,
    brandOrName: brandOrName || (matchedItem ? matchedItem.brand || matchedItem.name : ""),
    modelOrType: modelOrType || (matchedItem ? matchedItem.sku : ""),
    quantity,
    saleUnitPrice,
    lineTotal,
    ocrLineTotal,
    mathMismatch: lineMismatch,
    confidence,
  };
}

export function normalizeScannedSaleBillPayload(params: {
  raw: {
    customerName?: string | null;
    customerPhone?: string | null;
    invoiceNumber?: string | null;
    billDate?: string | null;
    items?: Array<{
      matchedItemId?: string | null;
      rawItemName?: string | null;
      brandOrName?: string | null;
      modelOrType?: string | null;
      quantity?: number | null;
      saleUnitPrice?: number | null;
      lineTotal?: number | null;
      confidence?: string | null;
    }>;
    grandTotal?: number | null;
    amountPaid?: number | null;
    notes?: string | null;
  };
  items: InventoryItem[];
  categories: Category[];
}): ScannedSaleBillPayload {
  const { raw, items, categories } = params;
  const rawItems = Array.isArray(raw.items) ? raw.items : [];

  const normalizedItems = rawItems.map((row, index) =>
    normalizeScannedSaleItem({ raw: row, index, items, categories }),
  );

  const computedTotal = roundMoney(
    normalizedItems.reduce((sum, row) => sum + roundMoney(row.lineTotal), 0),
  );
  const rawPrintedGrand =
    typeof raw.grandTotal === "number" && Number.isFinite(raw.grandTotal) && raw.grandTotal > 0
      ? roundMoney(raw.grandTotal)
      : null;

  // Enforce itemized mathematical sum when rows exist so totals never drift from Qty × Price
  const grandTotal =
    normalizedItems.length > 0 ? computedTotal : rawPrintedGrand ?? 0;

  const mathWarnings: string[] = [];
  normalizedItems.forEach((row, idx) => {
    if (row.saleUnitPrice <= 0) {
      mathWarnings.push(
        `Row ${idx + 1} (${row.rawItemName}): Unit price was illegible or zero on the bill — enter the exact unit rate manually.`,
      );
    } else if (
      row.ocrLineTotal !== undefined &&
      Math.abs(row.lineTotal - row.ocrLineTotal) >= 0.01
    ) {
      mathWarnings.push(
        `Row ${idx + 1} (${row.rawItemName}): Qty (${row.quantity}) × Unit (${row.saleUnitPrice}) = ${row.lineTotal}, whereas bill printed ${row.ocrLineTotal}. Verify before confirming.`,
      );
    }
  });

  if (
    rawPrintedGrand !== null &&
    Math.abs(computedTotal - rawPrintedGrand) >= 0.01
  ) {
    mathWarnings.push(
      `Bill printed total (${rawPrintedGrand}) differs from exact sum of itemized rows (${computedTotal}). Check Qty & Unit Price above.`,
    );
  }

  const hasMathMismatch = mathWarnings.length > 0;

  const rawPaid = Number(raw.amountPaid);
  const amountPaid =
    Number.isFinite(rawPaid) && rawPaid >= 0 ? roundMoney(rawPaid) : grandTotal;

  const customerName =
    sanitizePlainText(String(raw.customerName || "")).slice(0, 120) || "Walk-in Customer";
  const customerPhone = sanitizePlainText(String(raw.customerPhone || "")).slice(0, 30);
  const invoiceNumber = sanitizePlainText(String(raw.invoiceNumber || "")).slice(0, 40);
  const billDate =
    sanitizePlainText(String(raw.billDate || "")).slice(0, 20) ||
    new Date().toISOString().slice(0, 10);
  const notes = sanitizePlainText(String(raw.notes || "")).slice(0, 240);

  return {
    customerName,
    customerPhone,
    invoiceNumber,
    billDate,
    items: normalizedItems,
    grandTotal,
    ocrGrandTotal: rawPrintedGrand,
    hasMathMismatch,
    mathWarnings,
    amountPaid,
    notes,
  };
}

/**
 * Validate aggregated sold quantities per SKU across all bill rows against live tenant stock
 * BEFORE committing any partial dispatch so an insufficient-stock row aborts cleanly.
 */
export function validateSaleBillCommit(params: {
  rows: Array<{ matchedItemId: string; quantity: number; saleUnitPrice: number }>;
  tenantItems: InventoryItem[];
}): { ok: true } | { ok: false; error: string } {
  const itemMap = new Map(
    params.tenantItems.filter((it) => !it.isDeleted).map((it) => [it.id, it]),
  );

  const requestedByItem = new Map<string, number>();
  for (const row of params.rows) {
    const item = itemMap.get(row.matchedItemId);
    if (!item) {
      return {
        ok: false,
        error: `Selected inventory SKU "${row.matchedItemId}" was not found in your workspace.`,
      };
    }
    const prev = requestedByItem.get(item.id) ?? 0;
    requestedByItem.set(item.id, prev + row.quantity);
  }

  for (const [itemId, totalQty] of requestedByItem.entries()) {
    const item = itemMap.get(itemId)!;
    if (item.qtyOnHand < totalQty) {
      return {
        ok: false,
        error: `Insufficient stock for ${item.sku} (${item.name}): requested ${totalQty} pcs, only ${item.qtyOnHand} available.`,
      };
    }
  }

  return { ok: true };
}

