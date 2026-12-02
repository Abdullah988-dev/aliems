import crypto from "crypto";
import fs from "fs";
import path from "path";
import {
  buildBrandModelMatchKey,
  computeInventoryAssetValue,
  computeRestockValues,
  computeRunningReceivableBalance,
  computeSaleDispatch,
  computeWeeklyMetrics,
  getCurrentWeekLabel,
  normalizeStockMatchKey,
  parseOptionalPrice,
  recalculateLedgerAndSettlementSnapshots,
  roundMoney,
} from "@/lib/accounting";
import type {
  AdjustStockInput,
  ArchiveWeeklyCycleInput,
  CommitScannedBillInput,
  CommitScannedBillResult,
  CreateCategoryInput,
  CreateExpenseInput,
  CreateItemInput,
  CreateSupplierPaymentInput,
  DatabaseAdapter,
  EditLedgerEntryInput,
  EditSupplierPaymentInput,
  EditWeeklySettlementInput,
  RecordSaleInput,
  RecordSettlementInput,
  RegisterTenantInput,
  RestockItemInput,
  UpdateItemInput,
  UpdateTenantProfileInput,
  UpsertSupplierBalanceInput,
} from "@/lib/db/adapter";
import { hashPassword, verifyAccountPassword } from "@/lib/auth";
import {
  buildAuthLockoutKey,
  computeNextFailureLockout,
  evaluateLockoutState,
} from "@/lib/auth-lockout";
import { computeUpdatedSupplierBalance, normalizeScannedItem } from "@/lib/bill-helpers";
import {
  buildDedicatedTestingTenantBundle,
  buildDemoSeedDataset,
  OWNER_DEFAULT_EMAIL,
  OWNER_DEFAULT_PASSWORD,
  TEST_SANDBOX_EMAIL,
  TEST_SANDBOX_PASSWORD,
  type SeedDataset,
} from "@/lib/db/seed";
import { BUSINESS_PRESETS, slugifyCategory } from "@/lib/presets";
import { getMondayToSundayCycleBounds } from "@/lib/supplier-payment-helpers";
import type {
  AuditActionType,
  AuditLogEntry,
  AuditTargetType,
  AuthLockoutStatus,
  Category,
  InventoryItem,
  LedgerEntry,
  LedgerEntryType,
  ShopExpense,
  SupplierAccount,
  SupplierPaymentEntry,
  Tenant,
  TenantOverview,
  User,
  WeeklyCycle,
  WeeklySettlement,
  WorkspaceResetScope,
} from "@/types/domain";

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

function generateUniqueSku(
  prefix: string,
  existingSkus: Set<string>,
): string {
  const cleanPrefix = prefix.replace(/-+$/, "") || "SKU";
  let seq = 101;
  while (existingSkus.has(`${cleanPrefix}-${seq}`)) {
    seq += 1;
  }
  return `${cleanPrefix}-${seq}`;
}

function normalizeLegacyItem(raw: InventoryItem & { defaultSalePrice?: number | null }): InventoryItem {
  const { defaultSalePrice, ...rest } = raw;
  const resolvedTarget =
    rest.targetSalePrice !== undefined
      ? rest.targetSalePrice
      : defaultSalePrice !== undefined
        ? defaultSalePrice
        : null;
  return {
    ...rest,
    targetSalePrice: resolvedTarget,
  };
}

function resolveStoreFilePath(): string | null {
  const localDir = path.join(process.cwd(), ".data");
  try {
    fs.mkdirSync(localDir, { recursive: true });
    const testPath = path.join(localDir, ".write-check");
    fs.writeFileSync(testPath, "ok");
    fs.unlinkSync(testPath);
    return path.join(localDir, "aliems-store.json");
  } catch {
    try {
      const tmpPath = path.join("/tmp", "aliems-store.json");
      fs.writeFileSync(tmpPath, fs.existsSync(tmpPath) ? fs.readFileSync(tmpPath) : "");
      return tmpPath;
    } catch {
      return null;
    }
  }
}

export class MemoryJsonAdapter implements DatabaseAdapter {
  readonly mode = "fallback" as const;

  private data: SeedDataset | null = null;
  private filePath: string | null = null;
  private lock: Promise<void> = Promise.resolve();
  private customFilePath?: string;

  constructor(customFilePath?: string) {
    this.customFilePath = customFilePath;
  }

  private async withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private loadIfNeeded(): SeedDataset {
    if (this.data) return this.data;

    if (this.customFilePath) {
      this.filePath = this.customFilePath;
    } else if (process.env.NODE_ENV !== "test") {
      this.filePath = resolveStoreFilePath();
    }

    if (this.filePath && fs.existsSync(this.filePath)) {
      try {
        const raw = fs.readFileSync(this.filePath, "utf8");
        if (raw.trim()) {
          const parsed = JSON.parse(raw) as SeedDataset;
          if (Array.isArray(parsed.tenants) && Array.isArray(parsed.users)) {
            parsed.items = (parsed.items || []).map(normalizeLegacyItem);
            this.ensureDedicatedAccountsMemory(parsed);
            this.data = parsed;
            return this.data;
          }
        }
      } catch {
        // Fall through to seed
      }
    }

    this.data = buildDemoSeedDataset();
    this.persist();
    return this.data;
  }

  private ensureDedicatedAccountsMemory(parsed: SeedDataset): void {
    let changed = false;
    const testUser = parsed.users.find(
      (u) => u.email.trim().toLowerCase() === TEST_SANDBOX_EMAIL.toLowerCase(),
    );
    if (!testUser) {
      const bundle = buildDedicatedTestingTenantBundle();
      if (!parsed.tenants.some((t) => t.id === bundle.tenant.id)) {
        parsed.tenants.push(bundle.tenant);
        parsed.categories.push(...bundle.categories);
        parsed.items.push(...bundle.items);
        parsed.ledger.push(...bundle.ledger);
      }
      parsed.users.push(bundle.user);
      changed = true;
    } else if (
      !testUser.passwordHash?.startsWith("$2") ||
      !verifyAccountPassword(testUser, TEST_SANDBOX_PASSWORD)
    ) {
      testUser.passwordHash = hashPassword(TEST_SANDBOX_PASSWORD);
      changed = true;
    }

    const ownerUserExisting = parsed.users.find(
      (u) => u.email.trim().toLowerCase() === OWNER_DEFAULT_EMAIL.toLowerCase(),
    );
    if (!ownerUserExisting) {
      const seed = buildDemoSeedDataset();
      const ownerUser = seed.users.find(
        (u) => u.email.trim().toLowerCase() === OWNER_DEFAULT_EMAIL.toLowerCase(),
      );
      const ownerTenant = ownerUser
        ? seed.tenants.find((t) => t.id === ownerUser.tenantId)
        : undefined;
      if (ownerUser && ownerTenant) {
        if (!parsed.tenants.some((t) => t.id === ownerTenant.id)) {
          parsed.tenants.push(ownerTenant);
        }
        parsed.users.push(ownerUser);
        changed = true;
      }
    } else if (
      !ownerUserExisting.passwordHash?.startsWith("$2") ||
      !verifyAccountPassword(ownerUserExisting, OWNER_DEFAULT_PASSWORD)
    ) {
      ownerUserExisting.passwordHash = hashPassword(OWNER_DEFAULT_PASSWORD);
      changed = true;
    }

    if (changed) {
      this.data = parsed;
      this.persist();
    }
  }

  private persist(): void {
    if (!this.filePath || !this.data) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), "utf8");
    } catch {
      // Ignore write failures in read-only environments
    }
  }

  async ensureSeeded(): Promise<void> {
    await this.withLock(() => {
      this.loadIfNeeded();
    });
  }

  async findUserByEmail(email: string): Promise<User | null> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const norm = email.trim().toLowerCase();
      return db.users.find((u) => u.email.toLowerCase() === norm) ?? null;
    });
  }

  async findUserById(tenantId: string, userId: string): Promise<User | null> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      return db.users.find((u) => u.tenantId === tenantId && u.id === userId) ?? null;
    });
  }

  async findUserAuthRecord(params: {
    tenantId: string;
    userId?: string;
    email?: string;
  }): Promise<User | null> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (params.userId) {
        const byId = db.users.find(
          (u) => u.tenantId === params.tenantId && u.id === params.userId,
        );
        if (byId) return byId;
      }
      if (params.email) {
        const norm = params.email.trim().toLowerCase();
        const byEmail = db.users.find(
          (u) =>
            u.tenantId === params.tenantId &&
            u.email.trim().toLowerCase() === norm,
        );
        if (byEmail) return byEmail;
      }
      return null;
    });
  }

  async findTenantById(tenantId: string): Promise<Tenant | null> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      return db.tenants.find((t) => t.id === tenantId) ?? null;
    });
  }

  async listDemoTenants() {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      return db.tenants
        .filter((t) => t.id.startsWith("tenant_"))
        .map((t) => {
          const owner = db.users.find((u) => u.tenantId === t.id && u.role === "owner");
          return {
            tenantId: t.id,
            businessName: t.businessName,
            businessType: t.businessType,
            email: owner?.email ?? "",
          };
        })
        .filter((d) => Boolean(d.email));
    });
  }

  async registerTenant(input: RegisterTenantInput): Promise<{ tenant: Tenant; user: User }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const normEmail = input.email.trim().toLowerCase();
      if (db.users.some((u) => u.email.toLowerCase() === normEmail)) {
        throw new Error("An account with this email already exists.");
      }

      const nowIso = new Date().toISOString();
      const preset = BUSINESS_PRESETS[input.businessType];
      const tenantId = newId("ten");
      const userId = newId("usr");

      const tenant: Tenant = {
        id: tenantId,
        businessName: input.businessName.trim(),
        businessType: input.businessType,
        customBusinessLabel: input.customBusinessLabel?.trim() || undefined,
        currency: (input.currency || preset.defaultCurrency).trim().toUpperCase(),
        skuPrefix: preset.skuPrefix,
        createdAt: nowIso,
      };

      const user: User = {
        id: userId,
        tenantId,
        fullName: input.fullName.trim(),
        email: normEmail,
        passwordHash: input.passwordHash,
        role: "owner",
        createdAt: nowIso,
      };

      const rawCustomCats = (input.customCategories || [])
        .map((c) => c.trim())
        .filter(Boolean);

      const categorySeeds =
        rawCustomCats.length > 0
          ? rawCustomCats.map((name) => ({
              name,
              description: `${name} inventory category`,
            }))
          : preset.categories;

      const createdCategories: Category[] = categorySeeds.map((c) => ({
        id: newId("cat"),
        tenantId,
        name: c.name,
        slug: slugifyCategory(c.name) || newId("cat"),
        description: c.description,
        isDefault: true,
        createdAt: nowIso,
      }));

      const createdItems: InventoryItem[] = [];
      const createdLedger: LedgerEntry[] = [];

      if (input.includeStarterStock && preset.starterItems.length > 0) {
        let runningInv = 0;
        for (const s of preset.starterItems) {
          const cat =
            createdCategories.find((c) => c.name === s.categoryName) ??
            createdCategories[0];
          const item: InventoryItem = {
            id: newId("itm"),
            tenantId,
            categoryId: cat.id,
            sku: `${tenant.skuPrefix}-${s.skuSuffix}`,
            name: s.name,
            brand: s.brand,
            unitCostPrice: s.unitCostPrice,
            targetSalePrice: s.targetSalePrice ?? null,
            qtyOnHand: s.qtyOnHand,
            reorderLevel: s.reorderLevel,
            supplierRef: s.supplierRef,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          createdItems.push(item);

          const costDelta = roundMoney(item.qtyOnHand * item.unitCostPrice);
          runningInv = roundMoney(runningInv + costDelta);
          createdLedger.push({
            id: newId("led"),
            tenantId,
            type: "OPENING_STOCK",
            itemId: item.id,
            itemSku: item.sku,
            itemName: item.name,
            itemBrand: item.brand,
            quantity: item.qtyOnHand,
            unitCostPrice: item.unitCostPrice,
            inventoryCostDelta: costDelta,
            receivableDelta: 0,
            inventoryCostBalanceAfter: runningInv,
            receivableBalanceAfter: 0,
            reference: `INIT-${item.sku}`,
            notes: "Onboarding starter stock at cost",
            createdByUserId: userId,
            createdAt: nowIso,
          });
        }
      }

      db.tenants.push(tenant);
      db.users.push(user);
      db.categories.push(...createdCategories);
      db.items.push(...createdItems);
      db.ledger.push(...createdLedger);
      this.persist();

      return { tenant, user };
    });
  }

  async updateTenantProfile(input: UpdateTenantProfileInput): Promise<Tenant> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const tenant = db.tenants.find((t) => t.id === input.tenantId);
      if (!tenant) {
        throw new Error("Tenant workspace not found.");
      }

      if (input.businessName?.trim()) {
        tenant.businessName = input.businessName.trim();
      }
      if (input.businessType) {
        tenant.businessType = input.businessType;
        tenant.skuPrefix = BUSINESS_PRESETS[input.businessType].skuPrefix;
      }
      if (input.customBusinessLabel !== undefined) {
        tenant.customBusinessLabel = input.customBusinessLabel.trim() || undefined;
      }
      if (input.currency?.trim()) {
        tenant.currency = input.currency.trim().toUpperCase();
      }

      if (input.provisionPresetCategories && input.businessType) {
        const preset = BUSINESS_PRESETS[input.businessType];
        const existingSlugs = new Set(
          db.categories
            .filter((c) => c.tenantId === input.tenantId)
            .map((c) => c.slug),
        );
        const nowIso = new Date().toISOString();
        for (const cat of preset.categories) {
          const slug = slugifyCategory(cat.name);
          if (!existingSlugs.has(slug)) {
            db.categories.push({
              id: newId("cat"),
              tenantId: input.tenantId,
              name: cat.name,
              slug,
              description: cat.description,
              isDefault: true,
              createdAt: nowIso,
            });
          }
        }
      }

      this.persist();
      return { ...tenant };
    });
  }

  async getTenantOverview(tenantId: string, userId: string): Promise<TenantOverview | null> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const tenant = db.tenants.find((t) => t.id === tenantId);
      const user = db.users.find((u) => u.tenantId === tenantId && u.id === userId);
      if (!tenant || !user) return null;

      const categories = db.categories
        .filter((c) => c.tenantId === tenantId)
        .sort((a, b) => a.name.localeCompare(b.name));
      const items = db.items
        .filter((i) => i.tenantId === tenantId && !i.isDeleted)
        .sort((a, b) => a.name.localeCompare(b.name));
      const ledger = db.ledger
        .filter((l) => l.tenantId === tenantId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const settlements = db.settlements
        .filter((s) => s.tenantId === tenantId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const suppliers = (db.suppliers || [])
        .filter((s) => s.tenantId === tenantId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const expenses = (db.expenses || [])
        .filter((e) => e.tenantId === tenantId)
        .sort((a, b) =>
          `${b.expenseDate}|${b.createdAt}`.localeCompare(`${a.expenseDate}|${a.createdAt}`),
        );

      const activeCycle = this.ensureActiveWeeklyCycleMemory(db, tenantId);
      void activeCycle;
      const weeklyCycles = (db.weeklyCycles || [])
        .filter((c) => c.tenantId === tenantId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const supplierPayments = (db.supplierPayments || [])
        .filter((p) => p.tenantId === tenantId)
        .sort((a, b) =>
          `${b.paymentDate}|${b.createdAt}`.localeCompare(`${a.paymentDate}|${a.createdAt}`),
        );

      const metrics = computeWeeklyMetrics({ items, ledger, settlements, suppliers });
      const auditLogs =
        user.role === "owner"
          ? (db.auditLogs || [])
              .filter((a) => a.tenantId === tenantId)
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
              .slice(0, 100)
              .map((a) => ({ ...a }))
          : [];
      const { passwordHash: _ignored, ...safeUser } = user;
      void _ignored;

      return {
        tenant: { ...tenant },
        user: safeUser,
        storageMode: this.mode,
        metrics,
        categories,
        items,
        suppliers,
        ledger,
        settlements,
        expenses,
        weeklyCycles,
        supplierPayments,
        auditLogs,
      };
    });
  }

  private ensureActiveWeeklyCycleMemory(db: SeedDataset, tenantId: string): WeeklyCycle {
    if (!db.weeklyCycles) db.weeklyCycles = [];
    const active = db.weeklyCycles.find(
      (c) => c.tenantId === tenantId && c.status === "active",
    );
    if (active) return active;

    const bounds = getMondayToSundayCycleBounds();
    const cycle: WeeklyCycle = {
      id: newId("wkc"),
      tenantId,
      label: bounds.label,
      startDate: bounds.startDate,
      endDate: bounds.endDate,
      status: "active",
      createdAt: new Date().toISOString(),
    };
    db.weeklyCycles.push(cycle);
    this.persist();
    return cycle;
  }

  async createCategory(input: CreateCategoryInput): Promise<Category> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const name = input.name.trim();
      if (!name) throw new Error("Category name is required.");
      const slug = slugifyCategory(name) || newId("cat");
      const duplicate = db.categories.find(
        (c) => c.tenantId === input.tenantId && c.slug === slug,
      );
      if (duplicate) {
        throw new Error(`Category "${name}" already exists in this workspace.`);
      }
      const category: Category = {
        id: newId("cat"),
        tenantId: input.tenantId,
        name,
        slug,
        description: input.description?.trim() || `${name} stock category`,
        isDefault: false,
        createdAt: new Date().toISOString(),
      };
      db.categories.push(category);
      this.persist();
      return category;
    });
  }

  async deleteCategory(tenantId: string, categoryId: string): Promise<void> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const hasItems = db.items.some(
        (i) => i.tenantId === tenantId && i.categoryId === categoryId && !i.isDeleted,
      );
      if (hasItems) {
        throw new Error("Cannot delete a category that still contains active inventory items.");
      }
      const idx = db.categories.findIndex(
        (c) => c.tenantId === tenantId && c.id === categoryId,
      );
      if (idx === -1) {
        throw new Error("Category not found in this workspace.");
      }
      db.categories.splice(idx, 1);
      this.persist();
    });
  }

  async createInventoryItem(input: CreateItemInput): Promise<{
    item: InventoryItem;
    ledgerEntry: LedgerEntry | null;
  }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const cat = db.categories.find(
        (c) => c.tenantId === input.tenantId && c.id === input.categoryId,
      );
      if (!cat) {
        throw new Error("Selected category does not belong to this workspace.");
      }

      const tenant = db.tenants.find((t) => t.id === input.tenantId);
      const tenantItems = db.items.filter(
        (i) => i.tenantId === input.tenantId && !i.isDeleted,
      );
      const existingSkus = new Set(tenantItems.map((i) => i.sku.toUpperCase()));

      const rawSku = (input.sku ?? "").trim().toUpperCase();
      const normName = input.name.trim().toLowerCase();
      const normBrand = input.brand.trim().toLowerCase();

      if (!input.name.trim()) {
        throw new Error("Item name is required.");
      }
      if (!Number.isInteger(input.qtyOnHand) || input.qtyOnHand < 0) {
        throw new Error("Initial quantity must be a non-negative integer.");
      }
      if (!Number.isFinite(input.unitCostPrice) || input.unitCostPrice < 0) {
        throw new Error("Unit cost price must be a non-negative number.");
      }

      const tenantLedger = db.ledger.filter((l) => l.tenantId === input.tenantId);
      const currentInvValue = computeInventoryAssetValue(tenantItems);
      const currentReceivable = computeRunningReceivableBalance(tenantLedger);
      const nowIso = new Date().toISOString();

      const normNameKey = normalizeStockMatchKey(input.name);
      const normBrandKey = normalizeStockMatchKey(input.brand);
      const incomingBrandModel = buildBrandModelMatchKey(input.brand, input.name);

      const existingMatch = tenantItems.find((it) => {
        if (rawSku && !rawSku.endsWith("-") && it.sku.trim().toUpperCase() === rawSku) {
          return true;
        }
        if (it.categoryId !== input.categoryId) return false;
        const itName = normalizeStockMatchKey(it.name);
        const itBrand = normalizeStockMatchKey(it.brand);
        if (itName === normNameKey && itBrand === normBrandKey) return true;
        if (
          normBrandKey &&
          itBrand === normBrandKey &&
          buildBrandModelMatchKey(it.brand, it.name) === incomingBrandModel
        ) {
          return true;
        }
        return false;
      });

      if (existingMatch) {
        if (input.qtyOnHand <= 0) {
          throw new Error(
            `Matching SKU "${existingMatch.sku}" (${existingMatch.name}) already exists in your inventory.`,
          );
        }
        const prevCost = existingMatch.unitCostPrice;
        const incomingCost = roundMoney(input.unitCostPrice);
        const calc = computeRestockValues({
          item: existingMatch,
          addedQty: input.qtyOnHand,
          unitCostPrice: incomingCost,
          currentInventoryAssetValue: currentInvValue,
        });
        existingMatch.qtyOnHand = calc.newQtyOnHand;
        existingMatch.unitCostPrice = calc.newUnitCostPrice;
        existingMatch.updatedAt = nowIso;

        const ledgerEntry: LedgerEntry = {
          id: newId("led"),
          tenantId: input.tenantId,
          type: "STOCK_IN",
          itemId: existingMatch.id,
          itemSku: existingMatch.sku,
          itemName: existingMatch.name,
          itemBrand: existingMatch.brand,
          quantity: input.qtyOnHand,
          unitCostPrice: incomingCost,
          inventoryCostDelta: calc.costAddition,
          receivableDelta: 0,
          inventoryCostBalanceAfter: calc.newInventoryAssetValue,
          receivableBalanceAfter: currentReceivable,
          reference: `RST-${Date.now().toString().slice(-5)}`,
          notes:
            prevCost !== incomingCost
              ? `Merged +${input.qtyOnHand} units into ${existingMatch.sku} · Batch rate: ${incomingCost} (Prev cost: ${prevCost})`
              : `Merged +${input.qtyOnHand} units into matching existing SKU (${existingMatch.sku})`,
          createdByUserId: input.userId,
          createdAt: nowIso,
        };
        db.ledger.push(ledgerEntry);
        this.persist();
        return { item: { ...existingMatch }, ledgerEntry };
      }

      const sku =
        !rawSku || rawSku.endsWith("-")
          ? generateUniqueSku(rawSku || tenant?.skuPrefix || "SKU", existingSkus)
          : rawSku;
      const targetSalePrice = parseOptionalPrice(input.targetSalePrice);

      const item: InventoryItem = {
        id: newId("itm"),
        tenantId: input.tenantId,
        categoryId: input.categoryId,
        sku,
        name: input.name.trim(),
        brand: input.brand.trim(),
        unitCostPrice: roundMoney(input.unitCostPrice),
        targetSalePrice,
        qtyOnHand: input.qtyOnHand,
        reorderLevel: Math.max(0, Math.floor(input.reorderLevel)),
        supplierRef: input.supplierRef?.trim() || "DIRECT",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      db.items.push(item);

      let ledgerEntry: LedgerEntry | null = null;
      if (item.qtyOnHand > 0) {
        const costDelta = roundMoney(item.qtyOnHand * item.unitCostPrice);
        ledgerEntry = {
          id: newId("led"),
          tenantId: input.tenantId,
          type: "OPENING_STOCK",
          itemId: item.id,
          itemSku: item.sku,
          itemName: item.name,
          itemBrand: item.brand,
          quantity: item.qtyOnHand,
          unitCostPrice: item.unitCostPrice,
          inventoryCostDelta: costDelta,
          receivableDelta: 0,
          inventoryCostBalanceAfter: roundMoney(currentInvValue + costDelta),
          receivableBalanceAfter: currentReceivable,
          reference: `INIT-${item.sku}`,
          notes: `New SKU added (${item.qtyOnHand} units @ cost)`,
          createdByUserId: input.userId,
          createdAt: nowIso,
        };
        db.ledger.push(ledgerEntry);
      }

      this.persist();
      return { item: { ...item }, ledgerEntry };
    });
  }

  async updateInventoryItem(input: UpdateItemInput): Promise<{
    item: InventoryItem;
    ledgerEntry: LedgerEntry | null;
  }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const item = db.items.find(
        (i) => i.tenantId === input.tenantId && i.id === input.itemId && !i.isDeleted,
      );
      if (!item) {
        throw new Error("Inventory item not found in this workspace.");
      }

      if (input.categoryId !== undefined) {
        const cat = db.categories.find(
          (c) => c.tenantId === input.tenantId && c.id === input.categoryId,
        );
        if (!cat) {
          throw new Error("Selected category does not belong to this workspace.");
        }
        item.categoryId = input.categoryId;
      }

      if (input.sku !== undefined) {
        const nextSku = input.sku.trim().toUpperCase();
        if (!nextSku) throw new Error("SKU cannot be empty.");
        const dup = db.items.find(
          (i) =>
            i.tenantId === input.tenantId &&
            i.id !== item.id &&
            !i.isDeleted &&
            i.sku === nextSku,
        );
        if (dup) {
          throw new Error(`SKU "${nextSku}" is already assigned to another item.`);
        }
        item.sku = nextSku;
      }

      if (input.name !== undefined) {
        const nextName = input.name.trim();
        if (!nextName) throw new Error("Item name cannot be empty.");
        item.name = nextName;
      }

      if (input.brand !== undefined) {
        item.brand = input.brand.trim();
      }

      if (input.targetSalePrice !== undefined) {
        item.targetSalePrice = parseOptionalPrice(input.targetSalePrice);
      }

      if (input.reorderLevel !== undefined) {
        item.reorderLevel = Math.max(0, Math.floor(input.reorderLevel));
      }

      if (input.supplierRef !== undefined) {
        item.supplierRef = input.supplierRef.trim() || "DIRECT";
      }

      let ledgerEntry: LedgerEntry | null = null;
      const nowIso = new Date().toISOString();

      const oldCost = item.unitCostPrice;
      const oldQty = item.qtyOnHand;
      let nextCost = oldCost;
      let nextQty = oldQty;

      if (input.unitCostPrice !== undefined) {
        if (!Number.isFinite(input.unitCostPrice) || input.unitCostPrice < 0) {
          throw new Error("Unit cost price must be a non-negative number.");
        }
        nextCost = roundMoney(input.unitCostPrice);
      }

      if (input.qtyOnHand !== undefined) {
        if (!Number.isInteger(input.qtyOnHand) || input.qtyOnHand < 0) {
          throw new Error("Quantity on hand must be a non-negative integer.");
        }
        nextQty = input.qtyOnHand;
      }

      if (nextCost !== oldCost || nextQty !== oldQty) {
        const tenantItems = db.items.filter(
          (i) => i.tenantId === input.tenantId && !i.isDeleted,
        );
        const tenantLedger = db.ledger.filter((l) => l.tenantId === input.tenantId);
        const currentInvValue = computeInventoryAssetValue(tenantItems);
        const currentReceivable = computeRunningReceivableBalance(tenantLedger);

        const costDelta = roundMoney(nextQty * nextCost - oldQty * oldCost);
        item.unitCostPrice = nextCost;
        item.qtyOnHand = nextQty;

        if (costDelta !== 0 || nextQty !== oldQty) {
          const notesParts: string[] = [];
          if (nextQty !== oldQty) {
            notesParts.push(`Qty ${oldQty} -> ${nextQty}`);
          }
          if (nextCost !== oldCost) {
            notesParts.push(`Cost ${oldCost} -> ${nextCost}`);
          }

          ledgerEntry = {
            id: newId("led"),
            tenantId: input.tenantId,
            type: "STOCK_ADJUSTMENT",
            itemId: item.id,
            itemSku: item.sku,
            itemName: item.name,
            itemBrand: item.brand,
            quantity: Math.abs(nextQty - oldQty) || nextQty,
            unitCostPrice: nextCost,
            inventoryCostDelta: costDelta,
            receivableDelta: 0,
            inventoryCostBalanceAfter: roundMoney(currentInvValue + costDelta),
            receivableBalanceAfter: currentReceivable,
            reference: `UPD-${item.sku}`,
            notes: `SKU updated (${notesParts.join(" · ")})`,
            createdByUserId: input.userId,
            createdAt: nowIso,
          };
          db.ledger.push(ledgerEntry);
        }
      }

      item.updatedAt = nowIso;
      this.persist();
      return { item: { ...item }, ledgerEntry };
    });
  }

  async deleteInventoryItem(
    tenantId: string,
    userId: string,
    itemId: string,
  ): Promise<{ mode: "soft" | "hard" }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const idx = db.items.findIndex(
        (i) => i.tenantId === tenantId && i.id === itemId && !i.isDeleted,
      );
      if (idx === -1) {
        throw new Error("Inventory item not found in this workspace.");
      }

      const item = db.items[idx];
      const hasLedgerHistory = db.ledger.some(
        (l) => l.tenantId === tenantId && l.itemId === itemId,
      );

      if (!hasLedgerHistory && item.qtyOnHand === 0) {
        db.items.splice(idx, 1);
        this.persist();
        return { mode: "hard" };
      }

      const nowIso = new Date().toISOString();
      if (item.qtyOnHand > 0) {
        const tenantItems = db.items.filter(
          (i) => i.tenantId === tenantId && !i.isDeleted,
        );
        const tenantLedger = db.ledger.filter((l) => l.tenantId === tenantId);
        const currentInvValue = computeInventoryAssetValue(tenantItems);
        const currentReceivable = computeRunningReceivableBalance(tenantLedger);
        const costWriteOff = -roundMoney(item.qtyOnHand * item.unitCostPrice);

        db.ledger.push({
          id: newId("led"),
          tenantId,
          type: "STOCK_ADJUSTMENT",
          itemId: item.id,
          itemSku: item.sku,
          itemName: item.name,
          itemBrand: item.brand,
          quantity: item.qtyOnHand,
          unitCostPrice: item.unitCostPrice,
          inventoryCostDelta: costWriteOff,
          receivableDelta: 0,
          inventoryCostBalanceAfter: roundMoney(currentInvValue + costWriteOff),
          receivableBalanceAfter: currentReceivable,
          reference: `DEL-${item.sku}`,
          notes: `SKU archived (${item.qtyOnHand} units written off at cost; history preserved)`,
          createdByUserId: userId,
          createdAt: nowIso,
        });
        item.qtyOnHand = 0;
      }

      item.isDeleted = true;
      item.deletedAt = nowIso;
      item.updatedAt = nowIso;
      this.persist();
      return { mode: "soft" };
    });
  }

  async restockInventoryItem(input: RestockItemInput): Promise<{
    item: InventoryItem;
    ledgerEntry: LedgerEntry;
  }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const item = db.items.find(
        (i) => i.tenantId === input.tenantId && i.id === input.itemId && !i.isDeleted,
      );
      if (!item) {
        throw new Error("Inventory item not found in this workspace.");
      }

      const tenantItems = db.items.filter(
        (i) => i.tenantId === input.tenantId && !i.isDeleted,
      );
      const tenantLedger = db.ledger.filter((l) => l.tenantId === input.tenantId);
      const currentInvValue = computeInventoryAssetValue(tenantItems);
      const currentReceivable = computeRunningReceivableBalance(tenantLedger);

      const calc = computeRestockValues({
        item,
        addedQty: input.addedQty,
        unitCostPrice: input.unitCostPrice,
        currentInventoryAssetValue: currentInvValue,
      });

      const nowIso = new Date().toISOString();
      item.qtyOnHand = calc.newQtyOnHand;
      item.unitCostPrice = calc.newUnitCostPrice;
      item.updatedAt = nowIso;

      const ledgerEntry: LedgerEntry = {
        id: newId("led"),
        tenantId: input.tenantId,
        type: "STOCK_IN",
        itemId: item.id,
        itemSku: item.sku,
        itemName: item.name,
        itemBrand: item.brand,
        quantity: input.addedQty,
        unitCostPrice: roundMoney(input.unitCostPrice),
        inventoryCostDelta: calc.costAddition,
        receivableDelta: 0,
        inventoryCostBalanceAfter: calc.newInventoryAssetValue,
        receivableBalanceAfter: currentReceivable,
        reference: input.reference?.trim() || `RST-${Date.now().toString().slice(-5)}`,
        notes: input.notes?.trim() || `Restocked ${input.addedQty} units`,
        createdByUserId: input.userId,
        createdAt: nowIso,
      };
      db.ledger.push(ledgerEntry);
      this.persist();

      return { item: { ...item }, ledgerEntry };
    });
  }

  async adjustInventoryStock(input: AdjustStockInput): Promise<{
    item: InventoryItem;
    ledgerEntry: LedgerEntry;
  }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const item = db.items.find(
        (i) => i.tenantId === input.tenantId && i.id === input.itemId && !i.isDeleted,
      );
      if (!item) {
        throw new Error("Inventory item not found in this workspace.");
      }
      if (!Number.isInteger(input.qtyDelta) || input.qtyDelta === 0) {
        throw new Error("Adjustment quantity must be a non-zero integer.");
      }
      const nextQty = item.qtyOnHand + input.qtyDelta;
      if (nextQty < 0) {
        throw new Error("Stock adjustment cannot reduce quantity below zero.");
      }

      const tenantItems = db.items.filter(
        (i) => i.tenantId === input.tenantId && !i.isDeleted,
      );
      const tenantLedger = db.ledger.filter((l) => l.tenantId === input.tenantId);
      const currentInvValue = computeInventoryAssetValue(tenantItems);
      const currentReceivable = computeRunningReceivableBalance(tenantLedger);

      const costDelta = roundMoney(input.qtyDelta * item.unitCostPrice);
      const nowIso = new Date().toISOString();
      item.qtyOnHand = nextQty;
      item.updatedAt = nowIso;

      const ledgerEntry: LedgerEntry = {
        id: newId("led"),
        tenantId: input.tenantId,
        type: "STOCK_ADJUSTMENT",
        itemId: item.id,
        itemSku: item.sku,
        itemName: item.name,
        itemBrand: item.brand,
        quantity: Math.abs(input.qtyDelta),
        unitCostPrice: item.unitCostPrice,
        inventoryCostDelta: costDelta,
        receivableDelta: 0,
        inventoryCostBalanceAfter: roundMoney(currentInvValue + costDelta),
        receivableBalanceAfter: currentReceivable,
        reference: input.reference?.trim() || `ADJ-${Date.now().toString().slice(-5)}`,
        notes: input.notes.trim() || "Manual inventory audit adjustment",
        createdByUserId: input.userId,
        createdAt: nowIso,
      };
      db.ledger.push(ledgerEntry);
      this.persist();

      return { item: { ...item }, ledgerEntry };
    });
  }

  async recordSaleDispatch(input: RecordSaleInput): Promise<{
    item: InventoryItem;
    ledgerEntry: LedgerEntry;
  }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const item = db.items.find(
        (i) => i.tenantId === input.tenantId && i.id === input.itemId && !i.isDeleted,
      );
      if (!item) {
        throw new Error("Inventory item not found in this workspace.");
      }

      const tenantItems = db.items.filter(
        (i) => i.tenantId === input.tenantId && !i.isDeleted,
      );
      const tenantLedger = db.ledger.filter((l) => l.tenantId === input.tenantId);
      const currentInvValue = computeInventoryAssetValue(tenantItems);
      const currentReceivable = computeRunningReceivableBalance(tenantLedger);

      const calc = computeSaleDispatch({
        item,
        quantity: input.quantity,
        unitSalePrice: input.unitSalePrice,
        currentInventoryAssetValue: currentInvValue,
        currentRunningReceivableBalance: currentReceivable,
      });

      const nowIso = new Date().toISOString();
      item.qtyOnHand = calc.newQtyOnHand;
      item.updatedAt = nowIso;
      const customerName = input.customerName?.trim() || undefined;

      const ledgerEntry: LedgerEntry = {
        id: newId("led"),
        tenantId: input.tenantId,
        type: "SALE_DISPATCH",
        itemId: item.id,
        itemSku: item.sku,
        itemName: item.name,
        itemBrand: item.brand,
        partyName: customerName,
        quantity: input.quantity,
        unitCostPrice: item.unitCostPrice,
        unitSalePrice: roundMoney(input.unitSalePrice),
        inventoryCostDelta: -calc.costDeduction,
        receivableDelta: calc.receivableAddition,
        inventoryCostBalanceAfter: calc.newInventoryAssetValue,
        receivableBalanceAfter: calc.newRunningReceivableBalance,
        reference: input.reference?.trim() || `DSP-${Date.now().toString().slice(-5)}`,
        notes:
          input.notes?.trim() ||
          (customerName
            ? `Dispatched ${input.quantity}x ${item.sku} to ${customerName}`
            : `Dispatched ${input.quantity}x ${item.sku} (cost deducted, sale routed to receivable)`),
        createdByUserId: input.userId,
        createdAt: nowIso,
      };

      db.ledger.push(ledgerEntry);
      this.persist();

      return { item: { ...item }, ledgerEntry };
    });
  }

  async recordWeeklySettlement(input: RecordSettlementInput): Promise<{
    settlement: WeeklySettlement;
    ledgerEntry: LedgerEntry;
  }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const amount = roundMoney(input.settledAmount);
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error("Settlement amount must be greater than zero.");
      }

      const tenantItems = db.items.filter(
        (i) => i.tenantId === input.tenantId && !i.isDeleted,
      );
      const tenantLedger = db.ledger.filter((l) => l.tenantId === input.tenantId);
      const currentInvValue = computeInventoryAssetValue(tenantItems);
      const currentReceivable = computeRunningReceivableBalance(tenantLedger);

      if (amount > currentReceivable) {
        throw new Error(
          `Settlement amount (${amount}) exceeds running receivable balance (${currentReceivable}).`,
        );
      }

      const nowIso = new Date().toISOString();
      const nextReceivable = roundMoney(currentReceivable - amount);
      const weekLabel = input.weekLabel?.trim() || getCurrentWeekLabel();
      const recipientName = input.recipientName?.trim() || undefined;
      const ref = input.reference?.trim() || `STL-${Date.now().toString().slice(-5)}`;

      const settlement: WeeklySettlement = {
        id: newId("set"),
        tenantId: input.tenantId,
        weekLabel,
        recipientName,
        settledAmount: amount,
        receivableBefore: currentReceivable,
        receivableAfter: nextReceivable,
        settlementMethod: input.settlementMethod,
        reference: ref,
        notes: input.notes?.trim() || `Weekly settlement for ${weekLabel}`,
        createdByUserId: input.userId,
        createdAt: nowIso,
      };

      const ledgerEntry: LedgerEntry = {
        id: newId("led"),
        tenantId: input.tenantId,
        type: "WEEKLY_SETTLEMENT",
        partyName: recipientName,
        inventoryCostDelta: 0,
        receivableDelta: -amount,
        inventoryCostBalanceAfter: currentInvValue,
        receivableBalanceAfter: nextReceivable,
        reference: ref,
        notes: `${settlement.notes} (${input.settlementMethod.replace("_", " ")})`,
        createdByUserId: input.userId,
        createdAt: nowIso,
      };

      db.settlements.push(settlement);
      db.ledger.push(ledgerEntry);
      this.persist();

      return { settlement, ledgerEntry };
    });
  }

  async upsertSupplierBalance(input: UpsertSupplierBalanceInput): Promise<{
    supplier: SupplierAccount;
    ledgerEntry: LedgerEntry;
  }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (!Array.isArray(db.suppliers)) db.suppliers = [];

      const supplierName = input.supplierName.trim();
      if (!supplierName) throw new Error("Supplier name is required.");
      const supplierNameLower = supplierName.toLowerCase();

      const oldBalance = roundMoney(input.oldBalance);
      const currentBillAmount = roundMoney(input.currentBillAmount);
      if (!Number.isFinite(oldBalance) || oldBalance < 0) {
        throw new Error("Old balance must be a non-negative number.");
      }
      if (!Number.isFinite(currentBillAmount) || currentBillAmount < 0) {
        throw new Error("Current bill amount must be a non-negative number.");
      }

      const runningBalance = computeUpdatedSupplierBalance(oldBalance, currentBillAmount);
      const nowIso = new Date().toISOString();
      const billDate = input.billDate?.trim() || nowIso.slice(0, 10);

      let supplier = db.suppliers.find(
        (s) => s.tenantId === input.tenantId && s.supplierNameLower === supplierNameLower,
      );

      if (supplier) {
        supplier.supplierName = supplierName;
        supplier.oldBalance = oldBalance;
        supplier.lastBillAmount = currentBillAmount;
        supplier.runningBalance = runningBalance;
        supplier.billDate = billDate;
        supplier.notes = input.notes?.trim() || supplier.notes;
        supplier.updatedAt = nowIso;
      } else {
        supplier = {
          id: newId("sup"),
          tenantId: input.tenantId,
          supplierName,
          supplierNameLower,
          oldBalance,
          lastBillAmount: currentBillAmount,
          runningBalance,
          billDate,
          notes: input.notes?.trim() || undefined,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        db.suppliers.push(supplier);
      }

      const tenantItems = db.items.filter(
        (i) => i.tenantId === input.tenantId && !i.isDeleted,
      );
      const tenantLedger = db.ledger.filter((l) => l.tenantId === input.tenantId);
      const currentInvValue = computeInventoryAssetValue(tenantItems);
      const currentReceivable = computeRunningReceivableBalance(tenantLedger);

      const ledgerEntry: LedgerEntry = {
        id: newId("led"),
        tenantId: input.tenantId,
        type: "SUPPLIER_BALANCE",
        partyName: supplierName,
        inventoryCostDelta: 0,
        receivableDelta: 0,
        inventoryCostBalanceAfter: currentInvValue,
        receivableBalanceAfter: currentReceivable,
        reference: `SUP-${Date.now().toString().slice(-5)}`,
        notes: input.notes?.trim()
          ? `${input.notes.trim()} (Old: ${oldBalance} + Bill: ${currentBillAmount} = Updated: ${runningBalance})`
          : `Supplier balance updated (Old: ${oldBalance} + Bill: ${currentBillAmount} = ${runningBalance})`,
        billDate,
        createdByUserId: input.userId,
        createdAt: nowIso,
      };
      db.ledger.push(ledgerEntry);
      this.persist();

      return { supplier: { ...supplier }, ledgerEntry };
    });
  }

  async commitScannedBill(input: CommitScannedBillInput): Promise<CommitScannedBillResult> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (!Array.isArray(db.suppliers)) db.suppliers = [];
      if (!Array.isArray(input.items) || input.items.length === 0) {
        throw new Error("At least one bill item is required to commit to stock.");
      }

      const tenant = db.tenants.find((t) => t.id === input.tenantId);
      const supplierName = input.supplierName?.trim() || "";
      const billDate = input.billDate?.trim() || new Date().toISOString().slice(0, 10);
      const nowIso = new Date().toISOString();
      const billBatchId = newId("bill");

      let runningInv = computeInventoryAssetValue(
        db.items.filter((i) => i.tenantId === input.tenantId && !i.isDeleted),
      );
      const currentReceivable = computeRunningReceivableBalance(
        db.ledger.filter((l) => l.tenantId === input.tenantId),
      );

      let addedCount = 0;
      let updatedCount = 0;
      let createdCategoriesCount = 0;
      let billTotal = 0;

      const existingSkus = new Set(
        db.items
          .filter((i) => i.tenantId === input.tenantId && !i.isDeleted)
          .map((i) => i.sku.toUpperCase()),
      );

      for (let idx = 0; idx < input.items.length; idx++) {
        const norm = normalizeScannedItem(input.items[idx], idx);
        const qty = norm.quantity;
        const unitCost = roundMoney(norm.unitCost);
        const lineTotal = roundMoney(qty * unitCost);
        billTotal = roundMoney(billTotal + lineTotal);

        const normSku = norm.skuOrModel.trim().toUpperCase();
        const normNameKey = normalizeStockMatchKey(norm.itemName);
        const normCatKey = normalizeStockMatchKey(norm.category);
        const incomingBrandKey = normalizeStockMatchKey(
          (input.items[idx] as { brand?: string })?.brand,
        );
        const incomingBrandModel = buildBrandModelMatchKey(
          incomingBrandKey,
          norm.itemName,
        );
        const catSlug = slugifyCategory(norm.category) || "general";
        const matchedCat = db.categories.find(
          (c) =>
            c.tenantId === input.tenantId &&
            (c.slug === catSlug || normalizeStockMatchKey(c.name) === normCatKey),
        );

        const existingItem = db.items.find((i) => {
          if (i.tenantId !== input.tenantId || i.isDeleted) return false;
          if (normSku && i.sku.trim().toUpperCase() === normSku) return true;
          const itemNameKey = normalizeStockMatchKey(i.name);
          const itemBrandKey = normalizeStockMatchKey(i.brand);
          const sameCatOrGeneral =
            !matchedCat || normCatKey === "general" || i.categoryId === matchedCat.id;
          if (itemNameKey === normNameKey && sameCatOrGeneral) {
            if (!incomingBrandKey || itemBrandKey === incomingBrandKey) {
              return true;
            }
          }
          const itemBrandModel = buildBrandModelMatchKey(i.brand, i.name);
          if (
            itemBrandModel &&
            itemBrandModel === incomingBrandModel &&
            (sameCatOrGeneral || Boolean(itemBrandKey))
          ) {
            return true;
          }
          return false;
        });

        if (existingItem) {
          const prevCost = existingItem.unitCostPrice;
          const oldVal = roundMoney(existingItem.qtyOnHand * prevCost);
          const nextQty = existingItem.qtyOnHand + qty;
          const nextVal = roundMoney(nextQty * unitCost);
          const costDelta = roundMoney(nextVal - oldVal);

          existingItem.qtyOnHand = nextQty;
          existingItem.unitCostPrice = unitCost;
          if (supplierName) existingItem.supplierRef = supplierName;
          existingItem.updatedAt = nowIso;

          const rateNote =
            prevCost !== unitCost
              ? `Batch rate: ${unitCost} · Prev cost: ${prevCost}`
              : `@ ${unitCost}`;

          runningInv = roundMoney(runningInv + costDelta);
          db.ledger.push({
            id: newId("led"),
            tenantId: input.tenantId,
            type: "STOCK_IN",
            itemId: existingItem.id,
            itemSku: existingItem.sku,
            itemName: existingItem.name,
            itemBrand: existingItem.brand,
            partyName: supplierName || undefined,
            quantity: qty,
            unitCostPrice: unitCost,
            inventoryCostDelta: costDelta,
            receivableDelta: 0,
            inventoryCostBalanceAfter: runningInv,
            receivableBalanceAfter: currentReceivable,
            reference: `BILL-${existingItem.sku}`,
            notes: supplierName
              ? `Bill stock-in (+${qty} units · ${rateNote}) from ${supplierName}`
              : `Bill stock-in (+${qty} units · ${rateNote})`,
            billDate,
            billBatchId,
            createdByUserId: input.userId,
            createdAt: nowIso,
          });
          updatedCount += 1;
        } else {
          const catSlug = slugifyCategory(norm.category) || "general";
          let cat = db.categories.find(
            (c) =>
              c.tenantId === input.tenantId &&
              (c.slug === catSlug ||
                c.name.trim().toLowerCase() === norm.category.trim().toLowerCase()),
          );
          if (!cat) {
            cat = {
              id: newId("cat"),
              tenantId: input.tenantId,
              name: norm.category.trim() || "General",
              slug: catSlug,
              description: `${norm.category.trim() || "General"} inventory category`,
              isDefault: false,
              createdAt: nowIso,
            };
            db.categories.push(cat);
            createdCategoriesCount += 1;
          }

          const finalSku =
            !normSku || normSku.endsWith("-") || existingSkus.has(normSku)
              ? generateUniqueSku(normSku || tenant?.skuPrefix || "SKU", existingSkus)
              : normSku;
          existingSkus.add(finalSku);

          const newItem: InventoryItem = {
            id: newId("itm"),
            tenantId: input.tenantId,
            categoryId: cat.id,
            sku: finalSku,
            name: norm.itemName,
            brand: "",
            unitCostPrice: unitCost,
            targetSalePrice: null,
            qtyOnHand: qty,
            reorderLevel: 2,
            supplierRef: supplierName || "BILL-SCAN",
            isDeleted: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          db.items.push(newItem);

          const costDelta = roundMoney(qty * unitCost);
          runningInv = roundMoney(runningInv + costDelta);
          db.ledger.push({
            id: newId("led"),
            tenantId: input.tenantId,
            type: "STOCK_IN",
            itemId: newItem.id,
            itemSku: newItem.sku,
            itemName: newItem.name,
            itemBrand: newItem.brand,
            partyName: supplierName || undefined,
            quantity: qty,
            unitCostPrice: unitCost,
            inventoryCostDelta: costDelta,
            receivableDelta: 0,
            inventoryCostBalanceAfter: runningInv,
            receivableBalanceAfter: currentReceivable,
            reference: `BILL-${newItem.sku}`,
            notes: supplierName
              ? `New SKU from bill (${qty} units) · ${supplierName}`
              : `New SKU from bill (${qty} units)`,
            billDate,
            billBatchId,
            createdByUserId: input.userId,
            createdAt: nowIso,
          });
          addedCount += 1;
        }
      }

      let supplier: SupplierAccount | null = null;
      if (supplierName) {
        const lower = supplierName.toLowerCase();
        const existingSup = db.suppliers.find(
          (s) => s.tenantId === input.tenantId && s.supplierNameLower === lower,
        );
        const oldBalance =
          input.oldBalance !== undefined && Number.isFinite(input.oldBalance)
            ? roundMoney(input.oldBalance)
            : existingSup
              ? existingSup.runningBalance
              : 0;
        const runningBalance = computeUpdatedSupplierBalance(oldBalance, billTotal);

        if (existingSup) {
          existingSup.supplierName = supplierName;
          existingSup.oldBalance = oldBalance;
          existingSup.lastBillAmount = billTotal;
          existingSup.runningBalance = runningBalance;
          existingSup.billDate = billDate;
          existingSup.updatedAt = nowIso;
          supplier = { ...existingSup };
        } else {
          supplier = {
            id: newId("sup"),
            tenantId: input.tenantId,
            supplierName,
            supplierNameLower: lower,
            oldBalance,
            lastBillAmount: billTotal,
            runningBalance,
            billDate,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          db.suppliers.push(supplier);
        }

        db.ledger.push({
          id: newId("led"),
          tenantId: input.tenantId,
          type: "SUPPLIER_BALANCE",
          partyName: supplierName,
          inventoryCostDelta: 0,
          receivableDelta: 0,
          inventoryCostBalanceAfter: runningInv,
          receivableBalanceAfter: currentReceivable,
          reference: `BILL-${Date.now().toString().slice(-5)}`,
          notes: `Bill posted for ${supplierName} (Old: ${oldBalance} + Bill: ${billTotal} = Updated: ${runningBalance})`,
          billDate,
          billBatchId,
          createdByUserId: input.userId,
          createdAt: nowIso,
        });
      }

      this.persist();
      return {
        addedCount,
        updatedCount,
        createdCategoriesCount,
        billTotal,
        supplier,
      };
    });
  }

  async listExpenses(tenantId: string): Promise<ShopExpense[]> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      return (db.expenses || [])
        .filter((e) => e.tenantId === tenantId)
        .sort((a, b) =>
          `${b.expenseDate}|${b.createdAt}`.localeCompare(`${a.expenseDate}|${a.createdAt}`),
        )
        .map((e) => ({ ...e }));
    });
  }

  async createExpense(input: CreateExpenseInput): Promise<ShopExpense> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (!db.expenses) db.expenses = [];

      const title = input.title.trim();
      if (!title) throw new Error("Expense title is required.");
      const amount = roundMoney(input.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error("Expense amount must be greater than zero.");
      }

      const nowIso = new Date().toISOString();
      const expenseDate =
        input.expenseDate && /^\d{4}-\d{2}-\d{2}$/.test(input.expenseDate)
          ? input.expenseDate
          : nowIso.slice(0, 10);

      const expense: ShopExpense = {
        id: newId("exp"),
        tenantId: input.tenantId,
        title,
        category: input.category,
        amount,
        expenseDate,
        paymentMode: input.paymentMode,
        source: input.source,
        notes: input.notes?.trim() || undefined,
        createdByUserId: input.userId,
        createdAt: nowIso,
      };

      db.expenses.push(expense);
      this.persist();
      return { ...expense };
    });
  }

  async deleteExpense(tenantId: string, expenseId: string): Promise<void> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (!db.expenses) db.expenses = [];
      const idx = db.expenses.findIndex(
        (e) => e.tenantId === tenantId && e.id === expenseId,
      );
      if (idx === -1) {
        throw new Error("Expense record not found in this workspace.");
      }
      db.expenses.splice(idx, 1);
      this.persist();
    });
  }

  async listWeeklyCycles(tenantId: string): Promise<WeeklyCycle[]> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      this.ensureActiveWeeklyCycleMemory(db, tenantId);
      return (db.weeklyCycles || [])
        .filter((c) => c.tenantId === tenantId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((c) => ({ ...c }));
    });
  }

  async listSupplierPayments(tenantId: string): Promise<SupplierPaymentEntry[]> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      return (db.supplierPayments || [])
        .filter((p) => p.tenantId === tenantId)
        .sort((a, b) =>
          `${b.paymentDate}|${b.createdAt}`.localeCompare(`${a.paymentDate}|${a.createdAt}`),
        )
        .map((p) => ({ ...p }));
    });
  }

  async createSupplierPayment(
    input: CreateSupplierPaymentInput,
  ): Promise<SupplierPaymentEntry> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (!db.supplierPayments) db.supplierPayments = [];
      if (!Array.isArray(db.suppliers)) db.suppliers = [];

      const rawPartyName = input.partyName.trim();
      if (!rawPartyName && !input.supplierId) {
        throw new Error("Supplier / Party name is required.");
      }
      const amount = roundMoney(input.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error("Payment amount must be greater than zero.");
      }

      let linkedSupplier: SupplierAccount | undefined;
      if (input.supplierId) {
        linkedSupplier = db.suppliers.find(
          (s) => s.tenantId === input.tenantId && s.id === input.supplierId,
        );
        if (!linkedSupplier) {
          throw new Error("Selected supplier was not found in this workspace.");
        }
      } else if (rawPartyName) {
        const lower = rawPartyName.toLowerCase();
        linkedSupplier = db.suppliers.find(
          (s) => s.tenantId === input.tenantId && s.supplierNameLower === lower,
        );
      }

      const partyName = linkedSupplier ? linkedSupplier.supplierName : rawPartyName;
      if (!partyName) {
        throw new Error("Supplier / Party name is required.");
      }

      const activeCycle = this.ensureActiveWeeklyCycleMemory(db, input.tenantId);
      const targetCycle = input.weekCycleId
        ? (db.weeklyCycles || []).find(
            (c) => c.tenantId === input.tenantId && c.id === input.weekCycleId,
          ) ?? null
        : activeCycle;

      if (!targetCycle) {
        throw new Error("Selected weekly cycle does not exist in this workspace.");
      }

      const nowIso = new Date().toISOString();
      const paymentDate =
        input.paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(input.paymentDate)
          ? input.paymentDate
          : nowIso.slice(0, 10);

      let balanceBefore: number | undefined;
      let balanceAfter: number | undefined;
      if (linkedSupplier) {
        balanceBefore = roundMoney(linkedSupplier.runningBalance);
        balanceAfter = roundMoney(balanceBefore - amount);
        linkedSupplier.runningBalance = balanceAfter;
        linkedSupplier.updatedAt = nowIso;
      }

      const entryId = newId("spay");
      const entry: SupplierPaymentEntry = {
        id: entryId,
        tenantId: input.tenantId,
        ...(linkedSupplier
          ? {
              supplierId: linkedSupplier.id,
              balanceBefore,
              balanceAfter,
            }
          : {}),
        partyName,
        amount,
        paymentDate,
        paymentMode: input.paymentMode === "Bank / Online" ? "Bank / Online" : "Cash",
        notes: input.notes?.trim() || undefined,
        weekCycleId: targetCycle.id,
        archived: targetCycle.status === "archived",
        createdByUserId: input.userId,
        createdAt: nowIso,
      };

      db.supplierPayments.push(entry);

      if (linkedSupplier) {
        const tenantItems = db.items.filter(
          (i) => i.tenantId === input.tenantId && !i.isDeleted,
        );
        const tenantLedger = db.ledger.filter((l) => l.tenantId === input.tenantId);
        const currentInvValue = computeInventoryAssetValue(tenantItems);
        const currentReceivable = computeRunningReceivableBalance(tenantLedger);
        db.ledger.push({
          id: newId("led"),
          tenantId: input.tenantId,
          type: "SUPPLIER_BALANCE",
          partyName,
          inventoryCostDelta: 0,
          receivableDelta: 0,
          inventoryCostBalanceAfter: currentInvValue,
          receivableBalanceAfter: currentReceivable,
          reference: `SPAY-${entryId.slice(-5).toUpperCase()}`,
          notes: `Outgoing supplier payment (${entry.paymentMode}) of ${amount} to ${partyName} (Before: ${balanceBefore} → Remaining: ${balanceAfter})${entry.notes ? ` · ${entry.notes}` : ""}`,
          billDate: paymentDate,
          createdByUserId: input.userId,
          createdAt: nowIso,
        });
      }

      this.persist();
      return { ...entry };
    });
  }

  async listAuditLogs(tenantId: string, limit = 100): Promise<AuditLogEntry[]> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      return (db.auditLogs || [])
        .filter((a) => a.tenantId === tenantId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, Math.max(1, Math.min(250, limit)))
        .map((a) => ({ ...a }));
    });
  }

  private pushAuditLogMemory(
    db: SeedDataset,
    params: {
      tenantId: string;
      userId?: string;
      action: AuditActionType;
      targetType: AuditTargetType;
      targetId: string;
      targetReference?: string;
      summary: string;
      oldValues: Record<string, unknown>;
      newValues: Record<string, unknown>;
    },
  ): AuditLogEntry {
    if (!db.auditLogs) db.auditLogs = [];
    const actor = params.userId
      ? db.users.find((u) => u.tenantId === params.tenantId && u.id === params.userId)
      : undefined;

    const entry: AuditLogEntry = {
      id: newId("aud"),
      tenantId: params.tenantId,
      action: params.action,
      targetType: params.targetType,
      targetId: params.targetId,
      targetReference: params.targetReference,
      summary: params.summary,
      actorUserId: params.userId || "system",
      actorEmail: actor?.email || "owner@workspace",
      actorName: actor?.fullName || "Owner",
      oldValues: params.oldValues,
      newValues: params.newValues,
      createdAt: new Date().toISOString(),
    };
    db.auditLogs.push(entry);
    return { ...entry };
  }

  private recalculateTenantSnapshotsMemory(db: SeedDataset, tenantId: string): void {
    const tenantLedger = db.ledger.filter((l) => l.tenantId === tenantId);
    const tenantSettlements = db.settlements.filter((s) => s.tenantId === tenantId);
    const recalculated = recalculateLedgerAndSettlementSnapshots(
      tenantLedger,
      tenantSettlements,
    );

    const ledgerMap = new Map(recalculated.ledger.map((l) => [l.id, l]));
    for (let i = 0; i < db.ledger.length; i++) {
      const updated = ledgerMap.get(db.ledger[i].id);
      if (updated) {
        db.ledger[i] = updated;
      }
    }

    const stlMap = new Map(recalculated.settlements.map((s) => [s.id, s]));
    for (let i = 0; i < db.settlements.length; i++) {
      const updated = stlMap.get(db.settlements[i].id);
      if (updated) {
        db.settlements[i] = updated;
      }
    }
  }

  async editSupplierPayment(
    input: EditSupplierPaymentInput,
  ): Promise<{ payment: SupplierPaymentEntry; auditLog: AuditLogEntry }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (!db.supplierPayments) db.supplierPayments = [];
      if (!Array.isArray(db.suppliers)) db.suppliers = [];

      const idx = db.supplierPayments.findIndex(
        (p) => p.tenantId === input.tenantId && p.id === input.paymentId,
      );
      if (idx === -1) {
        throw new Error("Supplier payment record not found in this workspace.");
      }

      const existing = db.supplierPayments[idx];
      const rawPartyName = input.partyName.trim();
      if (!rawPartyName && !input.supplierId) {
        throw new Error("Supplier / Party name is required.");
      }
      const nextAmount = roundMoney(input.amount);
      if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
        throw new Error("Payment amount must be greater than zero.");
      }

      const oldValues = {
        supplierId: existing.supplierId ?? null,
        partyName: existing.partyName,
        amount: existing.amount,
        paymentDate: existing.paymentDate,
        paymentMode: existing.paymentMode,
        notes: existing.notes || "",
      };

      const nowIso = new Date().toISOString();

      // Reverse prior deduction if previously linked
      let oldSup: SupplierAccount | undefined;
      if (existing.supplierId) {
        oldSup = db.suppliers.find(
          (s) => s.tenantId === input.tenantId && s.id === existing.supplierId,
        );
        if (oldSup) {
          oldSup.runningBalance = roundMoney(oldSup.runningBalance + existing.amount);
          oldSup.updatedAt = nowIso;
        }
      }

      let nextSup: SupplierAccount | undefined;
      if (input.supplierId) {
        nextSup = db.suppliers.find(
          (s) => s.tenantId === input.tenantId && s.id === input.supplierId,
        );
        if (!nextSup) {
          // Rollback
          if (oldSup) {
            oldSup.runningBalance = roundMoney(oldSup.runningBalance - existing.amount);
          }
          throw new Error("Selected supplier was not found in this workspace.");
        }
      } else if (rawPartyName) {
        const lower = rawPartyName.toLowerCase();
        nextSup = db.suppliers.find(
          (s) => s.tenantId === input.tenantId && s.supplierNameLower === lower,
        );
      }

      const nextPartyName = nextSup ? nextSup.supplierName : rawPartyName;
      const nextDate =
        input.paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(input.paymentDate)
          ? input.paymentDate
          : existing.paymentDate;
      const nextMode: SupplierPaymentEntry["paymentMode"] =
        input.paymentMode === "Bank / Online" ? "Bank / Online" : "Cash";
      const nextNotes = input.notes?.trim() || undefined;

      let balanceBefore: number | undefined;
      let balanceAfter: number | undefined;
      if (nextSup) {
        balanceBefore = roundMoney(nextSup.runningBalance);
        balanceAfter = roundMoney(balanceBefore - nextAmount);
        nextSup.runningBalance = balanceAfter;
        nextSup.updatedAt = nowIso;
      }

      const updated: SupplierPaymentEntry = {
        ...existing,
        supplierId: nextSup?.id,
        balanceBefore,
        balanceAfter,
        partyName: nextPartyName,
        amount: nextAmount,
        paymentDate: nextDate,
        paymentMode: nextMode,
        notes: nextNotes,
      };
      db.supplierPayments[idx] = updated;

      const spayRef = `SPAY-${existing.id.slice(-5).toUpperCase()}`;
      const spayLedger = db.ledger.find(
        (l) => l.tenantId === input.tenantId && l.reference === spayRef,
      );
      if (spayLedger) {
        spayLedger.partyName = nextPartyName;
        spayLedger.billDate = nextDate;
        spayLedger.notes = nextSup
          ? `Outgoing supplier payment (${nextMode}) of ${nextAmount} to ${nextPartyName} (Before: ${balanceBefore} → Remaining: ${balanceAfter})${nextNotes ? ` · ${nextNotes}` : ""}`
          : `Outgoing supplier payment (${nextMode}) of ${nextAmount} to ${nextPartyName}${nextNotes ? ` · ${nextNotes}` : ""}`;
      }

      const auditLog = this.pushAuditLogMemory(db, {
        tenantId: input.tenantId,
        userId: input.userId,
        action: "EDIT",
        targetType: "supplier_payment",
        targetId: existing.id,
        targetReference: spayRef,
        summary: `Edited supplier payment to ${nextPartyName}: ${existing.amount} → ${nextAmount} (${nextMode})`,
        oldValues,
        newValues: {
          supplierId: updated.supplierId ?? null,
          partyName: updated.partyName,
          amount: updated.amount,
          paymentDate: updated.paymentDate,
          paymentMode: updated.paymentMode,
          notes: updated.notes || "",
        },
      });

      this.persist();
      return { payment: { ...updated }, auditLog };
    });
  }

  async deleteSupplierPayment(
    tenantId: string,
    paymentId: string,
    actorUserId?: string,
  ): Promise<void> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (!db.supplierPayments) db.supplierPayments = [];
      if (!Array.isArray(db.suppliers)) db.suppliers = [];
      const idx = db.supplierPayments.findIndex(
        (p) => p.tenantId === tenantId && p.id === paymentId,
      );
      if (idx === -1) {
        throw new Error("Supplier payment record not found in this workspace.");
      }
      const existing = db.supplierPayments[idx];
      db.supplierPayments.splice(idx, 1);

      if (existing.supplierId) {
        const linkedSupplier = db.suppliers.find(
          (s) => s.tenantId === tenantId && s.id === existing.supplierId,
        );
        if (linkedSupplier) {
          linkedSupplier.runningBalance = roundMoney(
            linkedSupplier.runningBalance + existing.amount,
          );
          linkedSupplier.updatedAt = new Date().toISOString();
        }
      }

      this.pushAuditLogMemory(db, {
        tenantId,
        userId: actorUserId,
        action: "DELETE",
        targetType: "supplier_payment",
        targetId: paymentId,
        targetReference: `SPAY-${paymentId.slice(-5).toUpperCase()}`,
        summary: `Deleted supplier payment of ${existing.amount} to ${existing.partyName}`,
        oldValues: {
          partyName: existing.partyName,
          amount: existing.amount,
          paymentDate: existing.paymentDate,
          paymentMode: existing.paymentMode,
          supplierId: existing.supplierId ?? null,
        },
        newValues: {},
      });

      this.persist();
    });
  }

  async editLedgerEntry(
    input: EditLedgerEntryInput,
  ): Promise<{ ledgerEntry: LedgerEntry; auditLog: AuditLogEntry }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const idx = db.ledger.findIndex(
        (l) => l.tenantId === input.tenantId && l.id === input.entryId,
      );
      if (idx === -1) {
        throw new Error("Ledger entry not found in this workspace.");
      }
      const entry = db.ledger[idx];

      const oldValues: Record<string, unknown> = {
        type: entry.type,
        itemId: entry.itemId ?? null,
        itemSku: entry.itemSku ?? null,
        itemName: entry.itemName ?? null,
        quantity: entry.quantity ?? null,
        unitCostPrice: entry.unitCostPrice ?? null,
        unitSalePrice: entry.unitSalePrice ?? null,
        inventoryCostDelta: entry.inventoryCostDelta,
        receivableDelta: entry.receivableDelta,
        partyName: entry.partyName ?? "",
        reference: entry.reference,
        notes: entry.notes,
        date: (entry.billDate || entry.createdAt).slice(0, 10),
      };

      const originalRef = entry.reference;
      const originalCreatedAt = entry.createdAt;
      const nowIso = new Date().toISOString();
      const updated: LedgerEntry = { ...entry };

      if (entry.type === "SALE_DISPATCH") {
        const oldQty = entry.quantity ?? 1;
        const nextQty =
          input.quantity !== undefined
            ? Math.max(1, Math.round(input.quantity))
            : oldQty;
        const oldSalePrice = entry.unitSalePrice ?? 0;
        const nextSalePrice =
          input.unitSalePrice !== undefined
            ? roundMoney(input.unitSalePrice)
            : oldSalePrice;
        const nextItemId = input.itemId || entry.itemId;
        if (!nextItemId) {
          throw new Error("Sale entry must reference an inventory SKU.");
        }

        const nextItem = db.items.find(
          (i) => i.tenantId === input.tenantId && i.id === nextItemId && !i.isDeleted,
        );
        if (!nextItem) {
          throw new Error("Selected inventory SKU was not found in this workspace.");
        }

        let unitCost = entry.unitCostPrice ?? nextItem.unitCostPrice;
        if (nextItem.id === entry.itemId) {
          const stockDelta = oldQty - nextQty;
          if (nextItem.qtyOnHand + stockDelta < 0) {
            throw new Error(
              `Insufficient stock for ${nextItem.sku} (${nextItem.name}): only ${nextItem.qtyOnHand} left in inventory.`,
            );
          }
          if (stockDelta !== 0) {
            nextItem.qtyOnHand += stockDelta;
            nextItem.updatedAt = nowIso;
          }
        } else {
          if (nextItem.qtyOnHand < nextQty) {
            throw new Error(
              `Insufficient stock for ${nextItem.sku} (${nextItem.name}): requested ${nextQty}, available ${nextItem.qtyOnHand}.`,
            );
          }
          nextItem.qtyOnHand -= nextQty;
          nextItem.updatedAt = nowIso;

          if (entry.itemId && oldQty > 0) {
            const oldItem = db.items.find(
              (i) => i.tenantId === input.tenantId && i.id === entry.itemId,
            );
            if (oldItem) {
              oldItem.qtyOnHand += oldQty;
              oldItem.updatedAt = nowIso;
            }
          }
          unitCost = nextItem.unitCostPrice;
        }

        updated.itemId = nextItem.id;
        updated.itemSku = nextItem.sku;
        updated.itemName = nextItem.name;
        updated.itemBrand = nextItem.brand;
        updated.quantity = nextQty;
        updated.unitCostPrice = unitCost;
        updated.unitSalePrice = nextSalePrice;
        updated.inventoryCostDelta = -roundMoney(nextQty * unitCost);
        updated.receivableDelta = roundMoney(nextQty * nextSalePrice);
      } else if (
        (entry.type === "STOCK_IN" || entry.type === "OPENING_STOCK") &&
        entry.itemId
      ) {
        const oldQty = entry.quantity ?? 0;
        const nextQty =
          input.quantity !== undefined
            ? Math.max(1, Math.round(input.quantity))
            : oldQty;
        const unitCost =
          input.unitCostPrice !== undefined
            ? roundMoney(input.unitCostPrice)
            : entry.unitCostPrice ?? 0;

        if (nextQty !== oldQty) {
          const item = db.items.find(
            (i) => i.tenantId === input.tenantId && i.id === entry.itemId && !i.isDeleted,
          );
          if (!item) {
            throw new Error("Linked inventory SKU was deleted; cannot change quantity.");
          }
          const qtyDelta = nextQty - oldQty;
          if (item.qtyOnHand + qtyDelta < 0) {
            throw new Error(
              `Cannot reduce stock-in quantity below zero remaining stock (${item.qtyOnHand} pcs currently left).`,
            );
          }
          item.qtyOnHand += qtyDelta;
          item.updatedAt = nowIso;
        }

        updated.quantity = nextQty;
        updated.unitCostPrice = unitCost;
        updated.inventoryCostDelta = roundMoney(nextQty * unitCost);
      } else if (entry.type === "WEEKLY_SETTLEMENT") {
        const nextSettled =
          input.settledAmount !== undefined
            ? roundMoney(input.settledAmount)
            : roundMoney(Math.abs(entry.receivableDelta));
        if (!Number.isFinite(nextSettled) || nextSettled <= 0) {
          throw new Error("Settlement amount must be greater than zero.");
        }
        updated.receivableDelta = -nextSettled;
      }

      if (input.partyName !== undefined) {
        updated.partyName = input.partyName.trim() || undefined;
      }
      if (input.reference !== undefined && input.reference.trim()) {
        updated.reference = input.reference.trim();
      }
      if (input.notes !== undefined) {
        updated.notes = input.notes.trim() || entry.notes;
      }
      if (input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
        updated.billDate = input.date;
        updated.createdAt = `${input.date}${entry.createdAt.slice(10) || "T12:00:00.000Z"}`;
      }

      db.ledger[idx] = updated;

      if (entry.type === "WEEKLY_SETTLEMENT") {
        const linkedStl =
          db.settlements.find(
            (s) =>
              s.tenantId === input.tenantId &&
              s.reference === originalRef &&
              s.createdAt === originalCreatedAt,
          ) ??
          db.settlements.find(
            (s) => s.tenantId === input.tenantId && s.reference === originalRef,
          );
        if (linkedStl) {
          linkedStl.settledAmount = roundMoney(Math.abs(updated.receivableDelta));
          linkedStl.recipientName = updated.partyName;
          linkedStl.reference = updated.reference;
          linkedStl.notes = updated.notes;
          linkedStl.createdAt = updated.createdAt;
        }
      }

      this.recalculateTenantSnapshotsMemory(db, input.tenantId);
      const finalEntry = db.ledger.find((l) => l.id === input.entryId) ?? updated;

      const auditLog = this.pushAuditLogMemory(db, {
        tenantId: input.tenantId,
        userId: input.userId,
        action: "EDIT",
        targetType: entry.type === "SALE_DISPATCH" ? "sale_dispatch" : "ledger_entry",
        targetId: input.entryId,
        targetReference: finalEntry.reference,
        summary: `Edited ${finalEntry.type} (${finalEntry.reference})`,
        oldValues,
        newValues: {
          type: finalEntry.type,
          itemId: finalEntry.itemId ?? null,
          itemSku: finalEntry.itemSku ?? null,
          itemName: finalEntry.itemName ?? null,
          quantity: finalEntry.quantity ?? null,
          unitCostPrice: finalEntry.unitCostPrice ?? null,
          unitSalePrice: finalEntry.unitSalePrice ?? null,
          inventoryCostDelta: finalEntry.inventoryCostDelta,
          receivableDelta: finalEntry.receivableDelta,
          partyName: finalEntry.partyName ?? "",
          reference: finalEntry.reference,
          notes: finalEntry.notes,
          date: (finalEntry.billDate || finalEntry.createdAt).slice(0, 10),
        },
      });

      this.persist();
      return { ledgerEntry: { ...finalEntry }, auditLog };
    });
  }

  async deleteLedgerEntry(input: {
    tenantId: string;
    userId: string;
    entryId: string;
    expectedType?: LedgerEntryType;
  }): Promise<{ auditLog: AuditLogEntry; restoredQty?: number }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const idx = db.ledger.findIndex(
        (l) => l.tenantId === input.tenantId && l.id === input.entryId,
      );
      if (idx === -1) {
        throw new Error("Ledger entry not found in this workspace.");
      }
      const entry = db.ledger[idx];
      if (input.expectedType && entry.type !== input.expectedType) {
        throw new Error(
          input.expectedType === "SALE_DISPATCH"
            ? "Sale record not found in this workspace."
            : "Matching ledger entry type not found in this workspace.",
        );
      }
      const nowIso = new Date().toISOString();
      let restoredQty = 0;

      if (entry.type === "SALE_DISPATCH" && entry.itemId && (entry.quantity ?? 0) > 0) {
        restoredQty = entry.quantity ?? 0;
        const item = db.items.find(
          (i) => i.tenantId === input.tenantId && i.id === entry.itemId,
        );
        if (item) {
          item.qtyOnHand += restoredQty;
          item.updatedAt = nowIso;
        }
      } else if (
        (entry.type === "STOCK_IN" || entry.type === "OPENING_STOCK") &&
        entry.itemId &&
        (entry.quantity ?? 0) > 0
      ) {
        const qty = entry.quantity ?? 0;
        const item = db.items.find(
          (i) => i.tenantId === input.tenantId && i.id === entry.itemId && !i.isDeleted,
        );
        if (item) {
          if (item.qtyOnHand < qty) {
            throw new Error(
              `Cannot delete stock-in record for ${item.sku}: ${qty - item.qtyOnHand} unit(s) already sold.`,
            );
          }
          item.qtyOnHand -= qty;
          item.updatedAt = nowIso;
        }
      } else if (entry.type === "WEEKLY_SETTLEMENT") {
        const stlIdx = db.settlements.findIndex(
          (s) =>
            s.tenantId === input.tenantId &&
            s.reference === entry.reference &&
            s.createdAt === entry.createdAt,
        );
        if (stlIdx !== -1) {
          db.settlements.splice(stlIdx, 1);
        }
      }

      db.ledger.splice(idx, 1);
      this.recalculateTenantSnapshotsMemory(db, input.tenantId);

      const summary =
        entry.type === "SALE_DISPATCH"
          ? `Returned / Deleted Sale (${entry.reference}) · Restored +${restoredQty} units to ${entry.itemSku || entry.itemName || "inventory"}`
          : `Deleted ${entry.type} (${entry.reference})`;

      const auditLog = this.pushAuditLogMemory(db, {
        tenantId: input.tenantId,
        userId: input.userId,
        action: "DELETE",
        targetType: entry.type === "SALE_DISPATCH" ? "sale_dispatch" : "ledger_entry",
        targetId: input.entryId,
        targetReference: entry.reference,
        summary,
        oldValues: {
          type: entry.type,
          itemSku: entry.itemSku ?? null,
          itemName: entry.itemName ?? null,
          quantity: entry.quantity ?? null,
          unitSalePrice: entry.unitSalePrice ?? null,
          inventoryCostDelta: entry.inventoryCostDelta,
          receivableDelta: entry.receivableDelta,
          partyName: entry.partyName ?? "",
        },
        newValues: entry.type === "SALE_DISPATCH" ? { restoredQty } : {},
      });

      this.persist();
      return { auditLog, restoredQty };
    });
  }

  async editWeeklySettlement(
    input: EditWeeklySettlementInput,
  ): Promise<{ settlement: WeeklySettlement; auditLog: AuditLogEntry }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const stl = db.settlements.find(
        (s) => s.tenantId === input.tenantId && s.id === input.settlementId,
      );
      if (!stl) {
        throw new Error("Weekly settlement not found in this workspace.");
      }

      const nextAmount = roundMoney(input.settledAmount);
      if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
        throw new Error("Settlement amount must be greater than zero.");
      }

      const oldValues: Record<string, unknown> = {
        settledAmount: stl.settledAmount,
        recipientName: stl.recipientName ?? "",
        settlementMethod: stl.settlementMethod,
        weekLabel: stl.weekLabel,
        reference: stl.reference,
        notes: stl.notes,
        date: stl.createdAt.slice(0, 10),
      };

      const originalRef = stl.reference;
      const originalCreatedAt = stl.createdAt;

      const linkedLedger =
        db.ledger.find(
          (l) =>
            l.tenantId === input.tenantId &&
            l.type === "WEEKLY_SETTLEMENT" &&
            l.reference === originalRef &&
            l.createdAt === originalCreatedAt,
        ) ??
        db.ledger.find(
          (l) =>
            l.tenantId === input.tenantId &&
            l.type === "WEEKLY_SETTLEMENT" &&
            l.reference === originalRef,
        );

      stl.settledAmount = nextAmount;
      if (input.recipientName !== undefined) {
        stl.recipientName = input.recipientName.trim() || undefined;
      }
      if (input.settlementMethod !== undefined) {
        stl.settlementMethod = input.settlementMethod;
      }
      if (input.weekLabel !== undefined && input.weekLabel.trim()) {
        stl.weekLabel = input.weekLabel.trim();
      }
      if (input.reference !== undefined && input.reference.trim()) {
        stl.reference = input.reference.trim();
      }
      if (input.notes !== undefined) {
        stl.notes = input.notes.trim() || stl.notes;
      }
      if (input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
        stl.createdAt = `${input.date}${originalCreatedAt.slice(10) || "T12:00:00.000Z"}`;
      }

      if (linkedLedger) {
        linkedLedger.partyName = stl.recipientName;
        linkedLedger.receivableDelta = -nextAmount;
        linkedLedger.reference = stl.reference;
        linkedLedger.notes = `${stl.notes} (${stl.settlementMethod.replace("_", " ")})`;
        linkedLedger.createdAt = stl.createdAt;
      }

      this.recalculateTenantSnapshotsMemory(db, input.tenantId);
      const finalStl =
        db.settlements.find(
          (s) => s.tenantId === input.tenantId && s.id === input.settlementId,
        ) ?? stl;

      const auditLog = this.pushAuditLogMemory(db, {
        tenantId: input.tenantId,
        userId: input.userId,
        action: "EDIT",
        targetType: "settlement",
        targetId: input.settlementId,
        targetReference: finalStl.reference,
        summary: `Edited weekly settlement (${finalStl.reference}): ${oldValues.settledAmount} → ${finalStl.settledAmount}`,
        oldValues,
        newValues: {
          settledAmount: finalStl.settledAmount,
          recipientName: finalStl.recipientName ?? "",
          settlementMethod: finalStl.settlementMethod,
          weekLabel: finalStl.weekLabel,
          reference: finalStl.reference,
          notes: finalStl.notes,
          date: finalStl.createdAt.slice(0, 10),
        },
      });

      this.persist();
      return { settlement: { ...finalStl }, auditLog };
    });
  }

  async deleteWeeklySettlement(input: {
    tenantId: string;
    userId: string;
    settlementId: string;
  }): Promise<{ auditLog: AuditLogEntry }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const idx = db.settlements.findIndex(
        (s) => s.tenantId === input.tenantId && s.id === input.settlementId,
      );
      if (idx === -1) {
        throw new Error("Weekly settlement not found in this workspace.");
      }
      const existing = db.settlements[idx];
      db.settlements.splice(idx, 1);

      const ledgerIdx = db.ledger.findIndex(
        (l) =>
          l.tenantId === input.tenantId &&
          l.type === "WEEKLY_SETTLEMENT" &&
          l.reference === existing.reference &&
          l.createdAt === existing.createdAt,
      );
      if (ledgerIdx !== -1) {
        db.ledger.splice(ledgerIdx, 1);
      }

      this.recalculateTenantSnapshotsMemory(db, input.tenantId);

      const auditLog = this.pushAuditLogMemory(db, {
        tenantId: input.tenantId,
        userId: input.userId,
        action: "DELETE",
        targetType: "settlement",
        targetId: input.settlementId,
        targetReference: existing.reference,
        summary: `Deleted weekly settlement (${existing.reference}) of ${existing.settledAmount}`,
        oldValues: {
          settledAmount: existing.settledAmount,
          recipientName: existing.recipientName ?? "",
          settlementMethod: existing.settlementMethod,
          reference: existing.reference,
        },
        newValues: {},
      });

      this.persist();
      return { auditLog };
    });
  }

  async archiveWeeklyCycle(input: ArchiveWeeklyCycleInput): Promise<{
    archivedCycle: WeeklyCycle;
    nextActiveCycle: WeeklyCycle;
    archivedPaymentsCount: number;
  }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (!db.supplierPayments) db.supplierPayments = [];
      const activeCycle = this.ensureActiveWeeklyCycleMemory(db, input.tenantId);

      const targetId = input.weekCycleId || activeCycle.id;
      const cycle = (db.weeklyCycles || []).find(
        (c) => c.tenantId === input.tenantId && c.id === targetId,
      );
      if (!cycle) {
        throw new Error("Weekly cycle not found in this workspace.");
      }
      if (cycle.status === "archived") {
        throw new Error("This week is already archived.");
      }

      const nowIso = new Date().toISOString();
      cycle.label = input.customLabel?.trim() || cycle.label;
      cycle.status = "archived";
      cycle.archivedAt = nowIso;
      cycle.archivedByUserId = input.userId;

      let archivedPaymentsCount = 0;
      for (const p of db.supplierPayments) {
        if (p.tenantId === input.tenantId && p.weekCycleId === cycle.id) {
          p.archived = true;
          archivedPaymentsCount += 1;
        }
      }

      const existingCount = (db.weeklyCycles || []).filter(
        (c) => c.tenantId === input.tenantId,
      ).length;
      const bounds = getMondayToSundayCycleBounds();
      const nextLabel =
        bounds.label === cycle.label
          ? `${bounds.label} · Batch ${existingCount + 1}`
          : bounds.label;

      const nextActiveCycle: WeeklyCycle = {
        id: newId("wkc"),
        tenantId: input.tenantId,
        label: nextLabel,
        startDate: bounds.startDate,
        endDate: bounds.endDate,
        status: "active",
        createdAt: new Date(Date.now() + 1).toISOString(),
      };
      db.weeklyCycles!.push(nextActiveCycle);
      this.persist();

      return {
        archivedCycle: { ...cycle },
        nextActiveCycle: { ...nextActiveCycle },
        archivedPaymentsCount,
      };
    });
  }

  async checkAuthLockout(
    email: string,
    ip: string,
    nowMs: number = Date.now(),
  ): Promise<AuthLockoutStatus> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (!db.authLockouts) db.authLockouts = [];
      const key = buildAuthLockoutKey(email, ip);
      const record = db.authLockouts.find((r) => r.key === key);
      return evaluateLockoutState(record, nowMs);
    });
  }

  async recordAuthFailure(
    email: string,
    ip: string,
    nowMs: number = Date.now(),
  ): Promise<AuthLockoutStatus> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (!db.authLockouts) db.authLockouts = [];
      const safeEmail = String(email || "").trim().toLowerCase();
      const safeIp = String(ip || "").trim() || "127.0.0.1";
      const key = buildAuthLockoutKey(safeEmail, safeIp);

      const idx = db.authLockouts.findIndex((r) => r.key === key);
      const existing = idx >= 0 ? db.authLockouts[idx] : null;
      const next = computeNextFailureLockout(existing, nowMs);

      const updated = {
        key,
        email: safeEmail,
        ip: safeIp,
        failedAttempts: next.failedAttempts,
        lockUntil: next.lockUntilDate ? next.lockUntilDate.toISOString() : null,
        updatedAt: new Date(nowMs).toISOString(),
      };
      if (idx >= 0) {
        db.authLockouts[idx] = updated;
      } else {
        db.authLockouts.push(updated);
      }

      this.persist();
      return next.status;
    });
  }

  async clearAuthLockout(email: string, ip: string): Promise<void> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      if (!db.authLockouts) return;
      const key = buildAuthLockoutKey(email, ip);
      const record = db.authLockouts.find((r) => r.key === key);
      if (record) {
        record.failedAttempts = 0;
        record.lockUntil = null;
        record.updatedAt = new Date().toISOString();
        this.persist();
      }
    });
  }

  async resetTenantWorkspace(input: {
    tenantId: string;
    userId: string;
    scope: WorkspaceResetScope;
  }): Promise<{ scope: WorkspaceResetScope; clearedCollections: string[] }> {
    return this.withLock(() => {
      const db = this.loadIfNeeded();
      const cleanTenantId = String(input.tenantId);

      const tenantExists = db.tenants.some((t) => t.id === cleanTenantId);
      if (!tenantExists) {
        throw new Error("Workspace tenant not found.");
      }

      if (input.scope === "stock_only") {
        db.items = db.items.filter((i) => i.tenantId !== cleanTenantId);
        this.persist();
        return {
          scope: "stock_only",
          clearedCollections: ["items"],
        };
      }

      db.items = db.items.filter((i) => i.tenantId !== cleanTenantId);
      db.ledger = db.ledger.filter((l) => l.tenantId !== cleanTenantId);
      db.suppliers = (db.suppliers || []).filter((s) => s.tenantId !== cleanTenantId);
      db.settlements = db.settlements.filter((s) => s.tenantId !== cleanTenantId);
      db.expenses = (db.expenses || []).filter((e) => e.tenantId !== cleanTenantId);
      db.weeklyCycles = (db.weeklyCycles || []).filter(
        (c) => c.tenantId !== cleanTenantId,
      );
      db.supplierPayments = (db.supplierPayments || []).filter(
        (p) => p.tenantId !== cleanTenantId,
      );
      db.auditLogs = (db.auditLogs || []).filter((a) => a.tenantId !== cleanTenantId);

      this.persist();
      return {
        scope: "full_reset",
        clearedCollections: [
          "items",
          "ledger",
          "suppliers",
          "settlements",
          "expenses",
          "weekly_cycles",
          "supplier_payments",
          "audit_logs",
        ],
      };
    });
  }
}
