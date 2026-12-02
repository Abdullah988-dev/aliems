import type {
  Category,
  InventoryItem,
  StockOnlyPdfReportData,
  StockOnlyPdfRow,
} from "@/types/domain";

/**
 * Build a strictly price-free Stock Inventory report payload from filtered items.
 * Deliberately excludes all cost prices, sale prices, currency symbols, and asset totals.
 */
export function buildStockOnlyReportData(params: {
  shopName: string;
  items: InventoryItem[];
  categories: Category[];
  selectedCategoryName?: string;
  selectedBrandLabel?: string;
  searchQuery?: string;
  printDate?: string;
}): StockOnlyPdfReportData {
  const categoryMap = new Map(params.categories.map((c) => [c.id, c.name]));

  const filterParts: string[] = [];
  if (params.selectedCategoryName && params.selectedCategoryName !== "all") {
    filterParts.push(`Category: ${params.selectedCategoryName}`);
  }
  if (params.selectedBrandLabel && params.selectedBrandLabel !== "all") {
    filterParts.push(`Brand: ${params.selectedBrandLabel}`);
  }
  if (params.searchQuery && params.searchQuery.trim()) {
    filterParts.push(`Search: "${params.searchQuery.trim()}"`);
  }

  const filterLabel =
    filterParts.length > 0 ? filterParts.join(" · ") : "All Inventory Stock";

  const activeItems = params.items.filter((it) => !it.isDeleted);

  const rows: StockOnlyPdfRow[] = activeItems.map((item, idx) => {
    const catName = categoryMap.get(item.categoryId)?.trim() || "Uncategorized";
    const brandClean = (item.brand || "").trim();
    const brandAndCategory = brandClean ? `${brandClean} / ${catName}` : catName;

    return {
      sno: idx + 1,
      name: item.name,
      brandAndCategory,
      sku: item.sku,
      qtyOnHand: item.qtyOnHand,
    };
  });

  const totalUniqueItems = rows.length;
  const totalUnitsInStock = rows.reduce((sum, r) => sum + r.qtyOnHand, 0);

  return {
    shopName: params.shopName.trim() || "Ali Electronic",
    printDate: params.printDate || new Date().toISOString().slice(0, 10),
    filterLabel,
    rows,
    totalUniqueItems,
    totalUnitsInStock,
  };
}

