import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { POST as loginPost } from "@/app/api/auth/login/route";
import { POST as registerPost } from "@/app/api/auth/register/route";
import { POST as workspaceResetPost } from "@/app/api/workspace/reset/route";
import { normalizeStockMatchKey, parseOptionalPrice } from "@/lib/accounting";
import {
  callGeminiWithRetry,
  getGeminiModelPriorityList,
  parseUploadedBillDocument,
} from "@/lib/ai/gemini-client";
import { requireRole } from "@/lib/api-helpers";
import { hashPassword, signSessionToken, verifyAccountPassword, verifyPassword, verifySessionToken } from "@/lib/auth";
import { verifySessionTokenEdge } from "@/lib/auth-edge";
import { buildSampleScannedBill, computeUpdatedSupplierBalance } from "@/lib/bill-helpers";
import { buildWeeklyCashFlowReport } from "@/lib/cashflow-ledger";
import { MemoryJsonAdapter } from "@/lib/db/memory-json-adapter";
import { claimIdempotencyGuard } from "@/lib/idempotency";
import {
  computeCashBalanceSummary,
  normalizeExpenseSlipPayload,
} from "@/lib/expense-helpers";
import { buildStockOnlyPdfDoc } from "@/lib/pdf/stock-only-pdf";
import { buildSupplierPaymentPdfDoc } from "@/lib/pdf/supplier-payment-pdf";
import { buildWeeklyCashFlowPdfDoc } from "@/lib/pdf/weekly-cashflow-ledger";
import { buildStockOnlyReportData } from "@/lib/stock-pdf-helpers";
import { buildSupplierPaymentReport } from "@/lib/supplier-payment-helpers";
import { formatCountdownMmSs } from "@/lib/use-lockout-countdown";
import {
  computeQuickSalePreview,
  findBestInventoryMatch,
  normalizeQuickCommandResult,
} from "@/lib/quick-command-helpers";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  normalizeScannedSaleBillPayload,
  validateSaleBillCommit,
} from "@/lib/sale-bill-helpers";
import {
  isValidMongoOrAppId,
  sanitizePlainText,
  stripMongoOperators,
} from "@/lib/sanitize";
import { middleware } from "@/middleware";
import {
  archiveWeekCycleSchema,
  cashFlowReportSchema,
  commitSaleBillSchema,
  createItemSchema,
  createSupplierPaymentSchema,
  deleteCategorySchema,
  editLedgerEntrySchema,
  editSettlementSchema,
  loginSchema,
  quickCommandSchema,
  saleDispatchSchema,
  updateSupplierPaymentSchema,
  workspaceResetSchema,
} from "@/lib/validation";

const mockCookieJar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = mockCookieJar.get(name);
      return value !== undefined ? { name, value } : undefined;
    },
    set: (name: string, value: string, opts?: { maxAge?: number }) => {
      if (opts?.maxAge === 0 || value === "") {
        mockCookieJar.delete(name);
      } else {
        mockCookieJar.set(name, value);
      }
    },
  }),
}));

describe("AliEMS Multi-Tenant Isolation, Onboarding, CRUD & Accounting", () => {
  it("provisions dynamic categories based on business type and isolates tenant partitions", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    const regA = await db.registerTenant({
      businessName: "Prime Cool Appliances",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Ahmed Khan",
      email: "ahmed@primecool.test",
      passwordHash: hashPassword("secret123"),
      includeStarterStock: false,
    });

    const regB = await db.registerTenant({
      businessName: "Volt Solar & Tools",
      businessType: "custom",
      customBusinessLabel: "Solar & Hardware",
      customCategories: ["Solar Inverters", "DC Breakers"],
      currency: "PKR",
      fullName: "Zainab Ali",
      email: "zainab@voltsolar.test",
      passwordHash: hashPassword("secret456"),
      includeStarterStock: false,
    });

    const overviewA = await db.getTenantOverview(regA.tenant.id, regA.user.id);
    const overviewB = await db.getTenantOverview(regB.tenant.id, regB.user.id);

    expect(overviewA).not.toBeNull();
    expect(overviewB).not.toBeNull();

    const catNamesA = overviewA!.categories.map((c) => c.name);
    expect(catNamesA).toContain("Washing Machines");
    expect(catNamesA).toContain("Fans & Air Cooling");

    const catNamesB = overviewB!.categories.map((c) => c.name);
    expect(catNamesB).toEqual(["DC Breakers", "Solar Inverters"]);

    const washerCat = overviewA!.categories.find((c) => c.name === "Washing Machines")!;
    const createdA = await db.createInventoryItem({
      tenantId: regA.tenant.id,
      userId: regA.user.id,
      categoryId: washerCat.id,
      sku: "APP-WM-900",
      name: "Heavy Twin Tub 12kg",
      brand: "Dawlance",
      unitCostPrice: 30000,
      targetSalePrice: null,
      qtyOnHand: 5,
      reorderLevel: 2,
    });

    expect(createdA.item.targetSalePrice).toBeNull();
    expect(createdA.ledgerEntry?.itemBrand).toBe("Dawlance");

    // Cross-tenant isolation: Tenant B cannot sell, restock, edit, or delete Tenant A's item
    await expect(
      db.recordSaleDispatch({
        tenantId: regB.tenant.id,
        userId: regB.user.id,
        itemId: createdA.item.id,
        quantity: 1,
        unitSalePrice: 36500,
      }),
    ).rejects.toThrow(/not found/i);

    await expect(
      db.updateInventoryItem({
        tenantId: regB.tenant.id,
        userId: regB.user.id,
        itemId: createdA.item.id,
        name: "Tampered",
      }),
    ).rejects.toThrow(/not found/i);

    await expect(
      db.deleteInventoryItem(regB.tenant.id, regB.user.id, createdA.item.id),
    ).rejects.toThrow(/not found/i);

    const afterB = await db.getTenantOverview(regB.tenant.id, regB.user.id);
    expect(afterB!.items).toHaveLength(0);
    expect(afterB!.metrics.inventoryAssetValue).toBe(0);
    expect(afterB!.metrics.runningReceivableBalance).toBe(0);
  });

  it("supports optional targetSalePrice, SKU edits with cost revaluation, and soft-delete preserving ledger history", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    expect(parseOptionalPrice(null)).toBeNull();
    expect(parseOptionalPrice(undefined)).toBeNull();
    expect(parseOptionalPrice("")).toBeNull();
    expect(parseOptionalPrice("   ")).toBeNull();
    expect(parseOptionalPrice("4250.5")).toBe(4250.5);

    const reg = await db.registerTenant({
      businessName: "Metro Electronics",
      businessType: "electronics",
      currency: "PKR",
      fullName: "Bilal Ahmed",
      email: "bilal@metroelec.test",
      passwordHash: hashPassword("pass1234"),
      includeStarterStock: false,
    });

    const ov0 = await db.getTenantOverview(reg.tenant.id, reg.user.id);
    const catId = ov0!.categories[0].id;

    // 1. Item without ledger history (qty = 0) -> hard delete
    const unused = await db.createInventoryItem({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      categoryId: catId,
      sku: "ELC-TMP-01",
      name: "Draft Cable",
      brand: "Belkin",
      unitCostPrice: 500,
      targetSalePrice: null,
      qtyOnHand: 0,
      reorderLevel: 1,
    });
    expect(unused.ledgerEntry).toBeNull();
    const hardDel = await db.deleteInventoryItem(
      reg.tenant.id,
      reg.user.id,
      unused.item.id,
    );
    expect(hardDel.mode).toBe("hard");

    // 2. Item with stock & sales -> edit + soft delete
    const created = await db.createInventoryItem({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      categoryId: catId,
      sku: "ELC-TV-75",
      name: "75-Inch QLED Panel",
      brand: "TCL",
      unitCostPrice: 100000,
      targetSalePrice: null,
      qtyOnHand: 4,
      reorderLevel: 1,
    });

    // Dispatch 1 unit manually priced at 118,000
    await db.recordSaleDispatch({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      itemId: created.item.id,
      quantity: 1,
      unitSalePrice: 118000,
    });

    // Edit SKU name, brand, targetSalePrice, and cost (3 units remaining: +5,000 each = +15,000 revaluation)
    const edited = await db.updateInventoryItem({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      itemId: created.item.id,
      name: "75-Inch MiniLED Panel",
      brand: "Hisense",
      targetSalePrice: 125000,
      unitCostPrice: 105000,
    });

    expect(edited.item.name).toBe("75-Inch MiniLED Panel");
    expect(edited.item.brand).toBe("Hisense");
    expect(edited.item.targetSalePrice).toBe(125000);
    expect(edited.ledgerEntry?.inventoryCostDelta).toBe(15000);

    const ovAfterEdit = await db.getTenantOverview(reg.tenant.id, reg.user.id);
    expect(ovAfterEdit!.metrics.inventoryAssetValue).toBe(315000); // 3 * 105,000
    expect(ovAfterEdit!.metrics.runningReceivableBalance).toBe(118000);

    // Clear targetSalePrice back to null & update qtyOnHand directly
    const clearedPrice = await db.updateInventoryItem({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      itemId: created.item.id,
      targetSalePrice: null,
      qtyOnHand: 5,
    });
    expect(clearedPrice.item.targetSalePrice).toBeNull();
    expect(clearedPrice.item.qtyOnHand).toBe(5);
    expect(clearedPrice.ledgerEntry?.inventoryCostDelta).toBe(210000); // +2 units * 105,000

    // Auto-generated unique SKUs when blank or prefix-only (e.g. "ELC-")
    const auto1 = await db.createInventoryItem({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      categoryId: catId,
      sku: "ELC-",
      name: "Auto SKU One",
      brand: "Sony",
      unitCostPrice: 1000,
      targetSalePrice: null,
      qtyOnHand: 1,
      reorderLevel: 1,
    });
    const auto2 = await db.createInventoryItem({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      categoryId: catId,
      sku: "ELC-",
      name: "Auto SKU Two",
      brand: "Sony",
      unitCostPrice: 1000,
      targetSalePrice: null,
      qtyOnHand: 1,
      reorderLevel: 1,
    });
    expect(auto1.item.sku).toBe("ELC-101");
    expect(auto2.item.sku).toBe("ELC-102");

    // Soft-delete item -> active items lose created.item, remaining 525,000 written off, past ledger preserved
    const softDel = await db.deleteInventoryItem(
      reg.tenant.id,
      reg.user.id,
      created.item.id,
    );
    expect(softDel.mode).toBe("soft");

    const ovAfterDelete = await db.getTenantOverview(reg.tenant.id, reg.user.id);
    expect(ovAfterDelete!.items).toHaveLength(2);
    expect(ovAfterDelete!.metrics.inventoryAssetValue).toBe(2000);
    expect(ovAfterDelete!.metrics.runningReceivableBalance).toBe(118000);
    expect(ovAfterDelete!.ledger.length).toBeGreaterThanOrEqual(7);
  });

  it("enforces cost-only inventory deduction and sale-price receivable routing", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    const reg = await db.registerTenant({
      businessName: "City Electronics",
      businessType: "electronics",
      currency: "PKR",
      fullName: "Usman Tariq",
      email: "usman@cityelec.test",
      passwordHash: hashPassword("pass1234"),
      includeStarterStock: false,
    });

    const ov0 = await db.getTenantOverview(reg.tenant.id, reg.user.id);
    const catId = ov0!.categories[0].id;

    const { item } = await db.createInventoryItem({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      categoryId: catId,
      sku: "ELC-TV-55",
      name: "55-Inch UHD Panel",
      brand: "TCL",
      unitCostPrice: 30000,
      targetSalePrice: 36500,
      qtyOnHand: 5,
      reorderLevel: 1,
    });

    const ov1 = await db.getTenantOverview(reg.tenant.id, reg.user.id);
    expect(ov1!.metrics.inventoryAssetValue).toBe(150000);
    expect(ov1!.metrics.runningReceivableBalance).toBe(0);

    const sale = await db.recordSaleDispatch({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      itemId: item.id,
      quantity: 2,
      unitSalePrice: 36500,
      customerName: "Saeed Electronics",
      reference: "DSP-TEST-1",
    });

    expect(sale.item.qtyOnHand).toBe(3);
    expect(sale.ledgerEntry.itemBrand).toBe("TCL");
    expect(sale.ledgerEntry.partyName).toBe("Saeed Electronics");
    expect(sale.ledgerEntry.inventoryCostDelta).toBe(-60000);
    expect(sale.ledgerEntry.receivableDelta).toBe(73000);
    expect(sale.ledgerEntry.inventoryCostBalanceAfter).toBe(90000);
    expect(sale.ledgerEntry.receivableBalanceAfter).toBe(73000);

    const stl = await db.recordWeeklySettlement({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      settledAmount: 50000,
      recipientName: "Head Office Cash Desk",
      settlementMethod: "bank_transfer",
      reference: "STL-TEST-1",
    });

    expect(stl.settlement.recipientName).toBe("Head Office Cash Desk");
    expect(stl.settlement.receivableBefore).toBe(73000);
    expect(stl.settlement.settledAmount).toBe(50000);
    expect(stl.settlement.receivableAfter).toBe(23000);
    expect(stl.ledgerEntry.partyName).toBe("Head Office Cash Desk");
    const ov2 = await db.getTenantOverview(reg.tenant.id, reg.user.id);
    expect(ov2!.metrics.inventoryAssetValue).toBe(90000);
    expect(ov2!.metrics.runningReceivableBalance).toBe(23000);

    await db.restockInventoryItem({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      itemId: item.id,
      addedQty: 3,
      unitCostPrice: 32000,
    });

    const ov3 = await db.getTenantOverview(reg.tenant.id, reg.user.id);
    expect(ov3!.metrics.totalUnitsInStock).toBe(6);
    expect(ov3!.metrics.inventoryAssetValue).toBe(186000);
    expect(ov3!.metrics.runningReceivableBalance).toBe(23000);
  });

  it("verifies password hashing and HMAC session tokens", () => {
    const hash = hashPassword("strong-pass-99");
    expect(verifyPassword("strong-pass-99", hash)).toBe(true);
    expect(verifyPassword("wrong-pass", hash)).toBe(false);

    const token = signSessionToken({
      userId: "usr_1",
      tenantId: "ten_1",
      email: "test@aliems.local",
    });
    const decoded = verifySessionToken(token);
    expect(decoded?.tenantId).toBe("ten_1");
    expect(decoded?.userId).toBe("usr_1");

    const tampered = `${token.slice(0, -2)}xx`;
    expect(verifySessionToken(tampered)).toBeNull();
  });

  it("persists scanned bills with smart SKU upsert, auto-categories, and supplier old balances per tenant", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    const regA = await db.registerTenant({
      businessName: "Sunrise Electric",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Bilal Khan",
      email: "bilal@sunrise.test",
      passwordHash: hashPassword("pass1234"),
      includeStarterStock: false,
    });

    const regB = await db.registerTenant({
      businessName: "Other Shop",
      businessType: "mobile",
      currency: "PKR",
      fullName: "Sara Ali",
      email: "sara@other.test",
      passwordHash: hashPassword("pass1234"),
      includeStarterStock: false,
    });

    const ov0 = await db.getTenantOverview(regA.tenant.id, regA.user.id);
    const fanCat = ov0!.categories.find((c) => c.name === "Fans & Air Cooling")!;

    // Pre-existing SKU that matches PAK-CF-56 from sample bill
    await db.createInventoryItem({
      tenantId: regA.tenant.id,
      userId: regA.user.id,
      categoryId: fanCat.id,
      sku: "PAK-CF-56",
      name: "Inverter Ceiling Fan 56-Inch",
      brand: "Pak Fan",
      unitCostPrice: 6500,
      targetSalePrice: 8200,
      qtyOnHand: 4,
      reorderLevel: 2,
    });

    const sampleBill = buildSampleScannedBill();
    expect(sampleBill.billTotal).toBe(128100);
    expect(computeUpdatedSupplierBalance(50000, 128100)).toBe(178100);

    // Commit bill: 1 existing SKU updated (4 + 6 = 10 @ 6750), 2 new SKUs created
    const res = await db.commitScannedBill({
      tenantId: regA.tenant.id,
      userId: regA.user.id,
      supplierName: sampleBill.supplierName,
      billDate: sampleBill.billDate,
      oldBalance: 50000,
      items: sampleBill.items,
    });

    expect(res.updatedCount).toBe(1);
    expect(res.addedCount).toBe(2);
    expect(res.billTotal).toBe(128100);
    expect(res.supplier?.oldBalance).toBe(50000);
    expect(res.supplier?.runningBalance).toBe(178100);

    const ov1 = await db.getTenantOverview(regA.tenant.id, regA.user.id);
    const updatedFan = ov1!.items.find((i) => i.sku === "PAK-CF-56")!;
    expect(updatedFan.qtyOnHand).toBe(10);
    expect(updatedFan.unitCostPrice).toBe(6750);

    // Inventory Asset Value: 10*6750 (67500) + 2*31200 (62400) + 3*8400 (25200) = 155100
    expect(ov1!.metrics.inventoryAssetValue).toBe(155100);
    expect(ov1!.metrics.totalSupplierPayable).toBe(178100);
    expect(ov1!.suppliers).toHaveLength(1);

    // Upsert another supplier balance directly
    await db.upsertSupplierBalance({
      tenantId: regA.tenant.id,
      userId: regA.user.id,
      supplierName: "Karachi Cables Depot",
      oldBalance: 22500,
      currentBillAmount: 14500,
    });

    const ov2 = await db.getTenantOverview(regA.tenant.id, regA.user.id);
    expect(ov2!.suppliers).toHaveLength(2);
    expect(ov2!.metrics.totalSupplierPayable).toBe(215100);

    // Tenant B remains completely isolated
    const ovB = await db.getTenantOverview(regB.tenant.id, regB.user.id);
    expect(ovB!.items).toHaveLength(0);
    expect(ovB!.suppliers).toHaveLength(0);
    expect(ovB!.metrics.totalSupplierPayable).toBe(0);
  });

  it("computes continuous carry-forward opening balances and builds multi-page A4 Weekly Cash Flow PDFs", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    const reg = await db.registerTenant({
      businessName: "Ali Electronic",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Ali Owner",
      email: "owner@alielectronic.test",
      passwordHash: hashPassword("pass1234"),
      includeStarterStock: false,
    });

    const ov0 = await db.getTenantOverview(reg.tenant.id, reg.user.id);
    const catId = ov0!.categories[0].id;

    // Seed an item + sale so settlements can also be recorded
    const stockItem = await db.createInventoryItem({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      categoryId: catId,
      sku: "AE-REF-1",
      name: "Inverter Fridge",
      brand: "Dawlance",
      unitCostPrice: 80000,
      targetSalePrice: 120000,
      qtyOnHand: 3,
      reorderLevel: 1,
    });

    await db.recordSaleDispatch({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      itemId: stockItem.item.id,
      quantity: 2,
      unitSalePrice: 120000,
    });

    // Week 1 bill (2026-11-18): Initial old balance 150,000 + Bill 45,000 = 195,000
    const bill1 = await db.commitScannedBill({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      supplierName: "Umar Farooq Traders",
      billDate: "2026-11-18",
      oldBalance: 150000,
      items: [
        {
          itemName: "LED Panel 24W",
          skuOrModel: "AE-LED-24",
          category: "Lighting",
          quantity: 15,
          unitCost: 3000,
        },
      ],
    });

    // Week 2 bill (2026-11-24): Bill 25,000
    await db.commitScannedBill({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      supplierName: "Umar Farooq Traders",
      billDate: "2026-11-24",
      oldBalance: 195000,
      items: [
        {
          itemName: "Stabilizer 3000VA",
          skuOrModel: "AE-STB-3K",
          category: "Power",
          quantity: 5,
          unitCost: 5000,
        },
      ],
    });

    // Payment in Week 2 (2026-11-25) via settlement matching supplier recipientName
    const stl = await db.recordWeeklySettlement({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      settledAmount: 30000,
      recipientName: "Umar Farooq Traders",
      settlementMethod: "bank_transfer",
      notes: "Cash / bank transfer to Umar Farooq Traders",
    });

    const ov1 = await db.getTenantOverview(reg.tenant.id, reg.user.id);
    const paymentDate = stl.settlement.createdAt.slice(0, 10);

    // Report 1: Week 1 (2026-11-16..2026-11-22) -> Opening Balance = 150,000, Bill1 = 45,000
    const reportW1 = buildWeeklyCashFlowReport({
      tenant: ov1!.tenant,
      suppliers: ov1!.suppliers,
      items: ov1!.items,
      ledger: ov1!.ledger,
      settlements: ov1!.settlements,
      supplierSelector: bill1.supplier!.id,
      periodType: "weekly",
      startDate: "2026-11-16",
      endDate: "2026-11-22",
      blankRows: 8,
    });

    expect(reportW1.openingBalance).toBe(150000);
    expect(reportW1.rows).toHaveLength(1);
    expect(reportW1.rows[0].thisWeekAmount).toBe(45000);
    expect(reportW1.rows[0].totalAmount).toBe(195000);
    expect(reportW1.rows[0].remainingBalance).toBe(195000);
    expect(reportW1.totalAmount).toBe(195000);
    expect(reportW1.totalAmountPaid).toBe(0);
    expect(reportW1.finalRemainingBalance).toBe(195000);

    // Report 2: Custom period starting 2026-11-23 through paymentDate -> carries forward 195,000!
    const reportW2 = buildWeeklyCashFlowReport({
      tenant: ov1!.tenant,
      suppliers: ov1!.suppliers,
      items: ov1!.items,
      ledger: ov1!.ledger,
      settlements: ov1!.settlements,
      supplierSelector: bill1.supplier!.id,
      periodType: "custom",
      startDate: "2026-11-23",
      endDate: paymentDate >= "2026-11-24" ? paymentDate : "2026-11-30",
      blankRows: 24, // Force multi-page continuation
    });

    expect(reportW2.openingBalance).toBe(195000);
    expect(reportW2.rows).toHaveLength(2);
    expect(reportW2.rows[0].thisWeekAmount).toBe(25000);
    expect(reportW2.rows[0].totalAmount).toBe(220000);
    expect(reportW2.rows[0].remainingBalance).toBe(220000);
    expect(reportW2.rows[1].amountPaid).toBe(30000);
    expect(reportW2.rows[1].totalAmount).toBe(220000);
    expect(reportW2.rows[1].remainingBalance).toBe(190000);
    expect(reportW2.totalAmount).toBe(220000);
    expect(reportW2.totalAmountPaid).toBe(30000);
    expect(reportW2.finalRemainingBalance).toBe(190000);

    // Build A4 vector PDF & verify multi-page layout and strict A4 size
    const pdfDoc = buildWeeklyCashFlowPdfDoc(reportW2);
    expect(pdfDoc.getNumberOfPages()).toBeGreaterThanOrEqual(2);
    expect(Math.round(pdfDoc.internal.pageSize.getWidth())).toBe(210);
    expect(Math.round(pdfDoc.internal.pageSize.getHeight())).toBe(297);

    const rawPdf = pdfDoc.output("arraybuffer");
    const pdfText = Buffer.from(rawPdf).toString("latin1");
    expect(pdfText).toContain("RECEIVABLE LEDGER");
    expect(pdfText).toContain("ALI ELECTRONIC");
    expect(pdfText).toContain("Umar Farooq Traders");
    expect(pdfText).toContain("Current Balance: Rs 190,000");
    expect(pdfText).toContain("Authorized Signature");

    // Report 3: Blank Manual Sheet mode
    const blankReport = buildWeeklyCashFlowReport({
      tenant: ov1!.tenant,
      suppliers: ov1!.suppliers,
      items: ov1!.items,
      ledger: ov1!.ledger,
      settlements: ov1!.settlements,
      supplierSelector: "BLANK_MANUAL",
      periodType: "weekly",
      startDate: "2026-11-23",
      blankRows: 10,
    });
    expect(blankReport.isBlankManual).toBe(true);
    expect(blankReport.rows).toHaveLength(0);
    expect(blankReport.blankRows).toBe(10);
    const blankPdf = buildWeeklyCashFlowPdfDoc(blankReport);
    expect(blankPdf.getNumberOfPages()).toBe(1);
  });
});

describe("Security Hardening: Bcrypt, Edge JWT, RBAC, Zod Validation, XSS & Rate Limiting", () => {
  it(
    "hashes passwords with bcrypt cost >= 12 and verifies tokens cleanly on Node and Edge",
    async () => {
      const hash = hashPassword("StrongPass!2026");
      expect(hash.startsWith("$2a$12$") || hash.startsWith("$2b$12$")).toBe(true);
      expect(verifyPassword("StrongPass!2026", hash)).toBe(true);
      expect(verifyPassword("wrong-pass", hash)).toBe(false);

      const token = signSessionToken({
        userId: "usr_sec_1",
        tenantId: "ten_sec_1",
        email: "owner@aliems.local",
        role: "owner",
      });

      const nodeSession = verifySessionToken(token);
      expect(nodeSession?.userId).toBe("usr_sec_1");
      expect(nodeSession?.role).toBe("owner");

      const edgeSession = await verifySessionTokenEdge(token);
      expect(edgeSession?.tenantId).toBe("ten_sec_1");
      expect(edgeSession?.role).toBe("owner");

      expect(await verifySessionTokenEdge(`${token}tampered`)).toBeNull();
    },
    15000,
  );

  it("enforces strict RBAC for owner-only vs operator roles", () => {
    const operatorDenied = requireRole(
      {
        userId: "u1",
        tenantId: "t1",
        email: "op@aliems.local",
        role: "operator",
        exp: Date.now() + 60_000,
      },
      ["owner"],
    );
    expect(operatorDenied?.status).toBe(403);

    const ownerAllowed = requireRole(
      {
        userId: "u2",
        tenantId: "t1",
        email: "owner@aliems.local",
        role: "owner",
        exp: Date.now() + 60_000,
      },
      ["owner"],
    );
    expect(ownerAllowed).toBeNull();
  });

  it("rejects NoSQL operator payloads and strips XSS HTML tags in Zod schemas", () => {
    const nosqlLogin = loginSchema.safeParse({
      email: { $ne: "" },
      password: { $gt: "" },
    });
    expect(nosqlLogin.success).toBe(false);

    const extraFieldItem = createItemSchema.safeParse({
      name: "LED Panel <script>alert(1)</script>",
      sku: "AE-<b>55</b>",
      categoryId: "cat_1",
      qtyOnHand: 5,
      unitCostPrice: 50000,
      role: "owner",
    });
    expect(extraFieldItem.success).toBe(false);

    const cleanItem = createItemSchema.safeParse({
      name: "Inverter AC <script>alert(1)</script>",
      sku: "AE-18",
      categoryId: "cat_1",
      qtyOnHand: 4,
      unitCostPrice: 110000,
    });
    expect(cleanItem.success).toBe(true);
    if (cleanItem.success) {
      expect(cleanItem.data.name).toBe("Inverter AC alert(1)");
      expect(cleanItem.data.name).not.toContain("<script>");
    }

    const cleanSale = saleDispatchSchema.safeParse({
      itemId: "itm_1",
      quantity: 1,
      unitSalePrice: 125000,
      customerName: "<img src=x onerror=alert(1)>Ali",
    });
    expect(cleanSale.success).toBe(true);
    if (cleanSale.success) {
      expect(cleanSale.data.customerName).toBe("Ali");
    }

    expect(sanitizePlainText("<b>Safe</b> Text\u0000")).toBe("Safe Text");
  });

  it("blocks abusive requests once IP rate limit window is exhausted", () => {
    const key = `test-rl-${Date.now()}`;
    for (let i = 0; i < 5; i++) {
      expect(checkRateLimit({ key, limit: 5, windowMs: 60_000 }).allowed).toBe(true);
    }
    const blocked = checkRateLimit({ key, limit: 5, windowMs: 60_000 });
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("enforces full 128-bit UUID resource IDs, cross-tenant IDOR isolation, and strict JSON report/delete schemas", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    const tA = await db.registerTenant({
      businessName: "Tenant A Corp",
      businessType: "electronics",
      currency: "PKR",
      fullName: "Owner A",
      email: `ownera_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("SecretPass!123"),
      includeStarterStock: true,
    });
    const tB = await db.registerTenant({
      businessName: "Tenant B Corp",
      businessType: "mobile",
      currency: "PKR",
      fullName: "Owner B",
      email: `ownerb_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("SecretPass!456"),
      includeStarterStock: true,
    });

    // Opaque 128-bit UUID resource identifiers (prefix + 32 hex chars)
    expect(tA.tenant.id).toMatch(/^ten_[a-f0-9]{32}$/);
    expect(tA.user.id).toMatch(/^usr_[a-f0-9]{32}$/);

    const overviewB = await db.getTenantOverview(tB.tenant.id, tB.user.id);
    const victimItem = overviewB!.items[0];
    expect(victimItem).toBeDefined();

    // Cross-tenant IDOR attempts from Tenant A against Tenant B's item must fail
    await expect(
      db.updateInventoryItem({
        tenantId: tA.tenant.id,
        userId: tA.user.id,
        itemId: victimItem.id,
        name: "Tampered Cross-Tenant Item",
      }),
    ).rejects.toThrow(/not found/i);

    await expect(
      db.deleteInventoryItem(tA.tenant.id, tA.user.id, victimItem.id),
    ).rejects.toThrow(/not found/i);

    // Body-only schemas reject unexpected query-tampering fields
    expect(deleteCategorySchema.safeParse({ categoryId: "cat_abc123", extra: true }).success).toBe(
      false,
    );
    expect(
      deleteCategorySchema.safeParse({ categoryId: "cat_abc123;DROP TABLE" }).success,
    ).toBe(false);
    expect(deleteCategorySchema.safeParse({ categoryId: "cat_abc123" }).success).toBe(true);

    const parsedReport = cashFlowReportSchema.safeParse({
      supplier: "<b>Umar Traders</b>",
      periodType: "weekly",
      blankRows: 8,
    });
    expect(parsedReport.success).toBe(true);
    if (parsedReport.success) {
      expect(parsedReport.data.supplier).toBe("Umar Traders");
    }
  });

  it("matches Roman Urdu quick sale commands to tenant inventory, blocks foreign IDs, and computes stock/profit preview", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    const tenant = await db.registerTenant({
      businessName: "Pak Cooling Electronics",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Bilal Ahmed",
      email: `bilal_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Pass!2026"),
      includeStarterStock: true,
    });

    const foreignTenant = await db.registerTenant({
      businessName: "Foreign Store",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Other Owner",
      email: `other_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Pass!2026"),
      includeStarterStock: true,
    });

    const ovForeign = await db.getTenantOverview(foreignTenant.tenant.id, foreignTenant.user.id);
    const foreignItemId = ovForeign!.items[0].id;

    let ov = await db.getTenantOverview(tenant.tenant.id, tenant.user.id);
    const fanCategory = ov!.categories.find((c) => /fan/i.test(c.name)) || ov!.categories[0];

    const createdFan = await db.createInventoryItem({
      tenantId: tenant.tenant.id,
      userId: tenant.user.id,
      categoryId: fanCategory.id,
      sku: "RYL-ACDC-56",
      name: "Royal AC/DC Ceiling Fan 56in",
      brand: "Royal",
      unitCostPrice: 7800,
      targetSalePrice: 10000,
      qtyOnHand: 5,
      reorderLevel: 2,
    });

    ov = await db.getTenantOverview(tenant.tenant.id, tenant.user.id);

    // Schema check + XSS strip
    const validCmd = quickCommandSchema.safeParse({
      command: "<b>mene</b> royal fan ac/dc ceiling 10000 ka sell kia ha",
    });
    expect(validCmd.success).toBe(true);
    if (validCmd.success) {
      expect(validCmd.data.command).toBe("mene royal fan ac/dc ceiling 10000 ka sell kia ha");
    }

    // Even if an attacker or model returns a foreign tenant's item ID, normalization rejects it and matches only local catalog
    const normalized = normalizeQuickCommandResult({
      raw: {
        intent: "SALE_DISPATCH",
        matchedItemId: foreignItemId,
        brandOrName: "Royal",
        category: "Ceiling Fan",
        itemTypeOrModel: "AC/DC",
        quantity: 1,
        unitPrice: 10000,
        totalAmount: 10000,
        notes: "Royal Ceiling Fan (AC/DC) - 1 pc @ Rs. 10,000",
      },
      rawCommand: "mene royal fan ac/dc ceiling 10000 ka sell kia ha",
      items: ov!.items,
      categories: ov!.categories,
      suppliers: ov!.suppliers,
    });

    expect(normalized.matchedItemId).toBe(createdFan.item.id);
    expect(normalized.matchedItemId).not.toBe(foreignItemId);
    expect(normalized.warning).toBeNull();

    const previewStats = computeQuickSalePreview({
      item: createdFan.item,
      quantity: 2,
      unitPrice: 10000,
    });
    expect(previewStats.availableQty).toBe(5);
    expect(previewStats.remainingQty).toBe(3);
    expect(previewStats.insufficientStock).toBe(false);
    expect(previewStats.totalAmount).toBe(20000);
    expect(previewStats.estimatedProfit).toBe(4400);

    const overQtyStats = computeQuickSalePreview({
      item: createdFan.item,
      quantity: 8,
      unitPrice: 10000,
    });
    expect(overQtyStats.insufficientStock).toBe(true);

    const fuzzy = findBestInventoryMatch(ov!.items, ov!.categories, ["royal", "ac/dc", "fan"]);
    expect(fuzzy?.id).toBe(createdFan.item.id);
  });

  it("uses Gemini 3.x fallback priority list, skips 404 models immediately, and retries up to 5 transient attempts", async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    const prevModel = process.env.GEMINI_MODEL;

    try {
      delete process.env.GEMINI_MODEL;
      expect(getGeminiModelPriorityList()).toEqual([
        "gemini-3.8-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.6-flash",
        "gemini-3.1-flash-lite",
      ]);

      process.env.GEMINI_MODEL = "gemini-custom-test";
      expect(getGeminiModelPriorityList()[0]).toBe("gemini-custom-test");
      delete process.env.GEMINI_MODEL;

      // Missing API key returns clean 503 without throwing
      delete process.env.GEMINI_API_KEY;
      const noKeyRes = await callGeminiWithRetry({
        requestBody: "{}",
        contextTag: "test:no-key",
        backoffMs: [0, 0, 0, 0],
      });
      expect(noKeyRes.ok).toBe(false);
      if (!noKeyRes.ok) {
        expect(noKeyRes.status).toBe(503);
      }

      // Configured API key: 404 skips dead model immediately -> 503 transient retries -> 200 succeeds on 3rd attempt
      process.env.GEMINI_API_KEY = "test-key";
      const calledUrls: string[] = [];
      let callCount = 0;

      const mockFetch: typeof fetch = async (input) => {
        calledUrls.push(String(input));
        callCount += 1;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({ error: { message: "Model not found" } }),
            { status: 404, headers: { "Content-Type": "application/json" } },
          );
        }
        if (callCount === 2) {
          return new Response(
            JSON.stringify({ error: { message: "High demand 503" } }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };

      const res = await callGeminiWithRetry({
        requestBody: "{}",
        contextTag: "test:fallback",
        fetchImpl: mockFetch,
        backoffMs: [0, 0, 0, 0],
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.model).toBe("gemini-3.6-flash");
        expect(res.attempts).toBe(3);
        expect(res.text).toBe('{"ok":true}');
      }
      expect(calledUrls[0]).toContain("gemini-3.8-flash");
      expect(calledUrls[1]).toContain("gemini-3.5-flash-lite");
      expect(calledUrls[2]).toContain("gemini-3.6-flash");

      // Exhausts up to 5 transient attempts cleanly without crashing
      let failCalls = 0;
      const all503Fetch: typeof fetch = async () => {
        failCalls += 1;
        return new Response(
          JSON.stringify({ error: { message: "Temporary overload" } }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      };

      const exhausted = await callGeminiWithRetry({
        requestBody: "{}",
        contextTag: "test:exhaust",
        fetchImpl: all503Fetch,
        backoffMs: [0, 0, 0, 0],
      });
      expect(exhausted.ok).toBe(false);
      expect(exhausted.attempts).toBe(5);
      expect(failCalls).toBe(5);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;

      if (prevModel === undefined) delete process.env.GEMINI_MODEL;
      else process.env.GEMINI_MODEL = prevModel;
    }
  });

  it("normalizes scanned customer sale bills, prevents cross-tenant/over-stock commits, and commits multi-item sales", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    const reg = await db.registerTenant({
      businessName: "Hafiz Electric Mart",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Usman Tariq",
      email: `usman_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Secret!2026"),
      includeStarterStock: false,
    });

    const foreign = await db.registerTenant({
      businessName: "Other Shop",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Other",
      email: `foreign_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Secret!2026"),
      includeStarterStock: true,
    });
    const ovForeign = await db.getTenantOverview(foreign.tenant.id, foreign.user.id);
    const foreignItemId = ovForeign!.items[0].id;

    let ov = await db.getTenantOverview(reg.tenant.id, reg.user.id);
    const catId = ov!.categories[0].id;

    const item1 = await db.createInventoryItem({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      categoryId: catId,
      sku: "SUP-770",
      name: "SuperAsia 770 Washing Machine",
      brand: "SuperAsia",
      unitCostPrice: 12000,
      targetSalePrice: 14500,
      qtyOnHand: 4,
      reorderLevel: 1,
    });

    ov = await db.getTenantOverview(reg.tenant.id, reg.user.id);

    const parsedBill = normalizeScannedSaleBillPayload({
      raw: {
        customerName: "<script>alert(1)</script>Rashid Khan",
        invoiceNumber: "INV-204",
        billDate: "2026-11-29",
        items: [
          {
            matchedItemId: foreignItemId, // Should be dropped & re-matched to tenant SKU
            rawItemName: "2 SuperAsia 770",
            brandOrName: "SuperAsia",
            modelOrType: "770",
            quantity: 2,
            saleUnitPrice: 0,
            lineTotal: 29000, // Should infer unit price = 14500
            confidence: "high",
          },
        ],
      },
      items: ov!.items,
      categories: ov!.categories,
    });

    expect(parsedBill.customerName).toBe("alert(1)Rashid Khan");
    expect(parsedBill.items[0].matchedItemId).toBe(item1.item.id);
    expect(parsedBill.items[0].matchedItemId).not.toBe(foreignItemId);
    expect(parsedBill.items[0].saleUnitPrice).toBe(14500);
    expect(parsedBill.grandTotal).toBe(29000);

    // Schema validation
    const validCommit = commitSaleBillSchema.safeParse({
      customerName: "Rashid Khan",
      invoiceNumber: "INV-204",
      items: [
        { matchedItemId: item1.item.id, quantity: 2, saleUnitPrice: 14500 },
      ],
    });
    expect(validCommit.success).toBe(true);

    // Aggregated over-stock validation fails BEFORE partial DB commits
    const overStockCheck = validateSaleBillCommit({
      rows: [
        { matchedItemId: item1.item.id, quantity: 3, saleUnitPrice: 14500 },
        { matchedItemId: item1.item.id, quantity: 2, saleUnitPrice: 14500 },
      ],
      tenantItems: ov!.items,
    });
    expect(overStockCheck.ok).toBe(false);

    // Cross-tenant ID blocked
    const foreignCheck = validateSaleBillCommit({
      rows: [{ matchedItemId: foreignItemId, quantity: 1, saleUnitPrice: 5000 }],
      tenantItems: ov!.items,
    });
    expect(foreignCheck.ok).toBe(false);

    // Valid commit deducts stock & adds receivable
    const validCheck = validateSaleBillCommit({
      rows: [{ matchedItemId: item1.item.id, quantity: 2, saleUnitPrice: 14500 }],
      tenantItems: ov!.items,
    });
    expect(validCheck.ok).toBe(true);

    await db.recordSaleDispatch({
      tenantId: reg.tenant.id,
      userId: reg.user.id,
      itemId: item1.item.id,
      quantity: 2,
      unitSalePrice: 14500,
      customerName: parsedBill.customerName,
      reference: parsedBill.invoiceNumber,
      notes: "Customer Bill #INV-204",
    });

    ov = await db.getTenantOverview(reg.tenant.id, reg.user.id);
    const updatedItem = ov!.items.find((i) => i.id === item1.item.id);
    expect(updatedItem?.qtyOnHand).toBe(2);
    expect(ov!.metrics.runningReceivableBalance).toBe(29000);
    expect(ov!.metrics.inventoryAssetValue).toBe(24000);
  });

  it("rejects unauthenticated API requests with 401, blocks non-owner admin access, strips NoSQL operators, and enforces 8MB uploads", async () => {
    const protectedEndpoints = [
      "/api/inventory",
      "/api/sales",
      "/api/inventory/commit-bill",
      "/api/ai/scan-sale-bill",
      "/api/ai/quick-command",
      "/api/tenant/overview",
    ];

    for (const ep of protectedEndpoints) {
      const req = new NextRequest(`http://localhost:3000${ep}`, { method: "POST" });
      const res = await middleware(req);
      expect(res.status).toBe(401);
    }

    // Tampered token -> 401
    const tamperedReq = new NextRequest("http://localhost:3000/api/inventory", {
      method: "POST",
      headers: { cookie: "aliems_session=invalid.tampered_sig" },
    });
    expect((await middleware(tamperedReq)).status).toBe(401);

    // Non-owner operator on /api/admin/audit -> 403
    const opToken = signSessionToken({
      userId: "usr_op_1",
      tenantId: "ten_1",
      email: "op@aliems.local",
      role: "operator",
    });
    const adminReq = new NextRequest("http://localhost:3000/api/admin/audit", {
      method: "GET",
      headers: { cookie: `aliems_session=${opToken}` },
    });
    expect((await middleware(adminReq)).status).toBe(403);

    // Security headers allow self camera & microphone for mobile bill capture and voice commands
    expect(
      (await middleware(adminReq)).headers.get("Permissions-Policy"),
    ).toContain("camera=(self)");
    expect(
      (await middleware(adminReq)).headers.get("Permissions-Policy"),
    ).toContain("microphone=(self)");

    // Strip MongoDB $ operators & dotted prototype pollution keys recursively
    const dirty = {
      email: "a@b.com",
      $where: "1==1",
      nested: { $gt: "", "user.role": "owner", ok: "keep" },
    };
    const cleaned = stripMongoOperators(dirty) as Record<string, unknown>;
    expect("$where" in cleaned).toBe(false);
    expect(
      (cleaned.nested as Record<string, unknown>).$gt,
    ).toBeUndefined();
    expect(
      (cleaned.nested as Record<string, unknown>)["user.role"],
    ).toBeUndefined();
    expect((cleaned.nested as Record<string, unknown>).ok).toBe("keep");

    expect(isValidMongoOrAppId("65f1a2b3c4d5e6f7a8b9c0d1")).toBe(true);
    expect(isValidMongoOrAppId("itm_abc123456")).toBe(true);
    expect(isValidMongoOrAppId("bad$id;drop")).toBe(false);

    // Reject oversized >8MB upload cleanly
    const oversizedBytes = new Uint8Array(8 * 1024 * 1024 + 10);
    const bigFile = new File([oversizedBytes], "huge.jpg", { type: "image/jpeg" });
    const fd = new FormData();
    fd.append("file", bigFile);
    const uploadRes = await parseUploadedBillDocument(
      new Request("http://localhost:3000/api/ai/scan-bill", {
        method: "POST",
        body: fd,
      }),
    );
    expect(uploadRes.ok).toBe(false);
    if (!uploadRes.ok) {
      expect(uploadRes.error).toContain("8 MB");
    }
  });

  it("prevents duplicate bills/items and guarantees accurate stock increments and deductions (13 -> 12 -> 17)", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    const tenantA = await db.registerTenant({
      businessName: "Tariq Appliances",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Tariq",
      email: `tariq_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Pass!2026"),
      includeStarterStock: false,
    });
    const tenantB = await db.registerTenant({
      businessName: "B Store",
      businessType: "appliances",
      currency: "PKR",
      fullName: "B Owner",
      email: `bstore_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Pass!2026"),
      includeStarterStock: false,
    });

    let ovA = await db.getTenantOverview(tenantA.tenant.id, tenantA.user.id);
    const catId = ovA!.categories[0].id;

    // Create item with qty 10
    const created = await db.createInventoryItem({
      tenantId: tenantA.tenant.id,
      userId: tenantA.user.id,
      categoryId: catId,
      sku: "PAK-INV-13",
      name: "Pak Inverter Fan 56",
      brand: "PakFan",
      unitCostPrice: 8000,
      targetSalePrice: 10500,
      qtyOnHand: 10,
      reorderLevel: 2,
    });

    // Adding matching Brand + Name + Category merges quantity (+3 -> 13) instead of creating duplicate row
    await db.createInventoryItem({
      tenantId: tenantA.tenant.id,
      userId: tenantA.user.id,
      categoryId: catId,
      name: "pak inverter fan 56 ",
      brand: "pakfan",
      unitCostPrice: 8000,
      qtyOnHand: 3,
      reorderLevel: 2,
    });

    ovA = await db.getTenantOverview(tenantA.tenant.id, tenantA.user.id);
    expect(ovA!.items).toHaveLength(1);
    expect(ovA!.items[0].qtyOnHand).toBe(13);

    // Sale of 1 unit decrements 13 -> 12
    await db.recordSaleDispatch({
      tenantId: tenantA.tenant.id,
      userId: tenantA.user.id,
      itemId: created.item.id,
      quantity: 1,
      unitSalePrice: 10500,
      customerName: "Cash Customer",
    });

    ovA = await db.getTenantOverview(tenantA.tenant.id, tenantA.user.id);
    expect(ovA!.items[0].qtyOnHand).toBe(12);

    // Purchase bill commit of +5 on matching SKU increments 12 -> 17 without creating duplicate item
    await db.commitScannedBill({
      tenantId: tenantA.tenant.id,
      userId: tenantA.user.id,
      supplierName: "PakFan Factory",
      billDate: "2026-11-30",
      items: [
        {
          itemName: "Pak Inverter Fan 56",
          skuOrModel: "PAK-INV-13",
          category: "Fans",
          quantity: 5,
          unitCost: 8200,
        },
      ],
    });

    ovA = await db.getTenantOverview(tenantA.tenant.id, tenantA.user.id);
    expect(ovA!.items).toHaveLength(1);
    expect(ovA!.items[0].qtyOnHand).toBe(17);

    // Tenant B still has zero access to Tenant A's item
    await expect(
      db.recordSaleDispatch({
        tenantId: tenantB.tenant.id,
        userId: tenantB.user.id,
        itemId: created.item.id,
        quantity: 1,
        unitSalePrice: 10500,
      }),
    ).rejects.toThrow(/not found/i);

    // Idempotency guard blocks duplicate bill/sale submission
    const idempKey = `idem_${Date.now()}`;
    const firstGuard = claimIdempotencyGuard({
      tenantId: tenantA.tenant.id,
      scope: "sales:dispatch",
      idempotencyKey: idempKey,
      fingerprintPayload: { itemId: created.item.id, quantity: 1, unitSalePrice: 10500 },
    });
    expect(firstGuard.ok).toBe(true);

    const dupKeyGuard = claimIdempotencyGuard({
      tenantId: tenantA.tenant.id,
      scope: "sales:dispatch",
      idempotencyKey: idempKey,
      fingerprintPayload: { itemId: created.item.id, quantity: 1, unitSalePrice: 10500 },
    });
    expect(dupKeyGuard.ok).toBe(false);

    const dupFpGuard = claimIdempotencyGuard({
      tenantId: tenantA.tenant.id,
      scope: "sales:dispatch",
      idempotencyKey: "different-key-same-payload",
      fingerprintPayload: { itemId: created.item.id, quantity: 1, unitSalePrice: 10500 },
    });
    expect(dupFpGuard.ok).toBe(false);
  });

  it("tracks Daily Shop Expenses with tenant isolation, AI expense normalization, and exact Remaining Cash (30000 - 10000 = 20000)", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    // Unauthenticated /api/expenses and /api/ai/scan-expense blocked with 401
    expect(
      (
        await middleware(
          new NextRequest("http://localhost:3000/api/expenses", { method: "POST" }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await middleware(
          new NextRequest("http://localhost:3000/api/ai/scan-expense", {
            method: "POST",
          }),
        )
      ).status,
    ).toBe(401);

    const shopA = await db.registerTenant({
      businessName: "Aziz Fan House",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Aziz",
      email: `aziz_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Secret!2026"),
      includeStarterStock: false,
    });
    const shopB = await db.registerTenant({
      businessName: "Other Shop",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Other",
      email: `otherexp_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Secret!2026"),
      includeStarterStock: false,
    });

    let ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    const catId = ovA!.categories[0].id;
    const fan = await db.createInventoryItem({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      categoryId: catId,
      sku: "AZ-FAN-01",
      name: "AC/DC Ceiling Fan",
      brand: "Royal",
      unitCostPrice: 7000,
      targetSalePrice: 10000,
      qtyOnHand: 10,
      reorderLevel: 2,
    });

    // Record Rs. 30,000 total sales today (3 units @ 10,000)
    await db.recordSaleDispatch({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      itemId: fan.item.id,
      quantity: 3,
      unitSalePrice: 10000,
      customerName: "Cash Sale",
    });

    const todayIso = new Date().toISOString().slice(0, 10);

    // Record Rs. 10,000 daily shop expenses today (6000 + 4000)
    const exp1 = await db.createExpense({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      title: "Bijli Bill & Shop Kharcha",
      category: "Electricity & Bills",
      amount: 6000,
      expenseDate: todayIso,
      paymentMode: "Cash",
      source: "Manual",
    });
    await db.createExpense({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      title: "Mazdoori & Chai",
      category: "Staff & Mazdoori",
      amount: 4000,
      expenseDate: todayIso,
      paymentMode: "Cash",
      source: "AI Command",
    });

    // Cross-tenant isolation: Shop B cannot see or delete Shop A expenses
    expect(await db.listExpenses(shopB.tenant.id)).toHaveLength(0);
    await expect(db.deleteExpense(shopB.tenant.id, exp1.id)).rejects.toThrow(/not found/i);

    // Verify exact Remaining Cash ("Baki Cash"): 30,000 - 10,000 = 20,000
    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    expect(ovA!.expenses).toHaveLength(2);
    const bakiSummary = computeCashBalanceSummary({
      ledger: ovA!.ledger,
      expenses: ovA!.expenses,
      period: "today",
    });
    expect(bakiSummary.totalSales).toBe(30000);
    expect(bakiSummary.totalExpenses).toBe(10000);
    expect(bakiSummary.remainingCash).toBe(20000);

    // Duplicate expense key blocked cleanly
    const expKey = `exp_idem_${Date.now()}`;
    expect(
      claimIdempotencyGuard({
        tenantId: shopA.tenant.id,
        scope: "expenses:create",
        idempotencyKey: expKey,
        fingerprintPayload: { title: "Tea", amount: 500 },
      }).ok,
    ).toBe(true);
    expect(
      claimIdempotencyGuard({
        tenantId: shopA.tenant.id,
        scope: "expenses:create",
        idempotencyKey: expKey,
        fingerprintPayload: { title: "Tea", amount: 500 },
      }).ok,
    ).toBe(false);

    // AI SHOP_EXPENSE command & AI Expense Slip normalization
    const parsedExpCmd = normalizeQuickCommandResult({
      raw: {
        intent: "SHOP_EXPENSE",
        brandOrName: "Bijli Bill & Chai Khana",
        category: "Electricity & Bills",
        quantity: 1,
        unitPrice: 2000,
        totalAmount: 2000,
        expenseDate: todayIso,
        paymentMode: "Cash",
      },
      rawCommand: "1500 bijli bill aur 500 chai khana ka kharcha",
      items: ovA!.items,
      categories: ovA!.categories,
      suppliers: ovA!.suppliers,
    });
    expect(parsedExpCmd.intent).toBe("SHOP_EXPENSE");
    expect(parsedExpCmd.category).toBe("Electricity & Bills");
    expect(parsedExpCmd.totalAmount).toBe(2000);

    const slip = normalizeExpenseSlipPayload({
      vendorOrTitle: "<script>alert(1)</script>Riksha Delivery",
      category: "riksha kiraya",
      items: [
        { description: "Riksha Kiraya", category: "Transport", amount: 800 },
        { description: "Chai Samosa", category: "Tea", amount: 300 },
      ],
    });
    expect(slip.vendorOrTitle).toBe("alert(1)Riksha Delivery");
    expect(slip.category).toBe("Transport & Delivery");
    expect(slip.totalAmount).toBe(1100);
  });

  it("persists manual supplier payments with zero-auto-delete archiving, tenant isolation & strict Payment-Only PDF", async () => {
    // Middleware rejects unauthenticated access to new supplier payment & archive endpoints
    const unauthPayRes = await middleware(
      new NextRequest("http://localhost:3000/api/supplier-payments"),
    );
    expect(unauthPayRes.status).toBe(401);

    const unauthArchRes = await middleware(
      new NextRequest("http://localhost:3000/api/weekly-cycles/archive", {
        method: "POST",
      }),
    );
    expect(unauthArchRes.status).toBe(401);

    // Operator role cannot archive weekly cycles or delete supplier payments (403)
    expect(
      requireRole(
        {
          userId: "u_op",
          tenantId: "t_1",
          role: "operator",
          email: "op@aliems.test",
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        ["owner"],
      )?.status,
    ).toBe(403);

    // Strict Zod schema validation checks
    expect(
      createSupplierPaymentSchema.safeParse({
        partyName: "Manual Party - Usman Fans",
        amount: 25000,
        paymentDate: "2026-11-30",
        paymentMode: "Bank / Online",
        notes: "Meezan IBFT #884",
      }).success,
    ).toBe(true);
    expect(
      createSupplierPaymentSchema.safeParse({
        partyName: "Test Party",
        amount: 0,
      }).success,
    ).toBe(false);
    expect(
      archiveWeekCycleSchema.safeParse({ customLabel: "Week Close", extraField: true })
        .success,
    ).toBe(false);

    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    const shopA = await db.registerTenant({
      businessName: "Ali Electronics Flagship",
      businessType: "electronics",
      currency: "PKR",
      fullName: "Owner A",
      email: `wpay_a_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Secret!2026"),
      includeStarterStock: false,
    });
    const shopB = await db.registerTenant({
      businessName: "Competitor Electronics",
      businessType: "electronics",
      currency: "PKR",
      fullName: "Owner B",
      email: `wpay_b_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Secret!2026"),
      includeStarterStock: false,
    });

    // Also add noise data in Shop A (daily expense, inventory item, customer sale)
    // to prove the strict Payment-Only PDF never leaks them
    let ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    const catId = ovA!.categories[0].id;
    const ledTv = await db.createInventoryItem({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      categoryId: catId,
      sku: "SECRET-SKU-LED",
      name: "Secret Inventory LED TV",
      brand: "Sony",
      unitCostPrice: 40000,
      targetSalePrice: 55000,
      qtyOnHand: 5,
      reorderLevel: 1,
    });
    await db.recordSaleDispatch({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      itemId: ledTv.item.id,
      quantity: 1,
      unitSalePrice: 55000,
      customerName: "Secret Customer Walk-in",
    });
    await db.createExpense({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      title: "Secret Bijli Kharcha",
      category: "Electricity & Bills",
      amount: 3500,
      expenseDate: "2026-11-30",
      paymentMode: "Cash",
      source: "Manual",
    });

    // Initial active week cycle provisioned automatically
    const initialCycles = await db.listWeeklyCycles(shopA.tenant.id);
    expect(initialCycles.length).toBeGreaterThanOrEqual(1);
    const cycle1 = initialCycles.find((c) => c.status === "active")!;
    expect(cycle1).toBeTruthy();

    // Record manual supplier/party payments in Week 1
    const p1 = await db.createSupplierPayment({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      partyName: "Haier Lahore Depot",
      amount: 50000,
      paymentDate: "2026-11-28",
      paymentMode: "Bank / Online",
      weekCycleId: cycle1.id,
      notes: "HBL IBFT #109",
    });
    const p2 = await db.createSupplierPayment({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      partyName: "Manual Party - Usman Fans",
      amount: 15000,
      paymentDate: "2026-11-29",
      paymentMode: "Cash",
      weekCycleId: cycle1.id,
      notes: "Counter cash",
    });

    // Cross-tenant isolation: Shop B cannot see, delete, or archive Shop A records
    expect(await db.listSupplierPayments(shopB.tenant.id)).toHaveLength(0);
    await expect(
      db.deleteSupplierPayment(shopB.tenant.id, p1.id),
    ).rejects.toThrow(/not found/i);
    await expect(
      db.archiveWeeklyCycle({
        tenantId: shopB.tenant.id,
        userId: shopB.user.id,
        weekCycleId: cycle1.id,
      }),
    ).rejects.toThrow(/not found|no active/i);

    // Owner manually archives Week 1 -> ZERO DELETE, Week 1 archived + fresh active Week 2 opened
    const archiveRes = await db.archiveWeeklyCycle({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      weekCycleId: cycle1.id,
      customLabel: "Week: 23 Nov – 29 Nov 2026",
    });
    expect(archiveRes.archivedCycle.status).toBe("archived");
    expect(archiveRes.archivedCycle.label).toBe("Week: 23 Nov – 29 Nov 2026");
    expect(archiveRes.archivedPaymentsCount).toBe(2);
    expect(archiveRes.nextActiveCycle.status).toBe("active");
    expect(archiveRes.nextActiveCycle.id).not.toBe(cycle1.id);

    // Add a new payment to the fresh active Week 2
    const p3 = await db.createSupplierPayment({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      partyName: "Haier Lahore Depot",
      amount: 20000,
      paymentDate: "2026-11-30",
      paymentMode: "Cash",
      weekCycleId: archiveRes.nextActiveCycle.id,
      notes: "Week 2 advance",
    });
    expect(p3.archived).toBe(false);

    // Both archived Week 1 (with p1 & p2 preserved) and active Week 2 (with p3) remain permanently saved
    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    expect(ovA!.supplierPayments).toHaveLength(3);
    expect(
      ovA!.supplierPayments.filter((p) => p.weekCycleId === cycle1.id && p.archived),
    ).toHaveLength(2);

    // Strict Payment-Only Report filtering by Archived Week 1 + specific Party Name
    const filteredPartyReport = buildSupplierPaymentReport({
      shopName: ovA!.tenant.businessName,
      currency: ovA!.tenant.currency,
      supplierPayments: ovA!.supplierPayments,
      weeklyCycles: ovA!.weeklyCycles,
      cycleSelector: cycle1.id,
      partyQuery: "Usman",
    });
    expect(filteredPartyReport.rows).toHaveLength(1);
    expect(filteredPartyReport.rows[0].partyName).toBe("Manual Party - Usman Fans");
    expect(filteredPartyReport.totalAmountPaid).toBe(15000);

    // Strict Payment-Only Report filtering by Custom Date Range across all weeks for "Haier"
    const customHaierReport = buildSupplierPaymentReport({
      shopName: ovA!.tenant.businessName,
      currency: ovA!.tenant.currency,
      supplierPayments: ovA!.supplierPayments,
      weeklyCycles: ovA!.weeklyCycles,
      cycleSelector: "CUSTOM",
      partyQuery: "Haier",
      customStartDate: "2026-11-28",
      customEndDate: "2026-11-30",
    });
    expect(customHaierReport.rows).toHaveLength(2);
    expect(customHaierReport.totalAmountPaid).toBe(70000);

    // Verify AE Payment-Only PDF output strictly includes outgoing supplier payments ONLY
    // and strictly excludes expenses, customer sales, and inventory stock items
    const pdfDoc = buildSupplierPaymentPdfDoc(customHaierReport);
    const pdfRaw = pdfDoc.output("datauristring");
    expect(pdfRaw).toContain("data:application/pdf");
    const pdfBytesText = Buffer.from(pdfDoc.output("arraybuffer")).toString("latin1");
    expect(pdfBytesText).toContain("Haier Lahore Depot");
    expect(pdfBytesText).toContain("70,000");
    expect(pdfBytesText).not.toContain("Secret Bijli Kharcha");
    expect(pdfBytesText).not.toContain("Secret Customer Walk-in");
    expect(pdfBytesText).not.toContain("Secret Inventory LED TV");

    // Idempotency guard blocks duplicate supplier payment and duplicate archive submissions
    const spKey = `spay_idem_${Date.now()}`;
    expect(
      claimIdempotencyGuard({
        tenantId: shopA.tenant.id,
        scope: "supplier-payments:create",
        idempotencyKey: spKey,
        fingerprintPayload: { partyName: "Haier", amount: 5000 },
      }).ok,
    ).toBe(true);
    expect(
      claimIdempotencyGuard({
        tenantId: shopA.tenant.id,
        scope: "supplier-payments:create",
        idempotencyKey: spKey,
        fingerprintPayload: { partyName: "Haier", amount: 5000 },
      }).ok,
    ).toBe(false);
  });

  it("enforces mandatory customer bill math verification and synchronizes linked supplier balance deductions & cash flow carry-forward", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    const shopA = await db.registerTenant({
      businessName: "Sync Electronics",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Bilal",
      email: `sync_a_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Secret!2026"),
      includeStarterStock: false,
    });
    const shopB = await db.registerTenant({
      businessName: "Foreign Store",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Foreign",
      email: `sync_b_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Secret!2026"),
      includeStarterStock: false,
    });

    let ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    const catId = ovA!.categories[0].id;
    const sku1 = await db.createInventoryItem({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      categoryId: catId,
      sku: "RYL-ACDC-1",
      name: "Royal AC/DC Ceiling Fan",
      brand: "Royal",
      unitCostPrice: 7000,
      targetSalePrice: 10500, // Deliberately different from handwritten bill price
      qtyOnHand: 10,
      reorderLevel: 2,
    });

    // 1. Multi-row bill verification: exact Qty x Unit Price & mismatch detection without auto-filling catalog prices
    const scannedMismatch = normalizeScannedSaleBillPayload({
      raw: {
        customerName: "Faisal Trader",
        invoiceNumber: "B-901",
        billDate: "2026-12-01",
        grandTotal: 25000, // Printed total disagrees with 2*9500 + 1*0 = 19000
        items: [
          {
            matchedItemId: sku1.item.id,
            rawItemName: "Royal Fan AC/DC",
            quantity: 2,
            saleUnitPrice: 9500,
            lineTotal: 19500, // OCR line total disagrees with 2*9500=19000
            confidence: "medium",
          },
          {
            matchedItemId: sku1.item.id,
            rawItemName: "Stabilizer Illegible Rate",
            quantity: 1,
            saleUnitPrice: 0, // Zero price must remain 0 (never guess targetSalePrice 10500)
            lineTotal: 0,
            confidence: "low",
          },
        ],
      },
      items: [sku1.item],
      categories: ovA!.categories,
    });

    expect(scannedMismatch.items).toHaveLength(2);
    expect(scannedMismatch.items[0].lineTotal).toBe(19000);
    expect(scannedMismatch.items[0].ocrLineTotal).toBe(19500);
    expect(scannedMismatch.items[0].mathMismatch).toBe(true);
    expect(scannedMismatch.items[1].saleUnitPrice).toBe(0);
    expect(scannedMismatch.grandTotal).toBe(19000);
    expect(scannedMismatch.ocrGrandTotal).toBe(25000);
    expect(scannedMismatch.hasMathMismatch).toBe(true);
    expect(scannedMismatch.mathWarnings!.length).toBeGreaterThanOrEqual(2);

    // 2. Linked Supplier Balance Synchronization
    const supA = await db.upsertSupplierBalance({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      supplierName: "PakFan Distributors",
      oldBalance: 40000,
      currentBillAmount: 60000,
      billDate: "2026-12-01",
      notes: "Opening + Bill #1",
    });
    expect(supA.supplier.runningBalance).toBe(100000);

    const supForeign = await db.upsertSupplierBalance({
      tenantId: shopB.tenant.id,
      userId: shopB.user.id,
      supplierName: "ShopB Supplier",
      oldBalance: 1000,
      currentBillAmount: 2000,
    });

    // Cross-tenant supplierId link must be rejected
    await expect(
      db.createSupplierPayment({
        tenantId: shopA.tenant.id,
        userId: shopA.user.id,
        supplierId: supForeign.supplier.id,
        partyName: "ShopB Supplier",
        amount: 5000,
        paymentDate: "2026-12-01",
        paymentMode: "Cash",
      }),
    ).rejects.toThrow(/not found/i);

    // Linked outgoing payment subtracts Amount Sent from supplier's Updated Balance
    const pay1 = await db.createSupplierPayment({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      supplierId: supA.supplier.id,
      partyName: "PakFan Distributors",
      amount: 35000,
      paymentDate: "2026-12-01",
      paymentMode: "Bank / Online",
      notes: "Meezan IBFT #778",
    });

    expect(pay1.supplierId).toBe(supA.supplier.id);
    expect(pay1.balanceBefore).toBe(100000);
    expect(pay1.balanceAfter).toBe(65000);

    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    const updatedSup = ovA!.suppliers.find((s) => s.id === supA.supplier.id);
    expect(updatedSup?.runningBalance).toBe(65000);
    expect(ovA!.metrics.totalSupplierPayable).toBe(65000);

    // Next bill carries forward 65,000 remaining balance + 15,000 new bill = 80,000
    await db.upsertSupplierBalance({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      supplierName: "PakFan Distributors",
      oldBalance: updatedSup!.runningBalance,
      currentBillAmount: 15000,
      billDate: "2026-12-01",
      notes: "Bill #2",
    });

    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    expect(ovA!.suppliers.find((s) => s.id === supA.supplier.id)?.runningBalance).toBe(
      80000,
    );

    // Cash Flow PDF report includes outgoing supplier payments and matches exact carry-forward balance
    const cashFlowSynced = buildWeeklyCashFlowReport({
      tenant: ovA!.tenant,
      suppliers: ovA!.suppliers,
      items: ovA!.items,
      ledger: ovA!.ledger,
      settlements: ovA!.settlements,
      supplierPayments: ovA!.supplierPayments,
      supplierSelector: supA.supplier.id,
      periodType: "weekly",
      startDate: "2026-11-30",
      endDate: "2026-12-06",
    });
    expect(cashFlowSynced.totalAmountPaid).toBe(35000);
    expect(cashFlowSynced.finalRemainingBalance).toBe(80000);

    // Deleting the linked payment cleanly restores +35,000 back onto supplier's Updated Balance
    await db.deleteSupplierPayment(shopA.tenant.id, pay1.id);
    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    expect(ovA!.suppliers.find((s) => s.id === supA.supplier.id)?.runningBalance).toBe(
      115000,
    );
  });

  it("supports owner-only editing/deletion of sales, settlements & supplier payments with stock/balance recalculation and audit trail", async () => {
    // 1. Unauthenticated PATCH/DELETE blocked by middleware with 401
    for (const [ep, method] of [
      ["/api/ledger/led_123456", "PATCH"],
      ["/api/ledger/led_123456", "DELETE"],
      ["/api/settlements/set_123456", "PATCH"],
      ["/api/supplier-payments/spay_123456", "PATCH"],
    ] as const) {
      const res = await middleware(
        new NextRequest(`http://localhost:3000${ep}`, { method }),
      );
      expect(res.status).toBe(401);
    }

    // 2. Non-owner RBAC restriction
    expect(
      requireRole(
        {
          userId: "u_op",
          tenantId: "t_1",
          role: "operator",
          email: "op@aliems.test",
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        ["owner"],
      )?.status,
    ).toBe(403);

    // 3. Schema strict validation
    expect(
      editLedgerEntrySchema.safeParse({
        quantity: 2,
        unitSalePrice: 11000,
        partyName: "<a>Zain</a>",
      }).success,
    ).toBe(true);
    expect(
      editLedgerEntrySchema.safeParse({ quantity: 0 }).success,
    ).toBe(false);
    expect(
      editSettlementSchema.safeParse({ settledAmount: -50 }).success,
    ).toBe(false);
    expect(
      updateSupplierPaymentSchema.safeParse({
        partyName: "Haier",
        amount: 5000,
        paymentMode: "Cash",
      }).success,
    ).toBe(true);

    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    const shopA = await db.registerTenant({
      businessName: "Correction Traders",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Owner Tariq",
      email: `edit_a_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Secret!2026"),
      includeStarterStock: false,
    });
    const shopB = await db.registerTenant({
      businessName: "Isolated Rival",
      businessType: "appliances",
      currency: "PKR",
      fullName: "Rival",
      email: `edit_b_${Date.now()}@aliems.test`,
      passwordHash: hashPassword("Secret!2026"),
      includeStarterStock: false,
    });

    let ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    const catId = ovA!.categories[0].id;

    const sku1 = await db.createInventoryItem({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      categoryId: catId,
      sku: "CRT-FAN-1",
      name: "Ceiling Fan",
      brand: "PakFan",
      unitCostPrice: 7000,
      targetSalePrice: 10000,
      qtyOnHand: 10,
      reorderLevel: 2,
    });
    const sku2 = await db.createInventoryItem({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      categoryId: catId,
      sku: "CRT-WSH-2",
      name: "Dryer Spinner",
      brand: "SuperAsia",
      unitCostPrice: 15000,
      qtyOnHand: 5,
      reorderLevel: 1,
    });

    // Sell 4 units of sku1 @ 10,000 => sku1 qty=6, Inv=70,000+75,000 - 28,000 = 117,000, Rec=40,000
    const saleRes = await db.recordSaleDispatch({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      itemId: sku1.item.id,
      quantity: 4,
      unitSalePrice: 10000,
      customerName: "Original Customer",
      reference: "SALE-001",
    });
    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    expect(ovA!.items.find((i) => i.id === sku1.item.id)?.qtyOnHand).toBe(6);
    expect(ovA!.metrics.inventoryAssetValue).toBe(117000);
    expect(ovA!.metrics.runningReceivableBalance).toBe(40000);

    // Edit Sale Dispatch: fix qty 4 -> 2 and unitSalePrice 10,000 -> 11,000
    // Expect +2 restored to sku1 (qty = 8), Inv = 131,000, Rec = 22,000
    const editedSale = await db.editLedgerEntry({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      entryId: saleRes.ledgerEntry.id,
      itemId: sku1.item.id,
      quantity: 2,
      unitSalePrice: 11000,
      partyName: "Corrected Customer",
      notes: "Corrected qty & rate",
    });
    expect(editedSale.ledgerEntry.quantity).toBe(2);
    expect(editedSale.ledgerEntry.receivableDelta).toBe(22000);
    expect(editedSale.auditLog.action).toBe("EDIT");
    expect(editedSale.auditLog.oldValues.quantity).toBe(4);
    expect(editedSale.auditLog.newValues.quantity).toBe(2);

    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    expect(ovA!.items.find((i) => i.id === sku1.item.id)?.qtyOnHand).toBe(8);
    expect(ovA!.metrics.inventoryAssetValue).toBe(131000);
    expect(ovA!.metrics.runningReceivableBalance).toBe(22000);

    // Reject over-stock edit safely
    await expect(
      db.editLedgerEntry({
        tenantId: shopA.tenant.id,
        userId: shopA.user.id,
        entryId: saleRes.ledgerEntry.id,
        itemId: sku1.item.id,
        quantity: 25,
        unitSalePrice: 11000,
      }),
    ).rejects.toThrow(/insufficient stock/i);

    // Swap SKU on the same sale entry: sku1 (restores +2 => qty=10) -> 1 unit of sku2 @ 20,000 (sku2 => qty=4)
    await db.editLedgerEntry({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      entryId: saleRes.ledgerEntry.id,
      itemId: sku2.item.id,
      quantity: 1,
      unitSalePrice: 20000,
    });
    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    expect(ovA!.items.find((i) => i.id === sku1.item.id)?.qtyOnHand).toBe(10);
    expect(ovA!.items.find((i) => i.id === sku2.item.id)?.qtyOnHand).toBe(4);
    expect(ovA!.metrics.runningReceivableBalance).toBe(20000);

    // Record Settlement of 10,000 => Rec = 10,000, then edit Settlement -> 6,000 => Rec = 14,000
    const stl = await db.recordWeeklySettlement({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      settledAmount: 10000,
      recipientName: "Cashier 1",
      settlementMethod: "bank_transfer",
      reference: "STL-EDIT-1",
    });
    const editedStl = await db.editWeeklySettlement({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      settlementId: stl.settlement.id,
      settledAmount: 6000,
      recipientName: "Corrected Cashier",
      settlementMethod: "cash_handover",
      notes: "Rectified settlement typo",
    });
    expect(editedStl.settlement.settledAmount).toBe(6000);
    expect(editedStl.settlement.receivableAfter).toBe(14000);
    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    expect(ovA!.metrics.runningReceivableBalance).toBe(14000);

    // Supplier Payment Edit: 80,000 -> pay 30,000 (rem 50,000) -> edit payment to 15,000 => rem 65,000
    const sup = await db.upsertSupplierBalance({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      supplierName: "Haier Hub",
      oldBalance: 30000,
      currentBillAmount: 50000,
    });
    const supPay = await db.createSupplierPayment({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      supplierId: sup.supplier.id,
      partyName: "Haier Hub",
      amount: 30000,
      paymentDate: "2026-12-01",
      paymentMode: "Cash",
    });
    const editedPay = await db.editSupplierPayment({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      paymentId: supPay.id,
      supplierId: sup.supplier.id,
      partyName: "Haier Hub",
      amount: 15000,
      paymentDate: "2026-12-01",
      paymentMode: "Bank / Online",
      notes: "Corrected transfer amount",
    });
    expect(editedPay.payment.balanceBefore).toBe(80000);
    expect(editedPay.payment.balanceAfter).toBe(65000);

    // Cross-tenant isolation on edits/deletes & audit logs
    await expect(
      db.editLedgerEntry({
        tenantId: shopB.tenant.id,
        userId: shopB.user.id,
        entryId: saleRes.ledgerEntry.id,
        quantity: 1,
        unitSalePrice: 500,
      }),
    ).rejects.toThrow(/not found/i);
    await expect(
      db.editWeeklySettlement({
        tenantId: shopB.tenant.id,
        userId: shopB.user.id,
        settlementId: stl.settlement.id,
        settledAmount: 1000,
      }),
    ).rejects.toThrow(/not found/i);
    await expect(
      db.editSupplierPayment({
        tenantId: shopB.tenant.id,
        userId: shopB.user.id,
        paymentId: supPay.id,
        partyName: "Steal",
        amount: 100,
        paymentMode: "Cash",
      }),
    ).rejects.toThrow(/not found/i);
    expect(await db.listAuditLogs(shopB.tenant.id)).toHaveLength(0);

    // Owner Audit Trail contains all edit logs with timestamps & old/new snapshots
    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    expect(ovA!.suppliers.find((s) => s.id === sup.supplier.id)?.runningBalance).toBe(
      65000,
    );
    expect(ovA!.auditLogs!.length).toBeGreaterThanOrEqual(4);
    expect(ovA!.auditLogs!.every((a) => a.actorEmail === shopA.user.email)).toBe(true);

    // Owner Delete on Settlement & Sale reverses stock/receivable impact and logs DELETE audit entries
    const delStl = await db.deleteWeeklySettlement({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      settlementId: stl.settlement.id,
    });
    expect(delStl.auditLog.action).toBe("DELETE");
    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    expect(ovA!.metrics.runningReceivableBalance).toBe(20000);

    const delSale = await db.deleteLedgerEntry({
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      entryId: saleRes.ledgerEntry.id,
    });
    expect(delSale.auditLog.action).toBe("DELETE");
    ovA = await db.getTenantOverview(shopA.tenant.id, shopA.user.id);
    expect(ovA!.items.find((i) => i.id === sku2.item.id)?.qtyOnHand).toBe(5);
    expect(ovA!.metrics.runningReceivableBalance).toBe(0);
    expect(ovA!.auditLogs!.filter((a) => a.action === "DELETE").length).toBeGreaterThanOrEqual(2);
  });

  it("auto-restocks returned/deleted sales, smart-merges same-model stock across costs, locks /api/auth/register, and isolates Abdullah + test@test.com", async () => {
    const db = new MemoryJsonAdapter();
    await db.ensureSeeded();

    // 1. Verify Public Registration is blocked (403) and two dedicated accounts are isolated
    const regRes = await registerPost();
    expect(regRes.status).toBe(403);
    const regJson = (await regRes.json()) as { error?: string };
    expect(regJson.error).toMatch(/disabled/i);

    const ownerMixed = await db.findUserByEmail("Abdullah@shop.com");
    const ownerLower = await db.findUserByEmail("abdullah@shop.com");
    const testUser = await db.findUserByEmail("test@test.com");

    expect(ownerMixed).not.toBeNull();
    expect(ownerLower?.id).toBe(ownerMixed?.id);
    expect(verifyPassword("5888359902", ownerMixed!.passwordHash)).toBe(true);
    expect(testUser).not.toBeNull();
    expect(verifyPassword("test123@", testUser!.passwordHash)).toBe(true);
    expect(testUser!.tenantId).not.toBe(ownerMixed!.tenantId);

    // 2. Smart Same-Model Stock Merging (spacing/case insensitive + different unit cost)
    const ownerOverviewBefore = await db.getTenantOverview(
      ownerMixed!.tenantId,
      ownerMixed!.id,
    );
    const catId = ownerOverviewBefore!.categories[0].id;
    const itemCountBefore = ownerOverviewBefore!.items.filter((i) => !i.isDeleted).length;

    const firstBatch = await db.createInventoryItem({
      tenantId: ownerMixed!.tenantId,
      userId: ownerMixed!.id,
      categoryId: catId,
      sku: "APP-PAK-56",
      name: "Deluxe Ceiling Fan 56",
      brand: "Pak Fan",
      unitCostPrice: 6000,
      targetSalePrice: 8200,
      qtyOnHand: 5,
      reorderLevel: 2,
    });
    expect(normalizeStockMatchKey("  Pak   Fan  ")).toBe("pak fan");

    // Second manual entry with messy casing/spaces and different purchase rate merges without duplicating row
    const mergedBatch = await db.createInventoryItem({
      tenantId: ownerMixed!.tenantId,
      userId: ownerMixed!.id,
      categoryId: catId,
      sku: "APP-CUSTOM-NEW",
      name: "deluxe   ceiling fan 56",
      brand: "  pak   fan ",
      unitCostPrice: 7000,
      qtyOnHand: 5,
      reorderLevel: 2,
    });
    expect(mergedBatch.item.id).toBe(firstBatch.item.id);
    expect(mergedBatch.item.qtyOnHand).toBe(10);
    expect(mergedBatch.item.unitCostPrice).toBe(6500);
    expect(mergedBatch.ledgerEntry?.notes).toContain("Batch rate: 7000");
    expect(mergedBatch.ledgerEntry?.notes).toContain("Prev cost: 6000");

    // AI bill commit matching Brand + Model merges into same item even with new cost rate
    const billRes = await db.commitScannedBill({
      tenantId: ownerMixed!.tenantId,
      userId: ownerMixed!.id,
      supplierName: "Pak Fan Distributors",
      items: [
        {
          id: "row-1",
          itemName: "Pak Fan Deluxe Ceiling Fan 56",
          skuOrModel: "DIFFERENT-SKU",
          category: ownerOverviewBefore!.categories[0].name,
          quantity: 2,
          unitCost: 7500,
          lineTotal: 15000,
        },
      ],
    });
    expect(billRes.updatedCount).toBe(1);
    expect(billRes.addedCount).toBe(0);

    let ovAfterMerge = await db.getTenantOverview(ownerMixed!.tenantId, ownerMixed!.id);
    const activeItemsAfterMerge = ovAfterMerge!.items.filter((i) => !i.isDeleted);
    expect(activeItemsAfterMerge.length).toBe(itemCountBefore + 1);
    expect(activeItemsAfterMerge.find((i) => i.id === firstBatch.item.id)?.qtyOnHand).toBe(
      12,
    );

    // 3. Customer Sale Return / Delete -> Atomic Restock & Sales / Cash / Receivable Reversal
    const preSaleReceivable = ovAfterMerge!.metrics.runningReceivableBalance;
    const preCash = computeCashBalanceSummary({
      ledger: ovAfterMerge!.ledger,
      expenses: ovAfterMerge!.expenses ?? [],
      period: "today",
    });

    const saleOut = await db.recordSaleDispatch({
      tenantId: testUser!.tenantId,
      userId: testUser!.id,
      itemId: (await db.getTenantOverview(testUser!.tenantId, testUser!.id))!.items[0].id,
      quantity: 3,
      unitSalePrice: 12000,
      customerName: "Return Test Buyer",
      reference: "INV-RET-01",
    });

    const testItemId = saleOut.item.id;
    const qtyBeforeReturn = saleOut.item.qtyOnHand;
    const testOvMidSale = await db.getTenantOverview(testUser!.tenantId, testUser!.id);
    expect(
      computeCashBalanceSummary({
        ledger: testOvMidSale!.ledger,
        expenses: testOvMidSale!.expenses ?? [],
        period: "today",
      }).totalSales,
    ).toBe(36000);

    // expectedType guard rejects non-sale deletions on the sale endpoint contract
    await expect(
      db.deleteLedgerEntry({
        tenantId: testUser!.tenantId,
        userId: testUser!.id,
        entryId: (await db.getTenantOverview(testUser!.tenantId, testUser!.id))!.ledger.find(
          (l) => l.type !== "SALE_DISPATCH",
        )!.id,
        expectedType: "SALE_DISPATCH",
      }),
    ).rejects.toThrow(/sale record not found/i);

    const returned = await db.deleteLedgerEntry({
      tenantId: testUser!.tenantId,
      userId: testUser!.id,
      entryId: saleOut.ledgerEntry.id,
      expectedType: "SALE_DISPATCH",
    });
    expect(returned.restoredQty).toBe(3);
    expect(returned.auditLog.summary).toContain("Restored +3 units");

    const testOvAfterReturn = await db.getTenantOverview(testUser!.tenantId, testUser!.id);
    expect(testOvAfterReturn!.items.find((i) => i.id === testItemId)?.qtyOnHand).toBe(
      qtyBeforeReturn + 3,
    );
    expect(testOvAfterReturn!.metrics.runningReceivableBalance).toBe(0);
    const testCashAfterReturn = computeCashBalanceSummary({
      ledger: testOvAfterReturn!.ledger,
      expenses: testOvAfterReturn!.expenses ?? [],
      period: "today",
    });
    expect(testCashAfterReturn.totalSales).toBe(0);
    expect(testCashAfterReturn.remainingCash).toBe(0);

    // Verify Owner tenant untouched by testing sandbox operations
    ovAfterMerge = await db.getTenantOverview(ownerMixed!.tenantId, ownerMixed!.id);
    expect(ovAfterMerge!.metrics.runningReceivableBalance).toBe(preSaleReceivable);
    expect(
      computeCashBalanceSummary({
        ledger: ovAfterMerge!.ledger,
        expenses: ovAfterMerge!.expenses ?? [],
        period: "today",
      }).totalSales,
    ).toBe(preCash.totalSales);
  });

  it("enforces 3-attempt 5-minute lockout across login and workspace reset, resets failedAttempts after expiry, and isolates tenant workspace resets", async () => {
    const prevMongoUri = process.env.MONGODB_URI;
    const prevAdapter = (globalThis as Record<string, unknown>).__aliemsDbAdapter;
    const prevAdapterKey = (globalThis as Record<string, unknown>).__aliemsDbAdapterKey;

    expect(formatCountdownMmSs(298)).toBe("04:58");
    expect(formatCountdownMmSs(0)).toBe("00:00");
    expect(
      workspaceResetSchema.safeParse({ password: "abc", resetScope: "full_reset" }).success,
    ).toBe(true);
    expect(
      workspaceResetSchema.safeParse({ password: "abc", resetScope: "drop_all" }).success,
    ).toBe(false);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));
    mockCookieJar.clear();

    try {
      process.env.MONGODB_URI = "";
      const memDb = new MemoryJsonAdapter();
      await memDb.ensureSeeded();
      (globalThis as Record<string, unknown>).__aliemsDbAdapter = memDb;
      (globalThis as Record<string, unknown>).__aliemsDbAdapterKey = "fallback";

      const makeLoginReq = (email: string, password: string) =>
        new Request("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.99" },
          body: JSON.stringify({ email, password }),
        });

      // 1. 1st and 2nd failed passwords return 401 with remaining attempts
      const fail1 = await loginPost(makeLoginReq("Abdullah@shop.com", "wrong-1"));
      expect(fail1.status).toBe(401);
      const fail1Json = (await fail1.json()) as { error: string; remainingAttempts: number };
      expect(fail1Json.remainingAttempts).toBe(2);
      expect(fail1Json.error).toMatch(/2 attempts remaining/i);

      const fail2 = await loginPost(makeLoginReq("abdullah@shop.com", "wrong-2"));
      expect(fail2.status).toBe(401);
      const fail2Json = (await fail2.json()) as { error: string; remainingAttempts: number };
      expect(fail2Json.remainingAttempts).toBe(1);
      expect(fail2Json.error).toMatch(/1 attempt remaining/i);

      // 2. 3rd failed password locks for 5 minutes (429 + lockUntil + retryAfterSeconds)
      const fail3 = await loginPost(makeLoginReq("abdullah@shop.com", "wrong-3"));
      expect(fail3.status).toBe(429);
      const fail3Json = (await fail3.json()) as {
        error: string;
        lockUntil: string;
        retryAfterSeconds: number;
      };
      expect(fail3Json.retryAfterSeconds).toBe(300);
      expect(new Date(fail3Json.lockUntil).getTime()).toBe(Date.now() + 5 * 60 * 1000);

      // Correct password MUST still fail with 429 while lock is active
      const blockedCorrect = await loginPost(makeLoginReq("Abdullah@shop.com", "5888359902"));
      expect(blockedCorrect.status).toBe(429);
      expect(mockCookieJar.size).toBe(0);

      // 3. Advance clock past 5 minutes -> valid login succeeds and resets failedAttempts to 0
      vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1000);
      const validOwnerLogin = await loginPost(makeLoginReq("Abdullah@shop.com", "5888359902"));
      expect(validOwnerLogin.status).toBe(200);
      expect(mockCookieJar.size).toBe(1);

      const ownerLockAfterValid = await memDb.checkAuthLockout("abdullah@shop.com", "10.0.0.99");
      expect(ownerLockAfterValid.locked).toBe(false);
      expect(ownerLockAfterValid.failedAttempts).toBe(0);
      expect(ownerLockAfterValid.lockUntil).toBeNull();

      // Snapshot Owner tenant data before testing Workspace Reset on isolated test@test.com
      const ownerUser = await memDb.findUserByEmail("abdullah@shop.com");
      const ownerBefore = await memDb.getTenantOverview(ownerUser!.tenantId, ownerUser!.id);
      const ownerItemCountBefore = ownerBefore!.items.length;
      const ownerLedgerCountBefore = ownerBefore!.ledger.length;

      // Sign in as isolated testing user (test@test.com / test123@) and populate data
      mockCookieJar.clear();
      const testLoginRes = await loginPost(makeLoginReq("test@test.com", "test123@"));
      expect(testLoginRes.status).toBe(200);
      const testUser = await memDb.findUserByEmail("test@test.com");
      let testOv = await memDb.getTenantOverview(testUser!.tenantId, testUser!.id);

      await memDb.recordSaleDispatch({
        tenantId: testUser!.tenantId,
        userId: testUser!.id,
        itemId: testOv!.items[0].id,
        quantity: 1,
        unitSalePrice: 15000,
        customerName: "Reset Test Buyer",
      });
      await memDb.createExpense({
        tenantId: testUser!.tenantId,
        userId: testUser!.id,
        title: "Reset Test Tea",
        category: "Tea & Food",
        amount: 500,
        expenseDate: "2026-12-02",
        paymentMode: "Cash",
        source: "Manual",
      });
      await memDb.upsertSupplierBalance({
        tenantId: testUser!.tenantId,
        userId: testUser!.id,
        supplierName: "Reset Test Supplier",
        oldBalance: 10000,
        currentBillAmount: 5000,
      });

      const makeResetReq = (password: string, resetScope: "stock_only" | "full_reset") =>
        new Request("http://localhost/api/workspace/reset", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.99" },
          body: JSON.stringify({ password, resetScope }),
        });

      // 4. Lockout guard applies to POST /api/workspace/reset as well
      const rFail1 = await workspaceResetPost(makeResetReq("bad-1", "stock_only"));
      expect(rFail1.status).toBe(401);
      expect(((await rFail1.json()) as { remainingAttempts: number }).remainingAttempts).toBe(2);

      const rFail2 = await workspaceResetPost(makeResetReq("bad-2", "stock_only"));
      expect(rFail2.status).toBe(401);
      expect(((await rFail2.json()) as { remainingAttempts: number }).remainingAttempts).toBe(1);

      const rFail3 = await workspaceResetPost(makeResetReq("bad-3", "stock_only"));
      expect(rFail3.status).toBe(429);
      expect(((await rFail3.json()) as { retryAfterSeconds: number }).retryAfterSeconds).toBe(300);

      // Even correct password is blocked while reset lockout is active (no items deleted!)
      const rBlocked = await workspaceResetPost(makeResetReq("test123@", "full_reset"));
      expect(rBlocked.status).toBe(429);
      testOv = await memDb.getTenantOverview(testUser!.tenantId, testUser!.id);
      expect(testOv!.items.length).toBeGreaterThan(0);

      // Expire reset lock and perform stock_only reset
      vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1000);
      const stockOnlyRes = await workspaceResetPost(makeResetReq("test123@", "stock_only"));
      expect(stockOnlyRes.status).toBe(200);
      const stockOnlyJson = (await stockOnlyRes.json()) as {
        ok: boolean;
        scope: string;
        overview: NonNullable<typeof testOv>;
      };
      expect(stockOnlyJson.ok).toBe(true);
      expect(stockOnlyJson.scope).toBe("stock_only");
      expect(stockOnlyJson.overview.items).toHaveLength(0);
      expect(stockOnlyJson.overview.metrics.inventoryAssetValue).toBe(0);
      // Sales, expenses, and supplier balances MUST stay intact on stock_only
      expect(stockOnlyJson.overview.ledger.some((l) => l.type === "SALE_DISPATCH")).toBe(true);
      expect(stockOnlyJson.overview.expenses).toHaveLength(1);
      expect(stockOnlyJson.overview.suppliers).toHaveLength(1);

      // Lock counter reset to 0 after valid reset
      const testLockCleared = await memDb.checkAuthLockout("test@test.com", "10.0.0.99");
      expect(testLockCleared.failedAttempts).toBe(0);
      expect(testLockCleared.lockUntil).toBeNull();

      // 5. Perform full_reset -> clears everything to PKR 0 while preserving login & Owner tenant
      const fullResetRes = await workspaceResetPost(makeResetReq("test123@", "full_reset"));
      expect(fullResetRes.status).toBe(200);
      const fullResetJson = (await fullResetRes.json()) as {
        ok: boolean;
        scope: string;
        overview: NonNullable<typeof testOv>;
      };
      expect(fullResetJson.overview.items).toHaveLength(0);
      expect(fullResetJson.overview.ledger).toHaveLength(0);
      expect(fullResetJson.overview.expenses).toHaveLength(0);
      expect(fullResetJson.overview.suppliers).toHaveLength(0);
      expect(fullResetJson.overview.settlements).toHaveLength(0);
      expect(fullResetJson.overview.metrics.inventoryAssetValue).toBe(0);
      expect(fullResetJson.overview.metrics.runningReceivableBalance).toBe(0);
      expect(fullResetJson.overview.metrics.totalSupplierPayable).toBe(0);
      expect(
        computeCashBalanceSummary({
          ledger: fullResetJson.overview.ledger,
          expenses: fullResetJson.overview.expenses,
          period: "today",
        }).remainingCash,
      ).toBe(0);

      // User account remains intact and can still authenticate
      const persistedTestUser = await memDb.findUserByEmail("test@test.com");
      expect(persistedTestUser).not.toBeNull();
      expect(verifyPassword("test123@", persistedTestUser!.passwordHash)).toBe(true);

      // Owner tenant (Abdullah@shop.com) MUST remain 100% untouched
      const ownerAfter = await memDb.getTenantOverview(ownerUser!.tenantId, ownerUser!.id);
      expect(ownerAfter!.items.length).toBe(ownerItemCountBefore);
      expect(ownerAfter!.ledger.length).toBe(ownerLedgerCountBefore);
    } finally {
      vi.useRealTimers();
      mockCookieJar.clear();
      process.env.MONGODB_URI = prevMongoUri;
      (globalThis as Record<string, unknown>).__aliemsDbAdapter = prevAdapter;
      (globalThis as Record<string, unknown>).__aliemsDbAdapterKey = prevAdapterKey;
    }
  }, 45_000);

  it("verifies Abdullah@shop.com with 5888359902 consistently across Login and Workspace Reset even when findUserById omits passwordHash", async () => {
    const prevMongoUri = process.env.MONGODB_URI;
    const prevAdapter = (globalThis as Record<string, unknown>).__aliemsDbAdapter;
    const prevAdapterKey = (globalThis as Record<string, unknown>).__aliemsDbAdapterKey;

    mockCookieJar.clear();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-02T14:00:00.000Z"));

    try {
      process.env.MONGODB_URI = "";
      const memDb = new MemoryJsonAdapter();
      await memDb.ensureSeeded();

      // Mirror MongoDB findUserById projection behavior ({ _id: 0, passwordHash: 0 })
      const origFindById = memDb.findUserById.bind(memDb);
      vi.spyOn(memDb, "findUserById").mockImplementation(async (tenantId, userId) => {
        const user = await origFindById(tenantId, userId);
        if (!user) return null;
        return { ...user, passwordHash: "" };
      });

      (globalThis as Record<string, unknown>).__aliemsDbAdapter = memDb;
      (globalThis as Record<string, unknown>).__aliemsDbAdapterKey = "fallback";

      // Direct check on shared verifyAccountPassword helper
      const seededOwner = await memDb.findUserByEmail("Abdullah@shop.com");
      expect(seededOwner).not.toBeNull();
      expect(seededOwner!.passwordHash.startsWith("$2")).toBe(true);
      expect(verifyAccountPassword(seededOwner, "5888359902")).toBe(true);
      expect(verifyAccountPassword({ password: hashPassword("5888359902") }, "5888359902")).toBe(
        true,
      );

      // 1. Login with Abdullah@shop.com + 5888359902 succeeds cleanly
      const loginRes = await loginPost(
        new Request("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.77" },
          body: JSON.stringify({ email: "Abdullah@shop.com", password: "5888359902" }),
        }),
      );
      expect(loginRes.status).toBe(200);
      expect(mockCookieJar.size).toBe(1);

      const makeOwnerResetReq = (password: string, resetScope: "stock_only" | "full_reset") =>
        new Request("http://localhost/api/workspace/reset", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.77" },
          body: JSON.stringify({ password, resetScope }),
        });

      // 2. Same session calling POST /api/workspace/reset with 5888359902 passes verification & resets stock_only
      const resetOk = await workspaceResetPost(makeOwnerResetReq("5888359902", "stock_only"));
      expect(resetOk.status).toBe(200);
      const resetOkJson = (await resetOk.json()) as {
        ok: boolean;
        scope: string;
        overview: { items: unknown[]; ledger: unknown[] };
      };
      expect(resetOkJson.ok).toBe(true);
      expect(resetOkJson.scope).toBe("stock_only");
      expect(resetOkJson.overview.items).toHaveLength(0);
      expect(resetOkJson.overview.ledger.length).toBeGreaterThan(0);

      // 3. Wrong passwords still return 401 with remaining attempts and lock on 3rd failure
      const bad1 = await workspaceResetPost(makeOwnerResetReq("wrong-1", "full_reset"));
      expect(bad1.status).toBe(401);
      expect(((await bad1.json()) as { remainingAttempts: number }).remainingAttempts).toBe(2);

      const bad2 = await workspaceResetPost(makeOwnerResetReq("wrong-2", "full_reset"));
      expect(bad2.status).toBe(401);
      expect(((await bad2.json()) as { remainingAttempts: number }).remainingAttempts).toBe(1);

      const bad3 = await workspaceResetPost(makeOwnerResetReq("wrong-3", "full_reset"));
      expect(bad3.status).toBe(429);
      expect(((await bad3.json()) as { retryAfterSeconds: number }).retryAfterSeconds).toBe(300);

      // Even 5888359902 is blocked while locked for 5 minutes
      const blockedRight = await workspaceResetPost(makeOwnerResetReq("5888359902", "full_reset"));
      expect(blockedRight.status).toBe(429);

      // After 5 minutes expire, 5888359902 resets workspace & clears lockout
      vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1000);
      const fullReset = await workspaceResetPost(makeOwnerResetReq("5888359902", "full_reset"));
      expect(fullReset.status).toBe(200);
      const lockState = await memDb.checkAuthLockout("abdullah@shop.com", "10.0.0.77");
      expect(lockState.failedAttempts).toBe(0);
      expect(lockState.lockUntil).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      mockCookieJar.clear();
      process.env.MONGODB_URI = prevMongoUri;
      (globalThis as Record<string, unknown>).__aliemsDbAdapter = prevAdapter;
      (globalThis as Record<string, unknown>).__aliemsDbAdapterKey = prevAdapterKey;
    }
  }, 45_000);

  it("builds Stock-Only PDF data strictly excluding all cost/sale prices while preserving SKU, name, brand/category, and qtyOnHand", () => {
    const categories = [
      {
        id: "cat_fans",
        tenantId: "t_demo",
        name: "Ceiling Fans",
        slug: "ceiling-fans",
        description: "Fans",
        isDefault: true,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    const items = [
      {
        id: "itm_1",
        tenantId: "t_demo",
        categoryId: "cat_fans",
        sku: "PAK-CF-56",
        name: "Inverter Ceiling Fan 56-Inch",
        brand: "Pak Fan",
        unitCostPrice: 12345,
        targetSalePrice: 67890,
        qtyOnHand: 11,
        reorderLevel: 2,
        supplierRef: "Pak Suppliers",
        isDeleted: false,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "itm_2",
        tenantId: "t_demo",
        categoryId: "cat_fans",
        sku: "PAK-CF-48",
        name: "Classic Ceiling Fan 48-Inch",
        brand: "Pak Fan",
        unitCostPrice: 9999,
        targetSalePrice: 14444,
        qtyOnHand: 4,
        reorderLevel: 2,
        supplierRef: "Pak Suppliers",
        isDeleted: false,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "itm_deleted",
        tenantId: "t_demo",
        categoryId: "cat_fans",
        sku: "DEL-1",
        name: "Deleted Model",
        brand: "Pak Fan",
        unitCostPrice: 5555,
        targetSalePrice: 7777,
        qtyOnHand: 99,
        reorderLevel: 1,
        supplierRef: "None",
        isDeleted: true,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];

    const report = buildStockOnlyReportData({
      shopName: "Al-Noor Appliances",
      items,
      categories,
      selectedCategoryName: "Ceiling Fans",
      selectedBrandLabel: "Pak Fan",
      searchQuery: "Ceiling Fan",
      printDate: "2026-12-02",
    });

    expect(report.filterLabel).toBe(
      'Category: Ceiling Fans · Brand: Pak Fan · Search: "Ceiling Fan"',
    );
    expect(report.totalUniqueItems).toBe(2);
    expect(report.totalUnitsInStock).toBe(15);
    expect(report.rows).toEqual([
      {
        sno: 1,
        name: "Inverter Ceiling Fan 56-Inch",
        brandAndCategory: "Pak Fan / Ceiling Fans",
        sku: "PAK-CF-56",
        qtyOnHand: 11,
      },
      {
        sno: 2,
        name: "Classic Ceiling Fan 48-Inch",
        brandAndCategory: "Pak Fan / Ceiling Fans",
        sku: "PAK-CF-48",
        qtyOnHand: 4,
      },
    ]);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("12345");
    expect(serialized).not.toContain("67890");
    expect(serialized).not.toContain("9999");
    expect(serialized).not.toContain("14444");
    expect(serialized).not.toContain("unitCostPrice");
    expect(serialized).not.toContain("targetSalePrice");
    expect(serialized).not.toContain("unitSalePrice");
    expect(serialized).not.toContain("PKR");

    const pdfDoc = buildStockOnlyPdfDoc(report);
    expect(pdfDoc.getNumberOfPages()).toBeGreaterThanOrEqual(1);
    const pdfBytes = pdfDoc.output("arraybuffer");
    expect(pdfBytes.byteLength).toBeGreaterThan(2000);
    const pdfRaw = Buffer.from(pdfBytes).toString("latin1");
    expect(pdfRaw).not.toContain("12345");
    expect(pdfRaw).not.toContain("67890");
    expect(pdfRaw).not.toContain("PKR");
  });
});
