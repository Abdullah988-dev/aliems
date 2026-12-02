import crypto from "crypto";
import {
  computeInventoryAssetValue,
  computeRunningReceivableBalance,
  computeSaleDispatch,
  getCurrentWeekLabel,
} from "@/lib/accounting";
import { hashPassword } from "@/lib/auth";
import { BUSINESS_PRESETS, slugifyCategory } from "@/lib/presets";
import type {
  AuditLogEntry,
  AuthLockoutRecord,
  Category,
  InventoryItem,
  LedgerEntry,
  ShopExpense,
  SupplierAccount,
  SupplierPaymentEntry,
  Tenant,
  User,
  WeeklyCycle,
  WeeklySettlement,
} from "@/types/domain";

export interface SeedDataset {
  tenants: Tenant[];
  users: User[];
  categories: Category[];
  items: InventoryItem[];
  suppliers?: SupplierAccount[];
  ledger: LedgerEntry[];
  settlements: WeeklySettlement[];
  expenses?: ShopExpense[];
  weeklyCycles?: WeeklyCycle[];
  supplierPayments?: SupplierPaymentEntry[];
  auditLogs?: AuditLogEntry[];
  authLockouts?: AuthLockoutRecord[];
}

export const OWNER_DEFAULT_EMAIL = "abdullah@shop.com";
export const OWNER_DEFAULT_PASSWORD =
  process.env.ALIEMS_OWNER_PASSWORD?.trim() || "5888359902";
export const TEST_SANDBOX_TENANT_ID = "tenant_testing_sandbox";
export const TEST_SANDBOX_EMAIL = "test@test.com";
export const TEST_SANDBOX_PASSWORD =
  process.env.ALIEMS_TEST_PASSWORD?.trim() || "test123@";

export function buildDedicatedTestingTenantBundle(): {
  tenant: Tenant;
  user: User;
  categories: Category[];
  items: InventoryItem[];
  ledger: LedgerEntry[];
} {
  const now = new Date();
  const hoursAgo = (h: number) =>
    new Date(now.getTime() - h * 3600 * 1000).toISOString();

  const tenantId = TEST_SANDBOX_TENANT_ID;
  const userId = "user_testing_sandbox_owner";
  const preset = BUSINESS_PRESETS.appliances;

  const tenant: Tenant = {
    id: tenantId,
    businessName: "AliEMS Testing Sandbox",
    businessType: "appliances",
    currency: "PKR",
    skuPrefix: "TST",
    createdAt: hoursAgo(100),
  };

  const user: User = {
    id: userId,
    tenantId,
    fullName: "Testing User",
    email: TEST_SANDBOX_EMAIL,
    passwordHash: hashPassword(TEST_SANDBOX_PASSWORD),
    role: "owner",
    createdAt: hoursAgo(100),
  };

  const categories: Category[] = preset.categories.map((c, idx) => ({
    id: `cat_tst_${idx + 1}`,
    tenantId,
    name: c.name,
    slug: slugifyCategory(c.name),
    description: c.description,
    isDefault: true,
    createdAt: hoursAgo(100),
  }));

  const findCat = (name: string) =>
    categories.find((c) => c.name === name)?.id || categories[0].id;

  const items: InventoryItem[] = preset.starterItems.map((s, idx) => ({
    id: `item_tst_${idx + 1}`,
    tenantId,
    categoryId: findCat(s.categoryName),
    sku: `${tenant.skuPrefix}-${s.skuSuffix}`,
    name: s.name,
    brand: s.brand,
    unitCostPrice: s.unitCostPrice,
    targetSalePrice: s.targetSalePrice ?? null,
    qtyOnHand: s.qtyOnHand,
    reorderLevel: s.reorderLevel,
    supplierRef: s.supplierRef,
    isDeleted: false,
    createdAt: hoursAgo(80),
    updatedAt: hoursAgo(10),
  }));

  const ledger: LedgerEntry[] = [];
  let runningInv = 0;
  for (const it of items) {
    const costVal = it.qtyOnHand * it.unitCostPrice;
    runningInv += costVal;
    ledger.push({
      id: `led_tst_open_${it.id}`,
      tenantId,
      type: "OPENING_STOCK",
      itemId: it.id,
      itemSku: it.sku,
      itemName: it.name,
      itemBrand: it.brand,
      quantity: it.qtyOnHand,
      unitCostPrice: it.unitCostPrice,
      inventoryCostDelta: costVal,
      receivableDelta: 0,
      inventoryCostBalanceAfter: runningInv,
      receivableBalanceAfter: 0,
      reference: `INIT-${it.sku}`,
      notes: "Testing sandbox opening stock batch",
      createdByUserId: userId,
      createdAt: hoursAgo(60),
    });
  }

  return { tenant, user, categories, items, ledger };
}

export function buildDemoSeedDataset(): SeedDataset {
  const now = new Date();
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600 * 1000).toISOString();

  const ownerPasswordHash = hashPassword(OWNER_DEFAULT_PASSWORD);

  // Tenant 1: Owner Business Workspace (Abdullah)
  const t1Id = "tenant_alnoor_appliances";
  const u1Id = "user_alnoor_owner";
  const t1Preset = BUSINESS_PRESETS.appliances;

  const t1: Tenant = {
    id: t1Id,
    businessName: "Al-Noor Appliances",
    businessType: "appliances",
    currency: "PKR",
    skuPrefix: "APP",
    createdAt: hoursAgo(120),
  };

  const u1: User = {
    id: u1Id,
    tenantId: t1Id,
    fullName: "Abdullah",
    email: OWNER_DEFAULT_EMAIL,
    passwordHash: ownerPasswordHash,
    role: "owner",
    createdAt: hoursAgo(120),
  };

  const t1Categories: Category[] = t1Preset.categories.map((c, idx) => ({
    id: `cat_t1_${idx + 1}`,
    tenantId: t1Id,
    name: c.name,
    slug: slugifyCategory(c.name),
    description: c.description,
    isDefault: true,
    createdAt: hoursAgo(120),
  }));

  const findT1Cat = (name: string) =>
    t1Categories.find((c) => c.name === name)?.id || t1Categories[0].id;

  const t1Items: InventoryItem[] = t1Preset.starterItems.map((s, idx) => ({
    id: `item_t1_${idx + 1}`,
    tenantId: t1Id,
    categoryId: findT1Cat(s.categoryName),
    sku: `${t1.skuPrefix}-${s.skuSuffix}`,
    name: s.name,
    brand: s.brand,
    unitCostPrice: s.unitCostPrice,
    targetSalePrice: s.targetSalePrice ?? null,
    qtyOnHand: s.qtyOnHand,
    reorderLevel: s.reorderLevel,
    supplierRef: s.supplierRef,
    isDeleted: false,
    createdAt: hoursAgo(96),
    updatedAt: hoursAgo(12),
  }));

  const t1Ledger: LedgerEntry[] = [];
  const t1Settlements: WeeklySettlement[] = [];

  const initialT1Items = t1Items.map((it) => {
    if (it.id === "item_t1_1") return { ...it, qtyOnHand: it.qtyOnHand + 2 };
    if (it.id === "item_t1_2") return { ...it, qtyOnHand: it.qtyOnHand + 3 };
    return { ...it };
  });

  let runningInv = 0;
  for (const it of initialT1Items) {
    const costVal = it.qtyOnHand * it.unitCostPrice;
    runningInv += costVal;
    t1Ledger.push({
      id: `led_t1_open_${it.id}`,
      tenantId: t1Id,
      type: "OPENING_STOCK",
      itemId: it.id,
      itemSku: it.sku,
      itemName: it.name,
      itemBrand: it.brand,
      quantity: it.qtyOnHand,
      unitCostPrice: it.unitCostPrice,
      inventoryCostDelta: costVal,
      receivableDelta: 0,
      inventoryCostBalanceAfter: runningInv,
      receivableBalanceAfter: 0,
      reference: `INIT-${it.sku}`,
      notes: "Initial stock batch capitalization at cost",
      createdByUserId: u1Id,
      createdAt: hoursAgo(72),
    });
  }

  let runningRec = 0;
  const washerItem = initialT1Items[0];
  const washerSalePrice = washerItem.targetSalePrice ?? 36500;
  const sale1 = computeSaleDispatch({
    item: washerItem,
    quantity: 2,
    unitSalePrice: washerSalePrice,
    currentInventoryAssetValue: runningInv,
    currentRunningReceivableBalance: runningRec,
  });
  runningInv = sale1.newInventoryAssetValue;
  runningRec = sale1.newRunningReceivableBalance;
  t1Ledger.push({
    id: "led_t1_sale_1",
    tenantId: t1Id,
    type: "SALE_DISPATCH",
    itemId: washerItem.id,
    itemSku: washerItem.sku,
    itemName: washerItem.name,
    itemBrand: washerItem.brand,
    partyName: "Gulberg Electronics",
    quantity: 2,
    unitCostPrice: washerItem.unitCostPrice,
    unitSalePrice: washerSalePrice,
    inventoryCostDelta: -sale1.costDeduction,
    receivableDelta: sale1.receivableAddition,
    inventoryCostBalanceAfter: runningInv,
    receivableBalanceAfter: runningRec,
    reference: "DSP-1041",
    notes: "Counter dispatch to Gulberg dealer",
    createdByUserId: u1Id,
    createdAt: hoursAgo(20),
  });

  const fanItem = initialT1Items[1];
  const fanSalePrice = fanItem.targetSalePrice ?? 8200;
  const sale2 = computeSaleDispatch({
    item: fanItem,
    quantity: 3,
    unitSalePrice: fanSalePrice,
    currentInventoryAssetValue: runningInv,
    currentRunningReceivableBalance: runningRec,
  });
  runningInv = sale2.newInventoryAssetValue;
  runningRec = sale2.newRunningReceivableBalance;
  t1Ledger.push({
    id: "led_t1_sale_2",
    tenantId: t1Id,
    type: "SALE_DISPATCH",
    itemId: fanItem.id,
    itemSku: fanItem.sku,
    itemName: fanItem.name,
    itemBrand: fanItem.brand,
    partyName: "Kamran Brothers",
    quantity: 3,
    unitCostPrice: fanItem.unitCostPrice,
    unitSalePrice: fanSalePrice,
    inventoryCostDelta: -sale2.costDeduction,
    receivableDelta: sale2.receivableAddition,
    inventoryCostBalanceAfter: runningInv,
    receivableBalanceAfter: runningRec,
    reference: "DSP-1042",
    notes: "Walk-in trade pickup",
    createdByUserId: u1Id,
    createdAt: hoursAgo(6),
  });

  const settledAmt = 40000;
  const recBefore = runningRec;
  runningRec -= settledAmt;
  t1Settlements.push({
    id: "set_t1_1",
    tenantId: t1Id,
    weekLabel: getCurrentWeekLabel(now),
    recipientName: "Main Treasury Desk",
    settledAmount: settledAmt,
    receivableBefore: recBefore,
    receivableAfter: runningRec,
    settlementMethod: "bank_transfer",
    reference: "STL-WK-01",
    notes: "Mid-week clearing transfer",
    createdByUserId: u1Id,
    createdAt: hoursAgo(3),
  });
  t1Ledger.push({
    id: "led_t1_stl_1",
    tenantId: t1Id,
    type: "WEEKLY_SETTLEMENT",
    partyName: "Main Treasury Desk",
    inventoryCostDelta: 0,
    receivableDelta: -settledAmt,
    inventoryCostBalanceAfter: runningInv,
    receivableBalanceAfter: runningRec,
    reference: "STL-WK-01",
    notes: `Weekly settlement (${getCurrentWeekLabel(now)}) via bank transfer`,
    createdByUserId: u1Id,
    createdAt: hoursAgo(3),
  });

  // Tenant 2: Isolated Testing Sandbox Account (test@test.com)
  const testingBundle = buildDedicatedTestingTenantBundle();

  void computeInventoryAssetValue;
  void computeRunningReceivableBalance;
  void crypto;

  return {
    tenants: [t1, testingBundle.tenant],
    users: [u1, testingBundle.user],
    categories: [...t1Categories, ...testingBundle.categories],
    items: [...t1Items, ...testingBundle.items],
    suppliers: [],
    ledger: [...t1Ledger, ...testingBundle.ledger],
    settlements: t1Settlements,
  };
}
