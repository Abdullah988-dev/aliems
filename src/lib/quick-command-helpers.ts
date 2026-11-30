import { roundMoney } from "@/lib/accounting";
import { normalizeExpenseCategory } from "@/lib/expense-helpers";
import { sanitizePlainText } from "@/lib/sanitize";
import type {
  Category,
  ExpensePaymentMode,
  InventoryItem,
  QuickCommandIntent,
  QuickCommandResult,
  SupplierAccount,
} from "@/types/domain";

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

/**
 * Deterministic token scorer over the authenticated tenant's non-deleted inventory catalog.
 * Used as a fallback when the LLM omits or returns an uncertain item ID, and always enforced
 * against the tenant's live catalog so cross-tenant IDs can never leak.
 */
export function findBestInventoryMatch(
  items: InventoryItem[],
  categories: Category[],
  queryParts: Array<string | undefined | null>,
): InventoryItem | null {
  const activeItems = items.filter((item) => !item.isDeleted);
  if (activeItems.length === 0) return null;

  const categoryMap = new Map(categories.map((c) => [c.id, c.name]));
  const tokens = Array.from(
    new Set(queryParts.flatMap((part) => (part ? tokenize(part) : []))),
  );
  if (tokens.length === 0) return null;

  let bestItem: InventoryItem | null = null;
  let bestScore = 0;

  for (const item of activeItems) {
    const catName = categoryMap.get(item.categoryId) || "";
    const haystack = `${item.sku} ${item.brand} ${item.name} ${catName}`.toLowerCase();
    const skuLower = item.sku.toLowerCase();

    let score = 0;
    for (const token of tokens) {
      if (skuLower === token) {
        score += 6;
      } else if (skuLower.includes(token)) {
        score += 4;
      } else if (item.brand.toLowerCase().includes(token)) {
        score += 3;
      } else if (item.name.toLowerCase().includes(token)) {
        score += 3;
      } else if (catName.toLowerCase().includes(token)) {
        score += 1.5;
      } else if (haystack.includes(token)) {
        score += 1;
      }
    }

    if (item.qtyOnHand > 0 && score > 0) {
      score += 0.25;
    }

    if (score > bestScore) {
      bestScore = score;
      bestItem = item;
    }
  }

  return bestScore >= 2 ? bestItem : null;
}

export function normalizeQuickCommandResult(params: {
  raw: {
    intent?: string | null;
    matchedItemId?: string | null;
    brandOrName?: string | null;
    category?: string | null;
    itemTypeOrModel?: string | null;
    quantity?: number | null;
    unitPrice?: number | null;
    totalAmount?: number | null;
    partyName?: string | null;
    notes?: string | null;
    warning?: string | null;
    expenseDate?: string | null;
    paymentMode?: string | null;
  };
  rawCommand: string;
  items: InventoryItem[];
  categories: Category[];
  suppliers: SupplierAccount[];
}): QuickCommandResult {
  const { raw, rawCommand, items, categories, suppliers } = params;
  const intent: QuickCommandIntent =
    raw.intent === "SHOP_EXPENSE"
      ? "SHOP_EXPENSE"
      : raw.intent === "SUPPLIER_PAYMENT"
        ? "SUPPLIER_PAYMENT"
        : "SALE_DISPATCH";

  const activeItems = items.filter((item) => !item.isDeleted);
  const categoryMap = new Map(categories.map((c) => [c.id, c.name]));

  const brandOrName = sanitizePlainText(String(raw.brandOrName || "")).slice(0, 100);
  const category = sanitizePlainText(String(raw.category || "")).slice(0, 80);
  const itemTypeOrModel = sanitizePlainText(String(raw.itemTypeOrModel || "")).slice(0, 80);
  let partyName = sanitizePlainText(String(raw.partyName || "")).slice(0, 120);

  const rawQty = Number(raw.quantity);
  const quantity =
    Number.isFinite(rawQty) && rawQty >= 1 ? Math.min(100_000, Math.round(rawQty)) : 1;

  const rawUnitPrice = Number(raw.unitPrice);
  const rawTotal = Number(raw.totalAmount);

  let unitPrice =
    Number.isFinite(rawUnitPrice) && rawUnitPrice >= 0 ? roundMoney(rawUnitPrice) : 0;
  if (unitPrice === 0 && Number.isFinite(rawTotal) && rawTotal > 0) {
    unitPrice = roundMoney(rawTotal / quantity);
  }
  const totalAmount = roundMoney(quantity * unitPrice);

  let matchedItem: InventoryItem | null = null;
  if (intent === "SALE_DISPATCH") {
    const candidateId = typeof raw.matchedItemId === "string" ? raw.matchedItemId.trim() : "";
    if (candidateId) {
      matchedItem = activeItems.find((i) => i.id === candidateId) ?? null;
    }
    if (!matchedItem) {
      matchedItem = findBestInventoryMatch(activeItems, categories, [
        brandOrName,
        category,
        itemTypeOrModel,
        rawCommand,
      ]);
    }
    } else if (partyName) {
      const lowerParty = partyName.toLowerCase();
      const matchedSupplier = suppliers.find(
        (s) =>
          s.supplierNameLower === lowerParty ||
          s.supplierNameLower.includes(lowerParty) ||
          lowerParty.includes(s.supplierNameLower),
      );
      if (matchedSupplier) {
        partyName = matchedSupplier.supplierName;
      }
    }

  const resolvedBrandOrName =
    brandOrName ||
    (intent === "SHOP_EXPENSE"
      ? "Daily Shop Expense"
      : matchedItem
        ? matchedItem.brand || matchedItem.name
        : "");
  const resolvedCategory =
    intent === "SHOP_EXPENSE"
      ? normalizeExpenseCategory(category || brandOrName || rawCommand)
      : category || (matchedItem ? categoryMap.get(matchedItem.categoryId) || "" : "");
  const resolvedTypeOrModel =
    itemTypeOrModel || (matchedItem ? matchedItem.sku : "");

  const notesFromModel = sanitizePlainText(String(raw.notes || "")).slice(0, 220);
  const notes =
    notesFromModel ||
    (intent === "SHOP_EXPENSE"
      ? `${resolvedBrandOrName} (${resolvedCategory}) - Rs. ${totalAmount.toLocaleString("en-PK")}`
      : intent === "SUPPLIER_PAYMENT"
        ? `Payment${partyName ? ` to ${partyName}` : ""} - Rs. ${totalAmount.toLocaleString("en-PK")}`
        : `${[resolvedBrandOrName, resolvedCategory, resolvedTypeOrModel ? `(${resolvedTypeOrModel})` : ""]
            .filter(Boolean)
            .join(" ") || "Quick Sale"} - ${quantity} pc${quantity > 1 ? "s" : ""} @ Rs. ${unitPrice.toLocaleString("en-PK")}`);

  const cleanExpDate = sanitizePlainText(String(raw.expenseDate || "")).slice(0, 10);
  const expenseDate = /^\d{4}-\d{2}-\d{2}$/.test(cleanExpDate)
    ? cleanExpDate
    : new Date().toISOString().slice(0, 10);
  const paymentMode: ExpensePaymentMode =
    raw.paymentMode === "Online" ? "Online" : "Cash";

  const warnings: string[] = [];
  if (raw.warning && sanitizePlainText(String(raw.warning))) {
    warnings.push(sanitizePlainText(String(raw.warning)).slice(0, 180));
  }

  if (intent === "SALE_DISPATCH") {
    if (!matchedItem) {
      warnings.push(
        "No exact matching SKU found in your catalog — please select an item from the dropdown before confirming.",
      );
    } else if (matchedItem.qtyOnHand <= 0) {
      warnings.push(
        `Matched SKU ${matchedItem.sku} (${matchedItem.name}) is currently out of stock (0 available).`,
      );
    } else if (matchedItem.qtyOnHand < quantity) {
      warnings.push(
        `Insufficient stock for ${matchedItem.sku}: requested ${quantity}, only ${matchedItem.qtyOnHand} available.`,
      );
    }
  }

  return {
    intent,
    matchedItemId: matchedItem?.id ?? null,
    brandOrName: resolvedBrandOrName,
    category: resolvedCategory,
    itemTypeOrModel: resolvedTypeOrModel,
    quantity,
    unitPrice,
    totalAmount,
    partyName,
    notes,
    warning: warnings.length > 0 ? Array.from(new Set(warnings)).join(" ") : null,
    ...(intent === "SHOP_EXPENSE" ? { expenseDate, paymentMode } : {}),
  };
}

export function computeQuickSalePreview(params: {
  item: InventoryItem | null;
  quantity: number;
  unitPrice: number;
}) {
  const qty = Number.isInteger(params.quantity) && params.quantity > 0 ? params.quantity : 0;
  const price = Number.isFinite(params.unitPrice) && params.unitPrice >= 0 ? params.unitPrice : 0;
  const availableQty = params.item?.qtyOnHand ?? 0;
  const remainingQty = Math.max(0, availableQty - qty);
  const insufficientStock = !params.item || availableQty <= 0 || qty > availableQty;
  const totalAmount = roundMoney(qty * price);
  const totalCost = params.item ? roundMoney(qty * params.item.unitCostPrice) : 0;
  const estimatedProfit = params.item ? roundMoney(totalAmount - totalCost) : 0;

  return {
    availableQty,
    remainingQty,
    insufficientStock,
    totalAmount,
    totalCost,
    estimatedProfit,
  };
}

