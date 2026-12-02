export type BusinessType = "electronics" | "mobile" | "appliances" | "custom";

export interface Tenant {
  id: string;
  businessName: string;
  businessType: BusinessType;
  customBusinessLabel?: string;
  currency: string;
  skuPrefix: string;
  createdAt: string;
}

export interface User {
  id: string;
  tenantId: string;
  fullName: string;
  email: string;
  passwordHash: string;
  role: "owner" | "operator";
  createdAt: string;
}

export interface Category {
  id: string;
  tenantId: string;
  name: string;
  slug: string;
  description: string;
  isDefault: boolean;
  createdAt: string;
}

export interface InventoryItem {
  id: string;
  tenantId: string;
  categoryId: string;
  sku: string;
  name: string;
  brand: string;
  unitCostPrice: number;
  /** Optional target/suggested sale price. Null or undefined requires manual entry at dispatch. */
  targetSalePrice?: number | null;
  qtyOnHand: number;
  reorderLevel: number;
  supplierRef: string;
  isDeleted?: boolean;
  deletedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SupplierAccount {
  id: string;
  tenantId: string;
  supplierName: string;
  supplierNameLower: string;
  oldBalance: number;
  lastBillAmount: number;
  runningBalance: number;
  billDate?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScannedBillItem {
  id: string;
  itemName: string;
  skuOrModel: string;
  category: string;
  quantity: number;
  unitCost: number;
  lineTotal: number;
}

export interface ScannedBillPayload {
  supplierName: string;
  billDate: string;
  items: ScannedBillItem[];
  billTotal: number;
}

export type LedgerEntryType =
  | "OPENING_STOCK"
  | "STOCK_IN"
  | "SALE_DISPATCH"
  | "WEEKLY_SETTLEMENT"
  | "STOCK_ADJUSTMENT"
  | "SUPPLIER_BALANCE";

export interface LedgerEntry {
  id: string;
  tenantId: string;
  type: LedgerEntryType;
  itemId?: string;
  itemSku?: string;
  itemName?: string;
  itemBrand?: string;
  /** Optional customer (on SALE_DISPATCH) or recipient/supplier party. */
  partyName?: string;
  quantity?: number;
  unitCostPrice?: number;
  unitSalePrice?: number;
  /** Change to total inventory asset value (at cost price). Negative on sales. */
  inventoryCostDelta: number;
  /** Change to running receivable balance (at sale price). Positive on sales, negative on settlements. */
  receivableDelta: number;
  /** Snapshot of total inventory asset value (at cost) immediately after this entry. */
  inventoryCostBalanceAfter: number;
  /** Snapshot of running receivable balance immediately after this entry. */
  receivableBalanceAfter: number;
  reference: string;
  notes: string;
  /** Optional invoice/bill date (YYYY-MM-DD) for supplier bills and balance updates. */
  billDate?: string;
  /** Optional batch id grouping items from a single bill commit. */
  billBatchId?: string;
  createdByUserId: string;
  createdAt: string;
}

export type CashFlowPeriodType = "weekly" | "monthly" | "custom";

export type QuickCommandIntent =
  | "SALE_DISPATCH"
  | "SUPPLIER_PAYMENT"
  | "SHOP_EXPENSE";

export type ExpenseCategory =
  | "Tea & Food"
  | "Electricity & Bills"
  | "Shop Rent"
  | "Transport & Delivery"
  | "Staff & Mazdoori"
  | "Maintenance"
  | "Other";

export type ExpensePaymentMode = "Cash" | "Online";

export type ExpenseSource = "Manual" | "AI Command" | "AI Slip Scanner";

export type SupplierPaymentMode = "Cash" | "Bank / Online";

export type WeeklyCycleStatus = "active" | "archived";

export interface WeeklyCycle {
  id: string;
  tenantId: string;
  label: string;
  startDate: string;
  endDate: string;
  status: WeeklyCycleStatus;
  archivedAt?: string;
  archivedByUserId?: string;
  createdAt: string;
}

export interface SupplierPaymentEntry {
  id: string;
  tenantId: string;
  /** Optional linked supplier account ID when paid to a tracked supplier profile. */
  supplierId?: string;
  partyName: string;
  amount: number;
  /** Linked supplier's payable balance immediately before this outgoing payment. */
  balanceBefore?: number;
  /** Linked supplier's payable balance immediately after subtracting this payment. */
  balanceAfter?: number;
  paymentDate: string;
  paymentMode: SupplierPaymentMode;
  notes?: string;
  weekCycleId: string;
  archived: boolean;
  createdByUserId: string;
  createdAt: string;
}

export interface SupplierPaymentPdfRow {
  date: string;
  partyName: string;
  paymentMode: SupplierPaymentMode;
  notes: string;
  amount: number;
}

export interface SupplierPaymentPdfReportData {
  shopName: string;
  currency: string;
  periodLabel: string;
  printDate: string;
  partyFilterLabel: string;
  cycleStatus: "active" | "archived" | "custom";
  rows: SupplierPaymentPdfRow[];
  totalAmountPaid: number;
}

export interface StockOnlyPdfRow {
  sno: number;
  name: string;
  brandAndCategory: string;
  sku: string;
  qtyOnHand: number;
}

export interface StockOnlyPdfReportData {
  shopName: string;
  printDate: string;
  filterLabel: string;
  rows: StockOnlyPdfRow[];
  totalUniqueItems: number;
  totalUnitsInStock: number;
}

export interface ShopExpense {
  id: string;
  tenantId: string;
  title: string;
  category: ExpenseCategory;
  amount: number;
  expenseDate: string;
  paymentMode: ExpensePaymentMode;
  source: ExpenseSource;
  notes?: string;
  createdByUserId: string;
  createdAt: string;
}

export interface ScannedExpenseSlipItem {
  id: string;
  description: string;
  category: ExpenseCategory;
  amount: number;
}

export interface ScannedExpenseSlipPayload {
  vendorOrTitle: string;
  category: ExpenseCategory;
  expenseDate: string;
  items: ScannedExpenseSlipItem[];
  totalAmount: number;
  paymentMode: ExpensePaymentMode;
  notes: string;
}

export interface QuickCommandResult {
  intent: QuickCommandIntent;
  matchedItemId: string | null;
  brandOrName: string;
  category: string;
  itemTypeOrModel: string;
  quantity: number;
  unitPrice: number;
  totalAmount: number;
  partyName: string;
  notes: string;
  warning: string | null;
  expenseDate?: string;
  paymentMode?: ExpensePaymentMode;
}

export type SaleItemConfidence = "high" | "medium" | "low";

export interface ScannedSaleBillItem {
  id: string;
  matchedItemId: string | null;
  rawItemName: string;
  brandOrName: string;
  modelOrType: string;
  quantity: number;
  saleUnitPrice: number;
  lineTotal: number;
  /** Literal line total extracted by OCR prior to independent Qty × Unit Price recalculation. */
  ocrLineTotal?: number;
  /** True when OCR line total disagreed with Qty × Unit Price or unit price needs manual verification. */
  mathMismatch?: boolean;
  confidence: SaleItemConfidence;
}

export interface ScannedSaleBillPayload {
  customerName: string;
  customerPhone: string;
  invoiceNumber: string;
  billDate: string;
  items: ScannedSaleBillItem[];
  grandTotal: number;
  /** Literal grand total printed on the physical invoice prior to itemized sum verification. */
  ocrGrandTotal?: number | null;
  hasMathMismatch?: boolean;
  mathWarnings?: string[];
  amountPaid: number;
  notes: string;
}

export interface CashFlowLedgerRow {
  date: string;
  thisWeekAmount: number;
  amountPaid: number;
  totalAmount: number;
  remainingBalance: number;
  description: string;
  sourceType: "bill" | "payment";
  paymentMethod?: string;
  reference?: string;
}

export interface WeeklyCashFlowReportData {
  tenantId: string;
  shopName: string;
  currency: string;
  supplierId: string | "BLANK_MANUAL";
  supplierName: string;
  isBlankManual: boolean;
  periodType: CashFlowPeriodType;
  startDate: string;
  endDate: string;
  periodLabel: string;
  printDate: string;
  openingBalance: number;
  totalWeekBills: number;
  totalAmount: number;
  totalAmountPaid: number;
  finalRemainingBalance: number;
  blankRows: number;
  rows: CashFlowLedgerRow[];
}

export interface WeeklySettlement {
  id: string;
  tenantId: string;
  weekLabel: string;
  recipientName?: string;
  settledAmount: number;
  receivableBefore: number;
  receivableAfter: number;
  settlementMethod: "bank_transfer" | "cash_handover" | "cheque" | "other";
  reference: string;
  notes: string;
  createdByUserId: string;
  createdAt: string;
}

export interface SessionPayload {
  userId: string;
  tenantId: string;
  email: string;
  role: "owner" | "operator";
  exp: number;
}

export type AuditActionType = "EDIT" | "DELETE";

export type WorkspaceResetScope = "stock_only" | "full_reset";

export interface AuthLockoutRecord {
  key: string;
  email: string;
  ip: string;
  failedAttempts: number;
  lockUntil: Date | string | null;
  updatedAt: string;
}

export interface AuthLockoutStatus {
  locked: boolean;
  failedAttempts: number;
  remainingAttempts: number;
  lockUntil: string | null;
  retryAfterSeconds: number;
}

export type AuditTargetType =
  | "sale_dispatch"
  | "ledger_entry"
  | "settlement"
  | "supplier_payment";

export interface AuditLogEntry {
  id: string;
  tenantId: string;
  action: AuditActionType;
  targetType: AuditTargetType;
  targetId: string;
  targetReference?: string;
  summary: string;
  actorUserId: string;
  actorEmail: string;
  actorName: string;
  oldValues: Record<string, unknown>;
  newValues: Record<string, unknown>;
  createdAt: string;
}

export interface TenantOverview {
  tenant: Tenant;
  user: Omit<User, "passwordHash">;
  storageMode: "mongodb" | "fallback";
  metrics: {
    inventoryAssetValue: number;
    runningReceivableBalance: number;
    totalUnitsInStock: number;
    totalSkuCount: number;
    lowStockCount: number;
    dispatchedThisWeekSaleTotal: number;
    dispatchedThisWeekCostTotal: number;
    settledThisWeekTotal: number;
    totalSettledAllTime: number;
    totalSupplierPayable: number;
  };
  categories: Category[];
  items: InventoryItem[];
  suppliers: SupplierAccount[];
  ledger: LedgerEntry[];
  settlements: WeeklySettlement[];
  expenses: ShopExpense[];
  weeklyCycles: WeeklyCycle[];
  supplierPayments: SupplierPaymentEntry[];
  auditLogs?: AuditLogEntry[];
}
