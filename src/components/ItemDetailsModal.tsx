"use client";

import { useEffect, useMemo } from "react";
import {
  ArrowDownRight,
  ArrowUpRight,
  CalendarClock,
  Layers,
  Package,
  Pencil,
  PlusCircle,
  Truck,
  X,
} from "lucide-react";
import { formatCurrency, formatDateTime, formatSignedCurrency } from "@/lib/format";
import type {
  Category,
  InventoryItem,
  LedgerEntry,
  LedgerEntryType,
} from "@/types/domain";

interface ItemDetailsModalProps {
  open: boolean;
  item: InventoryItem | null;
  category?: Category;
  currency: string;
  ledger?: LedgerEntry[];
  onRestock: (item: InventoryItem) => void;
  onEdit: (item: InventoryItem) => void;
  onClose: () => void;
}

const ENTRY_LABELS: Record<LedgerEntryType, string> = {
  OPENING_STOCK: "Opening Stock",
  STOCK_IN: "Bill / Restock",
  SALE_DISPATCH: "Sale Dispatch",
  WEEKLY_SETTLEMENT: "Settlement",
  STOCK_ADJUSTMENT: "Audit Adjust",
  SUPPLIER_BALANCE: "Supplier Balance",
};

export function ItemDetailsModal({
  open,
  item,
  category,
  currency,
  ledger = [],
  onRestock,
  onEdit,
  onClose,
}: ItemDetailsModalProps) {
  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const recentMovements = useMemo(() => {
    if (!item) return [];
    return ledger
      .filter((entry) => entry.itemId === item.id)
      .slice(0, 5);
  }, [item, ledger]);

  if (!open || !item) return null;

  const isOutOfStock = item.qtyOnHand <= 0;
  const isLowStock = !isOutOfStock && item.qtyOnHand <= item.reorderLevel;
  const totalStockValue = item.qtyOnHand * item.unitCostPrice;

  const hasTargetPrice =
    item.targetSalePrice !== null && item.targetSalePrice !== undefined;
  const unitMargin = hasTargetPrice
    ? (item.targetSalePrice as number) - item.unitCostPrice
    : null;
  const marginPct =
    hasTargetPrice && item.unitCostPrice > 0 && unitMargin !== null
      ? Math.round((unitMargin / item.unitCostPrice) * 100)
      : null;

  const supplierDisplay =
    item.supplierRef && item.supplierRef.trim() && item.supplierRef !== "DIRECT"
      ? item.supplierRef
      : "Manual Entry / Direct";

  return (
    <div
      className="liquid-glass-backdrop fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="item-details-modal-title"
      onClick={onClose}
    >
      <div
        className="liquid-glass-modal max-h-[88vh] w-full max-w-[95vw] overflow-y-auto overscroll-contain p-4 sm:max-w-xl sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="relative z-10 space-y-5">
          {/* Header */}
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="glass-chip font-mono-code tabular-nums rounded-md px-2 py-0.5 text-[11px] font-semibold">
                  {item.sku}
                </span>
                {item.brand ? (
                  <span className="glass-subpanel rounded-md px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
                    {item.brand}
                  </span>
                ) : null}
                <span className="glass-subpanel inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-ink-secondary">
                  <Layers className="h-3 w-3 shrink-0 text-accent" />
                  {category?.name || "Uncategorized"}
                </span>
                {isOutOfStock ? (
                  <span className="alert-danger rounded-md px-2 py-0.5 text-[11px] font-semibold">
                    Out of Stock
                  </span>
                ) : isLowStock ? (
                  <span className="glass-subpanel rounded-md px-2 py-0.5 text-[11px] font-semibold text-warning">
                    Low Stock
                  </span>
                ) : (
                  <span className="alert-success rounded-md px-2 py-0.5 text-[11px] font-semibold">
                    In Stock
                  </span>
                )}
              </div>

              <h3
                id="item-details-modal-title"
                className="break-words text-base font-semibold text-ink sm:text-lg"
              >
                {item.name}
              </h3>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close item details"
              className="neu-btn flex h-11 w-11 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-ink-secondary sm:h-9 sm:w-9 sm:min-h-[36px] sm:min-w-[36px] sm:rounded-lg"
            >
              <X className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>

          {/* Stock & Financial Breakdown */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="glass-subpanel rounded-xl p-3.5 text-xs">
              <div className="text-[11px] text-ink-muted">SKU / Model Code</div>
              <div className="font-mono-code tabular-nums mt-1 font-semibold text-ink">
                {item.sku}
              </div>
            </div>

            <div className="glass-subpanel rounded-xl p-3.5 text-xs">
              <div className="text-[11px] text-ink-muted">
                Category &amp; Brand / Variant
              </div>
              <div className="mt-1 font-semibold text-ink">
                {category?.name || "Uncategorized"}
                {item.brand ? ` · ${item.brand}` : ""}
              </div>
            </div>

            <div className="glass-subpanel rounded-xl p-3.5 text-xs">
              <div className="text-[11px] text-ink-muted">
                Available Stock Quantity
              </div>
              <div className="tabular-nums mt-1 flex items-baseline justify-between gap-2">
                <span
                  className={`text-sm font-semibold ${
                    isOutOfStock
                      ? "text-danger"
                      : isLowStock
                        ? "text-warning"
                        : "text-ink"
                  }`}
                >
                  {item.qtyOnHand} pcs
                </span>
                <span className="text-[11px] text-ink-muted">
                  Reorder at {item.reorderLevel} pcs
                </span>
              </div>
            </div>

            <div className="glass-subpanel rounded-xl p-3.5 text-xs">
              <div className="text-[11px] text-ink-muted">
                Unit Purchase Cost
              </div>
              <div className="tabular-nums mt-1 text-sm font-semibold text-ink">
                {formatCurrency(item.unitCostPrice, currency)}
              </div>
            </div>

            <div className="glass-subpanel rounded-xl p-3.5 text-xs">
              <div className="text-[11px] text-ink-muted">
                Total Stock Value (Qty × Cost)
              </div>
              <div className="tabular-nums mt-1 text-sm font-semibold text-accent">
                {formatCurrency(totalStockValue, currency)}
              </div>
            </div>

            <div className="glass-subpanel rounded-xl p-3.5 text-xs">
              <div className="text-[11px] text-ink-muted">
                Default Selling Price &amp; Margin
              </div>
              {hasTargetPrice ? (
                <div className="tabular-nums mt-1 flex flex-wrap items-baseline justify-between gap-1.5">
                  <span className="text-sm font-semibold text-ink">
                    {formatCurrency(item.targetSalePrice as number, currency)}
                  </span>
                  {unitMargin !== null ? (
                    <span
                      className={`text-[11px] font-medium ${
                        unitMargin >= 0 ? "text-success" : "text-danger"
                      }`}
                    >
                      {formatSignedCurrency(unitMargin, currency)}
                      {marginPct !== null ? ` (${marginPct}%)` : ""}
                    </span>
                  ) : null}
                </div>
              ) : (
                <div className="mt-1 font-medium text-ink-muted">
                  Manual pricing at dispatch
                </div>
              )}
            </div>
          </div>

          {/* Source & Timestamps */}
          <div className="glass-card rounded-xl p-4 text-xs">
            <div className="mb-2.5 flex items-center gap-2 font-semibold text-ink">
              <Truck className="h-3.5 w-3.5 text-accent" />
              Source &amp; Timestamps
            </div>
            <dl className="space-y-2">
              <div className="glass-divider-b flex flex-wrap items-center justify-between gap-2 pb-2">
                <dt className="text-ink-muted">Supplier / Source</dt>
                <dd className="font-medium text-ink">{supplierDisplay}</dd>
              </div>
              <div className="glass-divider-b flex flex-wrap items-center justify-between gap-2 pb-2">
                <dt className="inline-flex items-center gap-1.5 text-ink-muted">
                  <CalendarClock className="h-3.5 w-3.5" />
                  Date Added
                </dt>
                <dd className="tabular-nums text-ink">
                  {formatDateTime(item.createdAt)}
                </dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <dt className="text-ink-muted">Last Updated</dt>
                <dd className="tabular-nums text-ink">
                  {formatDateTime(item.updatedAt)}
                </dd>
              </div>
            </dl>
          </div>

          {/* Recent Item Activity */}
          <div className="glass-card overflow-hidden rounded-xl">
            <div className="glass-divider-b flex items-center justify-between px-4 py-2.5">
              <span className="inline-flex items-center gap-2 text-xs font-semibold text-ink">
                <Package className="h-3.5 w-3.5 text-accent" />
                Recent Item Activity ({recentMovements.length})
              </span>
              <span className="text-[11px] text-ink-muted">Last 5 movements</span>
            </div>

            {recentMovements.length === 0 ? (
              <div className="px-4 py-4 text-center text-xs text-ink-muted">
                No recent stock or dispatch movements recorded for this SKU.
              </div>
            ) : (
              <ul className="divide-y divide-[var(--hairline)] text-xs">
                {recentMovements.map((mv) => {
                  const isOut = mv.type === "SALE_DISPATCH";
                  return (
                    <li
                      key={mv.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {isOut ? (
                            <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-accent" />
                          ) : (
                            <ArrowDownRight className="h-3.5 w-3.5 shrink-0 text-success" />
                          )}
                          <span className="font-medium text-ink">
                            {ENTRY_LABELS[mv.type]}
                          </span>
                          <span className="font-mono-code text-[11px] text-ink-muted">
                            [{mv.reference}]
                          </span>
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-ink-muted">
                          {mv.notes}
                          {mv.partyName ? ` · Party: ${mv.partyName}` : ""}
                        </div>
                      </div>

                      <div className="text-right">
                        {mv.quantity !== undefined ? (
                          <div className="tabular-nums font-semibold text-ink">
                            {isOut ? `-${mv.quantity}` : `+${mv.quantity}`} pcs
                          </div>
                        ) : null}
                        <div className="tabular-nums text-[10px] text-ink-muted">
                          {formatDateTime(mv.createdAt)}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Modal Footer Quick Actions */}
          <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-end sm:gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="neu-btn min-h-[44px] w-full rounded-xl px-4 text-sm font-medium text-ink sm:h-10 sm:min-h-[40px] sm:w-auto sm:text-xs"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => onEdit(item)}
              className="neu-btn inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-xl px-4 text-sm font-medium text-accent sm:h-10 sm:min-h-[40px] sm:w-auto sm:text-xs"
            >
              <Pencil className="h-3.5 w-3.5" />
              Edit Item
            </button>
            <button
              type="button"
              onClick={() => onRestock(item)}
              className="neu-btn-primary inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-xl px-5 text-sm font-semibold sm:h-10 sm:min-h-[40px] sm:w-auto sm:text-xs"
            >
              <PlusCircle className="h-3.5 w-3.5" />
              Restock / Add Qty
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

