import crypto from "crypto";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { hashPassword, verifyAccountPassword } from "@/lib/auth";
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
  TEST_SANDBOX_PASSWORD,
} from "@/lib/db/seed";
import { BUSINESS_PRESETS, slugifyCategory } from "@/lib/presets";
import { getMondayToSundayCycleBounds } from "@/lib/supplier-payment-helpers";
import type {
  AuditActionType,
  AuditLogEntry,
  AuditTargetType,
  AuthLockoutRecord,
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

function normalizeMongoItem(raw: InventoryItem & { defaultSalePrice?: number | null }): InventoryItem {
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

declare global {
  var __aliemsMongoClientPromise: Promise<MongoClient> | undefined;
  var __aliemsMongoClientUri: string | undefined;
  var __aliemsMongoIndexesEnsured: boolean | undefined;
  var __aliemsAccountsEnsured: boolean | undefined;
}

function formatMongoConnectionError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();

  if (
    lower.includes("authentication failed") ||
    lower.includes("bad auth") ||
    lower.includes("auth failed") ||
    lower.includes("code 8000")
  ) {
    return "MongoDB Atlas authentication failed. Verify the username and password in MONGODB_URI.";
  }

  if (
    lower.includes("serverselectionerror") ||
    lower.includes("etimedout") ||
    lower.includes("econnrefused") ||
    lower.includes("enotfound") ||
    lower.includes("querysrv") ||
    lower.includes("whitelist") ||
    lower.includes("replicasetnoprimary") ||
    lower.includes("ssl") ||
    lower.includes("tls")
  ) {
    return "Unable to reach MongoDB Atlas. Check your internet connection, cluster URI, and MongoDB Atlas Network Access (IP Access List).";
  }

  return `MongoDB connection error: ${raw}`;
}

export class MongoAdapter implements DatabaseAdapter {
  readonly mode = "mongodb" as const;

  private uri: string;
  private dbName: string;

  constructor(uri: string, dbName = "aliems") {
    this.uri = uri;
    this.dbName = dbName;
  }

  private async getDb(): Promise<Db> {
    if (
      !globalThis.__aliemsMongoClientPromise ||
      globalThis.__aliemsMongoClientUri !== this.uri
    ) {
      globalThis.__aliemsMongoIndexesEnsured = false;
      const isSrv = this.uri.startsWith("mongodb+srv://");
      const hasTlsFlag = /[?&](tls|ssl)=true/i.test(this.uri);
      const client = new MongoClient(this.uri, {
        maxPoolSize: 10,
        minPoolSize: 1,
        serverSelectionTimeoutMS: 8000,
        connectTimeoutMS: 8000,
        ...(isSrv || hasTlsFlag ? { tls: true } : {}),
      });

      globalThis.__aliemsMongoClientUri = this.uri;
      globalThis.__aliemsMongoClientPromise = client
        .connect()
        .then(async (connectedClient) => {
          await connectedClient.db(this.dbName).command({ ping: 1 });
          console.info(
            `[AliEMS DB] Connected to MongoDB Atlas (database: "${this.dbName}")`,
          );
          return connectedClient;
        })
        .catch((err) => {
          globalThis.__aliemsMongoClientPromise = undefined;
          globalThis.__aliemsMongoClientUri = undefined;
          globalThis.__aliemsMongoIndexesEnsured = false;
          const friendly = formatMongoConnectionError(err);
          console.error(`[AliEMS DB] ${friendly}`);
          throw new Error(friendly);
        });
    }

    const client = await globalThis.__aliemsMongoClientPromise;
    const db = client.db(this.dbName);

    if (!globalThis.__aliemsMongoIndexesEnsured) {
      await Promise.all([
        db.collection("users").createIndex({ email: 1 }, { unique: true }),
        db.collection("users").createIndex({ tenantId: 1, id: 1 }, { unique: true }),
        db.collection("tenants").createIndex({ id: 1 }, { unique: true }),
        db.collection("categories").createIndex({ tenantId: 1, slug: 1 }, { unique: true }),
        db.collection("items").createIndex({ tenantId: 1, id: 1 }, { unique: true }),
        db.collection("suppliers").createIndex(
          { tenantId: 1, supplierNameLower: 1 },
          { unique: true },
        ),
        db.collection("ledger").createIndex({ tenantId: 1, createdAt: -1 }),
        db.collection("settlements").createIndex({ tenantId: 1, createdAt: -1 }),
        db.collection("expenses").createIndex({ tenantId: 1, id: 1 }, { unique: true }),
        db
          .collection("expenses")
          .createIndex({ tenantId: 1, expenseDate: -1, createdAt: -1 }),
        db
          .collection("weekly_cycles")
          .createIndex({ tenantId: 1, id: 1 }, { unique: true }),
        db
          .collection("weekly_cycles")
          .createIndex({ tenantId: 1, status: 1, createdAt: -1 }),
        db
          .collection("supplier_payments")
          .createIndex({ tenantId: 1, id: 1 }, { unique: true }),
        db
          .collection("supplier_payments")
          .createIndex({ tenantId: 1, weekCycleId: 1, paymentDate: -1 }),
        db.collection("audit_logs").createIndex({ tenantId: 1, id: 1 }, { unique: true }),
        db.collection("audit_logs").createIndex({ tenantId: 1, createdAt: -1 }),
        db.collection("auth_lockouts").createIndex({ key: 1 }, { unique: true }),
      ]);

      try {
        await db.collection("items").dropIndex("tenantId_1_sku_1");
      } catch {
        // Index may not exist or already be partial
      }
      await db
        .collection("items")
        .updateMany(
          { isDeleted: { $exists: false } },
          { $set: { isDeleted: false } },
        );
      await db.collection("items").createIndex(
        { tenantId: 1, sku: 1 },
        {
          unique: true,
          partialFilterExpression: { isDeleted: false },
        },
      );

      globalThis.__aliemsMongoIndexesEnsured = true;
      console.info("[AliEMS DB] MongoDB indexes verified.");
    }

    return db;
  }

  async ensureSeeded(): Promise<void> {
    const db = await this.getDb();
    const count = await db.collection("tenants").countDocuments();
    if (count === 0) {
      const seed = buildDemoSeedDataset();
      if (seed.tenants.length) await db.collection("tenants").insertMany(seed.tenants);
      if (seed.users.length) await db.collection("users").insertMany(seed.users);
      if (seed.categories.length) await db.collection("categories").insertMany(seed.categories);
      if (seed.items.length) await db.collection("items").insertMany(seed.items);
      if (seed.ledger.length) await db.collection("ledger").insertMany(seed.ledger);
      if (seed.settlements.length) await db.collection("settlements").insertMany(seed.settlements);
      globalThis.__aliemsAccountsEnsured = true;
      return;
    }

    if (!globalThis.__aliemsAccountsEnsured) {
      // Idempotently ensure BOTH dedicated accounts exist with valid bcryptjs hashes,
      // while leaving existing shop data (items, sales, ledger, etc.) completely untouched.
      const usersCol = db.collection<User & { password?: string }>("users");

      const existingTestUser = await usersCol.findOne({
        email: { $regex: /^test@test\.com$/i },
      });
      if (!existingTestUser) {
        const bundle = buildDedicatedTestingTenantBundle();
        const existingTestTenant = await db
          .collection<Tenant>("tenants")
          .findOne({ id: bundle.tenant.id }, { projection: { id: 1 } });
        if (!existingTestTenant) {
          await db.collection("tenants").insertOne({ ...bundle.tenant });
          if (bundle.categories.length) {
            await db.collection("categories").insertMany(bundle.categories);
          }
          if (bundle.items.length) {
            await db.collection("items").insertMany(bundle.items);
          }
          if (bundle.ledger.length) {
            await db.collection("ledger").insertMany(bundle.ledger);
          }
        }
        await usersCol.insertOne({ ...bundle.user });
      } else if (
        !existingTestUser.passwordHash?.startsWith("$2") ||
        !verifyAccountPassword(existingTestUser, TEST_SANDBOX_PASSWORD)
      ) {
        await usersCol.updateOne(
          { _id: existingTestUser._id },
          {
            $set: { passwordHash: hashPassword(TEST_SANDBOX_PASSWORD) },
            $unset: { password: "" },
          },
        );
      }

      const existingOwner = await usersCol.findOne({
        email: { $regex: /^abdullah@shop\.com$/i },
      });
      if (!existingOwner) {
        const seed = buildDemoSeedDataset();
        const ownerUser = seed.users.find(
          (u) => u.email.toLowerCase() === OWNER_DEFAULT_EMAIL.toLowerCase(),
        );
        const ownerTenant = ownerUser
          ? seed.tenants.find((t) => t.id === ownerUser.tenantId)
          : undefined;
        if (ownerUser && ownerTenant) {
          const existingTenant = await db
            .collection<Tenant>("tenants")
            .findOne({ id: ownerTenant.id }, { projection: { id: 1 } });
          if (!existingTenant) {
            await db.collection("tenants").insertOne({ ...ownerTenant });
          }
          await usersCol.insertOne({ ...ownerUser });
        }
      } else if (
        !existingOwner.passwordHash?.startsWith("$2") ||
        !verifyAccountPassword(existingOwner, OWNER_DEFAULT_PASSWORD)
      ) {
        await usersCol.updateOne(
          { _id: existingOwner._id },
          {
            $set: { passwordHash: hashPassword(OWNER_DEFAULT_PASSWORD) },
            $unset: { password: "" },
          },
        );
      }

      // Clear any previous lockout stuck on dedicated accounts due to the prior reset hash lookup mismatch
      await db.collection("auth_lockouts").updateMany(
        { email: { $regex: /^(abdullah@shop\.com|test@test\.com)$/i } },
        {
          $set: {
            failedAttempts: 0,
            lockUntil: null,
            updatedAt: new Date().toISOString(),
          },
        },
      );

      globalThis.__aliemsAccountsEnsured = true;
    }
  }

  async findUserByEmail(email: string): Promise<User | null> {
    const db = await this.getDb();
    const safeEmail = String(email).trim().toLowerCase();
    const exact = await db
      .collection<User>("users")
      .findOne({ email: safeEmail }, { projection: { _id: 0 } });
    if (exact) return exact;
    const escaped = safeEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const caseInsensitive = await db
      .collection<User>("users")
      .findOne(
        { email: { $regex: new RegExp(`^${escaped}$`, "i") } },
        { projection: { _id: 0 } },
      );
    return caseInsensitive ?? null;
  }

  async findUserById(tenantId: string, userId: string): Promise<User | null> {
    const db = await this.getDb();
    const doc = await db
      .collection<User>("users")
      .findOne(
        { tenantId: String(tenantId), id: String(userId) },
        { projection: { _id: 0, passwordHash: 0 } },
      );
    return doc ?? null;
  }

  async findUserAuthRecord(params: {
    tenantId: string;
    userId?: string;
    email?: string;
  }): Promise<User | null> {
    const db = await this.getDb();
    const cleanTenantId = String(params.tenantId);
    const col = db.collection<User & { password?: string }>("users");

    if (params.userId) {
      const cleanUserId = String(params.userId);
      const byId = await col.findOne(
        { tenantId: cleanTenantId, id: cleanUserId },
        { projection: { _id: 0 } },
      );
      if (byId) return byId;

      if (ObjectId.isValid(cleanUserId)) {
        const byObjectId = await col.findOne(
          { tenantId: cleanTenantId, _id: new ObjectId(cleanUserId) },
          { projection: { _id: 0 } },
        );
        if (byObjectId) return byObjectId;
      }
    }

    if (params.email) {
      const safeEmail = String(params.email).trim().toLowerCase();
      const escaped = safeEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const byEmail = await col.findOne(
        {
          tenantId: cleanTenantId,
          email: { $regex: new RegExp(`^${escaped}$`, "i") },
        },
        { projection: { _id: 0 } },
      );
      if (byEmail) return byEmail;
    }

    return null;
  }

  async findTenantById(tenantId: string): Promise<Tenant | null> {
    const db = await this.getDb();
    const doc = await db
      .collection<Tenant>("tenants")
      .findOne({ id: String(tenantId) }, { projection: { _id: 0 } });
    return doc ?? null;
  }

  async listDemoTenants() {
    const db = await this.getDb();
    const tenants = await db
      .collection<Tenant>("tenants")
      .find({ id: { $regex: /^tenant_/ } }, { projection: { _id: 0 } })
      .toArray();
    const out = [];
    for (const t of tenants) {
      const owner = await db
        .collection<User>("users")
        .findOne(
          { tenantId: t.id, role: "owner" },
          { projection: { _id: 0, passwordHash: 0 } },
        );
      if (owner) {
        out.push({
          tenantId: t.id,
          businessName: t.businessName,
          businessType: t.businessType,
          email: owner.email,
        });
      }
    }
    return out;
  }

  async registerTenant(input: RegisterTenantInput): Promise<{ tenant: Tenant; user: User }> {
    const db = await this.getDb();
    const normEmail = input.email.trim().toLowerCase();
    const existing = await db.collection<User>("users").findOne({ email: normEmail });
    if (existing) {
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

    const rawCustomCats = (input.customCategories || []).map((c) => c.trim()).filter(Boolean);
    const categorySeeds =
      rawCustomCats.length > 0
        ? rawCustomCats.map((name) => ({ name, description: `${name} inventory category` }))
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
          createdCategories.find((c) => c.name === s.categoryName) ?? createdCategories[0];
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
          isDeleted: false,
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

    await db.collection("tenants").insertOne({ ...tenant });
    await db.collection("users").insertOne({ ...user });
    if (createdCategories.length) {
      await db.collection("categories").insertMany(createdCategories.map((c) => ({ ...c })));
    }
    if (createdItems.length) {
      await db.collection("items").insertMany(createdItems.map((i) => ({ ...i })));
    }
    if (createdLedger.length) {
      await db.collection("ledger").insertMany(createdLedger.map((l) => ({ ...l })));
    }

    return { tenant, user };
  }

  async updateTenantProfile(input: UpdateTenantProfileInput): Promise<Tenant> {
    const db = await this.getDb();
    const tenant = await this.findTenantById(input.tenantId);
    if (!tenant) {
      throw new Error("Tenant workspace not found.");
    }

    const patch: Partial<Tenant> = {};
    if (input.businessName?.trim()) patch.businessName = input.businessName.trim();
    if (input.businessType) {
      patch.businessType = input.businessType;
      patch.skuPrefix = BUSINESS_PRESETS[input.businessType].skuPrefix;
    }
    if (input.customBusinessLabel !== undefined) {
      patch.customBusinessLabel = input.customBusinessLabel.trim() || undefined;
    }
    if (input.currency?.trim()) {
      patch.currency = input.currency.trim().toUpperCase();
    }

    if (Object.keys(patch).length > 0) {
      await db.collection("tenants").updateOne({ id: input.tenantId }, { $set: patch });
    }

    if (input.provisionPresetCategories && input.businessType) {
      const preset = BUSINESS_PRESETS[input.businessType];
      const existing = await db
        .collection<Category>("categories")
        .find({ tenantId: input.tenantId }, { projection: { slug: 1 } })
        .toArray();
      const existingSlugs = new Set(existing.map((c) => c.slug));
      const nowIso = new Date().toISOString();
      const toInsert: Category[] = [];
      for (const cat of preset.categories) {
        const slug = slugifyCategory(cat.name);
        if (!existingSlugs.has(slug)) {
          toInsert.push({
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
      if (toInsert.length > 0) {
        await db.collection("categories").insertMany(toInsert);
      }
    }

    return (await this.findTenantById(input.tenantId))!;
  }

  async getTenantOverview(tenantId: string, userId: string): Promise<TenantOverview | null> {
    const db = await this.getDb();
    await this.ensureActiveWeeklyCycleMongo(db, tenantId);
    const [
      tenant,
      user,
      categories,
      rawItems,
      suppliers,
      ledger,
      settlements,
      expenses,
      weeklyCycles,
      supplierPayments,
    ] = await Promise.all([
      this.findTenantById(tenantId),
      this.findUserById(tenantId, userId),
      db
        .collection<Category>("categories")
        .find({ tenantId }, { projection: { _id: 0 } })
        .sort({ name: 1 })
        .toArray(),
      db
        .collection<InventoryItem>("items")
        .find({ tenantId, isDeleted: { $ne: true } }, { projection: { _id: 0 } })
        .sort({ name: 1 })
        .toArray(),
      db
        .collection<SupplierAccount>("suppliers")
        .find({ tenantId }, { projection: { _id: 0 } })
        .sort({ updatedAt: -1 })
        .toArray(),
      db
        .collection<LedgerEntry>("ledger")
        .find({ tenantId }, { projection: { _id: 0 } })
        .sort({ createdAt: -1 })
        .toArray(),
      db
        .collection<WeeklySettlement>("settlements")
        .find({ tenantId }, { projection: { _id: 0 } })
        .sort({ createdAt: -1 })
        .toArray(),
      db
        .collection<ShopExpense>("expenses")
        .find({ tenantId }, { projection: { _id: 0 } })
        .sort({ expenseDate: -1, createdAt: -1 })
        .toArray(),
      db
        .collection<WeeklyCycle>("weekly_cycles")
        .find({ tenantId }, { projection: { _id: 0 } })
        .sort({ createdAt: -1 })
        .toArray(),
      db
        .collection<SupplierPaymentEntry>("supplier_payments")
        .find({ tenantId }, { projection: { _id: 0 } })
        .sort({ paymentDate: -1, createdAt: -1 })
        .toArray(),
    ]);

    if (!tenant || !user) return null;

    const items = rawItems.map(normalizeMongoItem);
    const metrics = computeWeeklyMetrics({ items, ledger, settlements, suppliers });
    const auditLogs =
      user.role === "owner" ? await this.listAuditLogs(tenantId, 100) : [];
    const { passwordHash: _ignored, ...safeUser } = user;
    void _ignored;

    return {
      tenant,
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
  }

  private async ensureActiveWeeklyCycleMongo(db: Db, tenantId: string): Promise<WeeklyCycle> {
    const cleanTenantId = String(tenantId);
    const active = await db
      .collection<WeeklyCycle>("weekly_cycles")
      .findOne({ tenantId: cleanTenantId, status: "active" }, { projection: { _id: 0 } });
    if (active) return active;

    const bounds = getMondayToSundayCycleBounds();
    const cycle: WeeklyCycle = {
      id: newId("wkc"),
      tenantId: cleanTenantId,
      label: bounds.label,
      startDate: bounds.startDate,
      endDate: bounds.endDate,
      status: "active",
      createdAt: new Date().toISOString(),
    };
    await db.collection("weekly_cycles").insertOne({ ...cycle });
    return cycle;
  }

  async createCategory(input: CreateCategoryInput): Promise<Category> {
    const db = await this.getDb();
    const name = input.name.trim();
    if (!name) throw new Error("Category name is required.");
    const slug = slugifyCategory(name) || newId("cat");
    const dup = await db
      .collection<Category>("categories")
      .findOne({ tenantId: input.tenantId, slug });
    if (dup) {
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
    await db.collection("categories").insertOne({ ...category });
    return category;
  }

  async deleteCategory(tenantId: string, categoryId: string): Promise<void> {
    const db = await this.getDb();
    const used = await db
      .collection("items")
      .countDocuments({ tenantId, categoryId, isDeleted: { $ne: true } });
    if (used > 0) {
      throw new Error("Cannot delete a category that still contains active inventory items.");
    }
    const res = await db
      .collection("categories")
      .deleteOne({ tenantId, id: categoryId });
    if (res.deletedCount === 0) {
      throw new Error("Category not found in this workspace.");
    }
  }

  private async getTenantBalances(db: Db, tenantId: string) {
    const [rawItems, ledger] = await Promise.all([
      db
        .collection<InventoryItem>("items")
        .find({ tenantId, isDeleted: { $ne: true } }, { projection: { _id: 0 } })
        .toArray(),
      db
        .collection<LedgerEntry>("ledger")
        .find({ tenantId }, { projection: { _id: 0 } })
        .toArray(),
    ]);
    const items = rawItems.map(normalizeMongoItem);
    return {
      inventoryAssetValue: computeInventoryAssetValue(items),
      runningReceivableBalance: computeRunningReceivableBalance(ledger),
    };
  }

  async createInventoryItem(input: CreateItemInput): Promise<{
    item: InventoryItem;
    ledgerEntry: LedgerEntry | null;
  }> {
    const db = await this.getDb();
    const cat = await db
      .collection<Category>("categories")
      .findOne({ tenantId: input.tenantId, id: input.categoryId });
    if (!cat) {
      throw new Error("Selected category does not belong to this workspace.");
    }

    const [tenant, existingActive] = await Promise.all([
      this.findTenantById(input.tenantId),
      db
        .collection<InventoryItem>("items")
        .find({ tenantId: input.tenantId, isDeleted: { $ne: true } }, { projection: { _id: 0 } })
        .toArray(),
    ]);
    const activeItems = existingActive.map(normalizeMongoItem);
    const existingSkus = new Set(activeItems.map((i) => i.sku.toUpperCase()));

    const rawSku = (input.sku ?? "").trim().toUpperCase();
    const normName = normalizeStockMatchKey(input.name);
    const normBrand = normalizeStockMatchKey(input.brand);
    const incomingBrandModel = buildBrandModelMatchKey(input.brand, input.name);

    if (!input.name.trim()) {
      throw new Error("Item name is required.");
    }
    if (!Number.isInteger(input.qtyOnHand) || input.qtyOnHand < 0) {
      throw new Error("Initial quantity must be a non-negative integer.");
    }
    if (!Number.isFinite(input.unitCostPrice) || input.unitCostPrice < 0) {
      throw new Error("Unit cost price must be a non-negative number.");
    }

    // Smart stock merge: match existing active SKU or normalized (Brand + Model/Name + Category)
    // even when purchase cost differs so stock increments atomically without duplicate rows.
    const existingMatch = activeItems.find((it) => {
      if (rawSku && !rawSku.endsWith("-") && it.sku.trim().toUpperCase() === rawSku) {
        return true;
      }
      if (it.categoryId !== input.categoryId) return false;
      const itName = normalizeStockMatchKey(it.name);
      const itBrand = normalizeStockMatchKey(it.brand);
      if (itName === normName && itBrand === normBrand) return true;
      if (
        normBrand &&
        itBrand === normBrand &&
        buildBrandModelMatchKey(it.brand, it.name) === incomingBrandModel
      ) {
        return true;
      }
      return false;
    });

    if (existingMatch) {
      if (input.qtyOnHand > 0) {
        const incomingCost = roundMoney(input.unitCostPrice);
        const prevCost = existingMatch.unitCostPrice;
        const mergeNotes =
          prevCost !== incomingCost
            ? `Merged +${input.qtyOnHand} units into ${existingMatch.sku} · Batch rate: ${incomingCost} (Prev cost: ${prevCost})`
            : `Merged +${input.qtyOnHand} units into matching existing SKU (${existingMatch.sku})`;
        return this.restockInventoryItem({
          tenantId: input.tenantId,
          userId: input.userId,
          itemId: existingMatch.id,
          addedQty: input.qtyOnHand,
          unitCostPrice: incomingCost,
          notes: mergeNotes,
        });
      }
      throw new Error(
        `Matching SKU "${existingMatch.sku}" (${existingMatch.name}) already exists in your inventory.`,
      );
    }

    const sku =
      !rawSku || rawSku.endsWith("-")
        ? generateUniqueSku(rawSku || tenant?.skuPrefix || "SKU", existingSkus)
        : rawSku;
    const targetSalePrice = parseOptionalPrice(input.targetSalePrice);

    const { inventoryAssetValue, runningReceivableBalance } =
      await this.getTenantBalances(db, input.tenantId);

    const nowIso = new Date().toISOString();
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
      isDeleted: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await db.collection("items").insertOne({ ...item });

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
        inventoryCostBalanceAfter: roundMoney(inventoryAssetValue + costDelta),
        receivableBalanceAfter: runningReceivableBalance,
        reference: `INIT-${item.sku}`,
        notes: `New SKU added (${item.qtyOnHand} units @ cost)`,
        createdByUserId: input.userId,
        createdAt: nowIso,
      };
      await db.collection("ledger").insertOne({ ...ledgerEntry });
    }

    return { item, ledgerEntry };
  }

  async updateInventoryItem(input: UpdateItemInput): Promise<{
    item: InventoryItem;
    ledgerEntry: LedgerEntry | null;
  }> {
    const db = await this.getDb();
    const existingRaw = await db
      .collection<InventoryItem>("items")
      .findOne(
        { tenantId: input.tenantId, id: input.itemId, isDeleted: { $ne: true } },
        { projection: { _id: 0 } },
      );
    if (!existingRaw) {
      throw new Error("Inventory item not found in this workspace.");
    }
    const item = normalizeMongoItem(existingRaw);

    if (input.categoryId !== undefined) {
      const cat = await db
        .collection<Category>("categories")
        .findOne({ tenantId: input.tenantId, id: input.categoryId });
      if (!cat) {
        throw new Error("Selected category does not belong to this workspace.");
      }
      item.categoryId = input.categoryId;
    }

    if (input.sku !== undefined) {
      const nextSku = input.sku.trim().toUpperCase();
      if (!nextSku) throw new Error("SKU cannot be empty.");
      const dup = await db.collection<InventoryItem>("items").findOne({
        tenantId: input.tenantId,
        id: { $ne: item.id },
        sku: nextSku,
        isDeleted: { $ne: true },
      });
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
      const { inventoryAssetValue, runningReceivableBalance } =
        await this.getTenantBalances(db, input.tenantId);

      const costDelta = roundMoney(nextQty * nextCost - oldQty * oldCost);
      item.unitCostPrice = nextCost;
      item.qtyOnHand = nextQty;

      if (costDelta !== 0 || nextQty !== oldQty) {
        const notesParts: string[] = [];
        if (nextQty !== oldQty) notesParts.push(`Qty ${oldQty} -> ${nextQty}`);
        if (nextCost !== oldCost) notesParts.push(`Cost ${oldCost} -> ${nextCost}`);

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
          inventoryCostBalanceAfter: roundMoney(inventoryAssetValue + costDelta),
          receivableBalanceAfter: runningReceivableBalance,
          reference: `UPD-${item.sku}`,
          notes: `SKU updated (${notesParts.join(" · ")})`,
          createdByUserId: input.userId,
          createdAt: nowIso,
        };
        await db.collection("ledger").insertOne({ ...ledgerEntry });
      }
    }

    item.updatedAt = nowIso;
    await db.collection("items").updateOne(
      { tenantId: input.tenantId, id: item.id, isDeleted: { $ne: true } },
      {
        $set: {
          categoryId: item.categoryId,
          sku: item.sku,
          name: item.name,
          brand: item.brand,
          unitCostPrice: item.unitCostPrice,
          targetSalePrice: item.targetSalePrice ?? null,
          qtyOnHand: item.qtyOnHand,
          reorderLevel: item.reorderLevel,
          supplierRef: item.supplierRef,
          updatedAt: nowIso,
        },
      },
    );

    return { item, ledgerEntry };
  }

  async deleteInventoryItem(
    tenantId: string,
    userId: string,
    itemId: string,
  ): Promise<{ mode: "soft" | "hard" }> {
    const db = await this.getDb();
    const existingRaw = await db
      .collection<InventoryItem>("items")
      .findOne(
        { tenantId, id: itemId, isDeleted: { $ne: true } },
        { projection: { _id: 0 } },
      );
    if (!existingRaw) {
      throw new Error("Inventory item not found in this workspace.");
    }
    const item = normalizeMongoItem(existingRaw);

    const ledgerCount = await db
      .collection("ledger")
      .countDocuments({ tenantId, itemId });

    if (ledgerCount === 0 && item.qtyOnHand === 0) {
      await db.collection("items").deleteOne({ tenantId, id: itemId });
      return { mode: "hard" };
    }

    const nowIso = new Date().toISOString();
    if (item.qtyOnHand > 0) {
      const { inventoryAssetValue, runningReceivableBalance } =
        await this.getTenantBalances(db, tenantId);
      const costWriteOff = -roundMoney(item.qtyOnHand * item.unitCostPrice);

      const ledgerEntry: LedgerEntry = {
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
        inventoryCostBalanceAfter: roundMoney(inventoryAssetValue + costWriteOff),
        receivableBalanceAfter: runningReceivableBalance,
        reference: `DEL-${item.sku}`,
        notes: `SKU archived (${item.qtyOnHand} units written off at cost; history preserved)`,
        createdByUserId: userId,
        createdAt: nowIso,
      };
      await db.collection("ledger").insertOne({ ...ledgerEntry });
    }

    await db.collection("items").updateOne(
      { tenantId, id: itemId },
      {
        $set: {
          qtyOnHand: 0,
          isDeleted: true,
          deletedAt: nowIso,
          updatedAt: nowIso,
        },
      },
    );

    return { mode: "soft" };
  }

  async restockInventoryItem(input: RestockItemInput): Promise<{
    item: InventoryItem;
    ledgerEntry: LedgerEntry;
  }> {
    const db = await this.getDb();
    const raw = await db
      .collection<InventoryItem>("items")
      .findOne(
        { tenantId: input.tenantId, id: input.itemId, isDeleted: { $ne: true } },
        { projection: { _id: 0 } },
      );
    if (!raw) {
      throw new Error("Inventory item not found in this workspace.");
    }
    const item = normalizeMongoItem(raw);

    const { inventoryAssetValue, runningReceivableBalance } =
      await this.getTenantBalances(db, input.tenantId);

    const calc = computeRestockValues({
      item,
      addedQty: input.addedQty,
      unitCostPrice: input.unitCostPrice,
      currentInventoryAssetValue: inventoryAssetValue,
    });

    const nowIso = new Date().toISOString();
    const updatedItem: InventoryItem = {
      ...item,
      qtyOnHand: calc.newQtyOnHand,
      unitCostPrice: calc.newUnitCostPrice,
      updatedAt: nowIso,
    };

    await db.collection("items").updateOne(
      { tenantId: input.tenantId, id: input.itemId, isDeleted: { $ne: true } },
      {
        $inc: { qtyOnHand: input.addedQty },
        $set: {
          unitCostPrice: updatedItem.unitCostPrice,
          updatedAt: nowIso,
        },
      },
    );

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
      receivableBalanceAfter: runningReceivableBalance,
      reference: input.reference?.trim() || `RST-${Date.now().toString().slice(-5)}`,
      notes: input.notes?.trim() || `Restocked ${input.addedQty} units`,
      createdByUserId: input.userId,
      createdAt: nowIso,
    };

    await db.collection("ledger").insertOne({ ...ledgerEntry });
    return { item: updatedItem, ledgerEntry };
  }

  async adjustInventoryStock(input: AdjustStockInput): Promise<{
    item: InventoryItem;
    ledgerEntry: LedgerEntry;
  }> {
    const db = await this.getDb();
    const raw = await db
      .collection<InventoryItem>("items")
      .findOne(
        { tenantId: input.tenantId, id: input.itemId, isDeleted: { $ne: true } },
        { projection: { _id: 0 } },
      );
    if (!raw) {
      throw new Error("Inventory item not found in this workspace.");
    }
    const item = normalizeMongoItem(raw);

    if (!Number.isInteger(input.qtyDelta) || input.qtyDelta === 0) {
      throw new Error("Adjustment quantity must be a non-zero integer.");
    }
    const nextQty = item.qtyOnHand + input.qtyDelta;
    if (nextQty < 0) {
      throw new Error("Stock adjustment cannot reduce quantity below zero.");
    }

    const { inventoryAssetValue, runningReceivableBalance } =
      await this.getTenantBalances(db, input.tenantId);

    const costDelta = roundMoney(input.qtyDelta * item.unitCostPrice);
    const nowIso = new Date().toISOString();
    const updatedItem: InventoryItem = {
      ...item,
      qtyOnHand: nextQty,
      updatedAt: nowIso,
    };

    const adjustFilter: Record<string, unknown> = {
      tenantId: input.tenantId,
      id: input.itemId,
      isDeleted: { $ne: true },
    };
    if (input.qtyDelta < 0) {
      adjustFilter.qtyOnHand = { $gte: Math.abs(input.qtyDelta) };
    }
    const adjRes = await db.collection("items").updateOne(adjustFilter, {
      $inc: { qtyOnHand: input.qtyDelta },
      $set: { updatedAt: nowIso },
    });
    if (adjRes.modifiedCount === 0) {
      throw new Error("Stock adjustment failed due to concurrent inventory update.");
    }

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
      inventoryCostBalanceAfter: roundMoney(inventoryAssetValue + costDelta),
      receivableBalanceAfter: runningReceivableBalance,
      reference: input.reference?.trim() || `ADJ-${Date.now().toString().slice(-5)}`,
      notes: input.notes.trim() || "Manual inventory audit adjustment",
      createdByUserId: input.userId,
      createdAt: nowIso,
    };

    await db.collection("ledger").insertOne({ ...ledgerEntry });
    return { item: updatedItem, ledgerEntry };
  }

  async recordSaleDispatch(input: RecordSaleInput): Promise<{
    item: InventoryItem;
    ledgerEntry: LedgerEntry;
  }> {
    const db = await this.getDb();
    const raw = await db
      .collection<InventoryItem>("items")
      .findOne(
        { tenantId: input.tenantId, id: input.itemId, isDeleted: { $ne: true } },
        { projection: { _id: 0 } },
      );
    if (!raw) {
      throw new Error("Inventory item not found in this workspace.");
    }
    const item = normalizeMongoItem(raw);

    const { inventoryAssetValue, runningReceivableBalance } =
      await this.getTenantBalances(db, input.tenantId);

    const calc = computeSaleDispatch({
      item,
      quantity: input.quantity,
      unitSalePrice: input.unitSalePrice,
      currentInventoryAssetValue: inventoryAssetValue,
      currentRunningReceivableBalance: runningReceivableBalance,
    });

    const nowIso = new Date().toISOString();
    const updatedItem: InventoryItem = {
      ...item,
      qtyOnHand: calc.newQtyOnHand,
      updatedAt: nowIso,
    };

    const updateRes = await db.collection("items").updateOne(
      {
        tenantId: input.tenantId,
        id: input.itemId,
        isDeleted: { $ne: true },
        qtyOnHand: { $gte: input.quantity },
      },
      {
        $inc: { qtyOnHand: -input.quantity },
        $set: { updatedAt: nowIso },
      },
    );

    if (updateRes.modifiedCount === 0) {
      throw new Error("Stock level changed concurrently; please retry dispatch.");
    }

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

    await db.collection("ledger").insertOne({ ...ledgerEntry });
    return { item: updatedItem, ledgerEntry };
  }

  async recordWeeklySettlement(input: RecordSettlementInput): Promise<{
    settlement: WeeklySettlement;
    ledgerEntry: LedgerEntry;
  }> {
    const db = await this.getDb();
    const amount = roundMoney(input.settledAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Settlement amount must be greater than zero.");
    }

    const { inventoryAssetValue, runningReceivableBalance } =
      await this.getTenantBalances(db, input.tenantId);

    if (amount > runningReceivableBalance) {
      throw new Error(
        `Settlement amount (${amount}) exceeds running receivable balance (${runningReceivableBalance}).`,
      );
    }

    const nowIso = new Date().toISOString();
    const nextReceivable = roundMoney(runningReceivableBalance - amount);
    const weekLabel = input.weekLabel?.trim() || getCurrentWeekLabel();
    const recipientName = input.recipientName?.trim() || undefined;
    const ref = input.reference?.trim() || `STL-${Date.now().toString().slice(-5)}`;

    const settlement: WeeklySettlement = {
      id: newId("set"),
      tenantId: input.tenantId,
      weekLabel,
      recipientName,
      settledAmount: amount,
      receivableBefore: runningReceivableBalance,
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
      inventoryCostBalanceAfter: inventoryAssetValue,
      receivableBalanceAfter: nextReceivable,
      reference: ref,
      notes: `${settlement.notes} (${input.settlementMethod.replace("_", " ")})`,
      createdByUserId: input.userId,
      createdAt: nowIso,
    };

    await db.collection("settlements").insertOne({ ...settlement });
    await db.collection("ledger").insertOne({ ...ledgerEntry });

    return { settlement, ledgerEntry };
  }

  async upsertSupplierBalance(input: UpsertSupplierBalanceInput): Promise<{
    supplier: SupplierAccount;
    ledgerEntry: LedgerEntry;
  }> {
    const db = await this.getDb();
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

    const existing = await db
      .collection<SupplierAccount>("suppliers")
      .findOne(
        { tenantId: input.tenantId, supplierNameLower },
        { projection: { _id: 0 } },
      );

    let supplier: SupplierAccount;
    if (existing) {
      supplier = {
        ...existing,
        supplierName,
        oldBalance,
        lastBillAmount: currentBillAmount,
        runningBalance,
        billDate,
        notes: input.notes?.trim() || existing.notes,
        updatedAt: nowIso,
      };
      await db.collection("suppliers").updateOne(
        { tenantId: input.tenantId, supplierNameLower },
        {
          $set: {
            supplierName,
            oldBalance,
            lastBillAmount: currentBillAmount,
            runningBalance,
            billDate,
            notes: supplier.notes,
            updatedAt: nowIso,
          },
        },
      );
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
      await db.collection("suppliers").insertOne({ ...supplier });
    }

    const { inventoryAssetValue, runningReceivableBalance } =
      await this.getTenantBalances(db, input.tenantId);

    const ledgerEntry: LedgerEntry = {
      id: newId("led"),
      tenantId: input.tenantId,
      type: "SUPPLIER_BALANCE",
      partyName: supplierName,
      inventoryCostDelta: 0,
      receivableDelta: 0,
      inventoryCostBalanceAfter: inventoryAssetValue,
      receivableBalanceAfter: runningReceivableBalance,
      reference: `SUP-${Date.now().toString().slice(-5)}`,
      notes: input.notes?.trim()
        ? `${input.notes.trim()} (Old: ${oldBalance} + Bill: ${currentBillAmount} = Updated: ${runningBalance})`
        : `Supplier balance updated (Old: ${oldBalance} + Bill: ${currentBillAmount} = ${runningBalance})`,
      billDate,
      createdByUserId: input.userId,
      createdAt: nowIso,
    };

    await db.collection("ledger").insertOne({ ...ledgerEntry });
    return { supplier, ledgerEntry };
  }

  async commitScannedBill(input: CommitScannedBillInput): Promise<CommitScannedBillResult> {
    const db = await this.getDb();
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new Error("At least one bill item is required to commit to stock.");
    }

    const [tenant, rawCategories, rawItems, balances] = await Promise.all([
      this.findTenantById(input.tenantId),
      db
        .collection<Category>("categories")
        .find({ tenantId: input.tenantId }, { projection: { _id: 0 } })
        .toArray(),
      db
        .collection<InventoryItem>("items")
        .find({ tenantId: input.tenantId, isDeleted: { $ne: true } }, { projection: { _id: 0 } })
        .toArray(),
      this.getTenantBalances(db, input.tenantId),
    ]);

    const categories: Category[] = rawCategories.map((c) => ({ ...c }));
    const activeItems = rawItems.map(normalizeMongoItem);
    const supplierName = input.supplierName?.trim() || "";
    const billDate = input.billDate?.trim() || new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();
    const billBatchId = newId("bill");

    let runningInv = balances.inventoryAssetValue;
    const currentReceivable = balances.runningReceivableBalance;

    let addedCount = 0;
    let updatedCount = 0;
    let createdCategoriesCount = 0;
    let billTotal = 0;

    const existingSkus = new Set(activeItems.map((i) => i.sku.toUpperCase()));
    const ledgerToInsert: LedgerEntry[] = [];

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
      const matchedCat = categories.find(
        (c) =>
          c.slug === catSlug ||
          normalizeStockMatchKey(c.name) === normCatKey,
      );

      const existingItem = activeItems.find((i) => {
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

        await db.collection("items").updateOne(
          { tenantId: input.tenantId, id: existingItem.id, isDeleted: { $ne: true } },
          {
            $inc: { qtyOnHand: qty },
            $set: {
              unitCostPrice: unitCost,
              supplierRef: existingItem.supplierRef,
              updatedAt: nowIso,
            },
          },
        );

        const rateNote =
          prevCost !== unitCost
            ? `Batch rate: ${unitCost} · Prev cost: ${prevCost}`
            : `@ ${unitCost}`;

        runningInv = roundMoney(runningInv + costDelta);
        ledgerToInsert.push({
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
        let cat = categories.find(
          (c) =>
            c.slug === catSlug ||
            c.name.trim().toLowerCase() === norm.category.trim().toLowerCase(),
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
          await db.collection("categories").insertOne({ ...cat });
          categories.push(cat);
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
        await db.collection("items").insertOne({ ...newItem });
        activeItems.push(newItem);

        const costDelta = roundMoney(qty * unitCost);
        runningInv = roundMoney(runningInv + costDelta);
        ledgerToInsert.push({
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
      const existingSup = await db
        .collection<SupplierAccount>("suppliers")
        .findOne(
          { tenantId: input.tenantId, supplierNameLower: lower },
          { projection: { _id: 0 } },
        );

      const oldBalance =
        input.oldBalance !== undefined && Number.isFinite(input.oldBalance)
          ? roundMoney(input.oldBalance)
          : existingSup
            ? existingSup.runningBalance
            : 0;
      const runningBalance = computeUpdatedSupplierBalance(oldBalance, billTotal);

      if (existingSup) {
        supplier = {
          ...existingSup,
          supplierName,
          oldBalance,
          lastBillAmount: billTotal,
          runningBalance,
          billDate,
          updatedAt: nowIso,
        };
        await db.collection("suppliers").updateOne(
          { tenantId: input.tenantId, supplierNameLower: lower },
          {
            $set: {
              supplierName,
              oldBalance,
              lastBillAmount: billTotal,
              runningBalance,
              billDate,
              updatedAt: nowIso,
            },
          },
        );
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
        await db.collection("suppliers").insertOne({ ...supplier });
      }

      ledgerToInsert.push({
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

    if (ledgerToInsert.length > 0) {
      await db.collection("ledger").insertMany(ledgerToInsert.map((l) => ({ ...l })));
    }

    return {
      addedCount,
      updatedCount,
      createdCategoriesCount,
      billTotal,
      supplier,
    };
  }

  async listExpenses(tenantId: string): Promise<ShopExpense[]> {
    const db = await this.getDb();
    return db
      .collection<ShopExpense>("expenses")
      .find({ tenantId: String(tenantId) }, { projection: { _id: 0 } })
      .sort({ expenseDate: -1, createdAt: -1 })
      .toArray();
  }

  async createExpense(input: CreateExpenseInput): Promise<ShopExpense> {
    const db = await this.getDb();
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
      tenantId: String(input.tenantId),
      title,
      category: input.category,
      amount,
      expenseDate,
      paymentMode: input.paymentMode,
      source: input.source,
      notes: input.notes?.trim() || undefined,
      createdByUserId: String(input.userId),
      createdAt: nowIso,
    };

    await db.collection("expenses").insertOne({ ...expense });
    return expense;
  }

  async deleteExpense(tenantId: string, expenseId: string): Promise<void> {
    const db = await this.getDb();
    const res = await db
      .collection("expenses")
      .deleteOne({ tenantId: String(tenantId), id: String(expenseId) });
    if (res.deletedCount === 0) {
      throw new Error("Expense record not found in this workspace.");
    }
  }

  async listWeeklyCycles(tenantId: string): Promise<WeeklyCycle[]> {
    const db = await this.getDb();
    await this.ensureActiveWeeklyCycleMongo(db, tenantId);
    return db
      .collection<WeeklyCycle>("weekly_cycles")
      .find({ tenantId: String(tenantId) }, { projection: { _id: 0 } })
      .sort({ createdAt: -1 })
      .toArray();
  }

  async listSupplierPayments(tenantId: string): Promise<SupplierPaymentEntry[]> {
    const db = await this.getDb();
    return db
      .collection<SupplierPaymentEntry>("supplier_payments")
      .find({ tenantId: String(tenantId) }, { projection: { _id: 0 } })
      .sort({ paymentDate: -1, createdAt: -1 })
      .toArray();
  }

  async createSupplierPayment(
    input: CreateSupplierPaymentInput,
  ): Promise<SupplierPaymentEntry> {
    const db = await this.getDb();
    const rawPartyName = input.partyName.trim();
    if (!rawPartyName && !input.supplierId) {
      throw new Error("Supplier / Party name is required.");
    }
    const amount = roundMoney(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Payment amount must be greater than zero.");
    }

    const cleanTenantId = String(input.tenantId);

    // Resolve linked supplier strictly scoped to this tenant
    let linkedSupplier: SupplierAccount | null = null;
    if (input.supplierId) {
      linkedSupplier = await db
        .collection<SupplierAccount>("suppliers")
        .findOne(
          { tenantId: cleanTenantId, id: String(input.supplierId) },
          { projection: { _id: 0 } },
        );
      if (!linkedSupplier) {
        throw new Error("Selected supplier was not found in this workspace.");
      }
    } else if (rawPartyName) {
      linkedSupplier = await db
        .collection<SupplierAccount>("suppliers")
        .findOne(
          { tenantId: cleanTenantId, supplierNameLower: rawPartyName.toLowerCase() },
          { projection: { _id: 0 } },
        );
    }

    const partyName = linkedSupplier ? linkedSupplier.supplierName : rawPartyName;
    if (!partyName) {
      throw new Error("Supplier / Party name is required.");
    }

    const activeCycle = await this.ensureActiveWeeklyCycleMongo(db, cleanTenantId);
    let targetCycle = activeCycle;
    if (input.weekCycleId) {
      const requested = await db
        .collection<WeeklyCycle>("weekly_cycles")
        .findOne(
          { tenantId: cleanTenantId, id: String(input.weekCycleId) },
          { projection: { _id: 0 } },
        );
      if (!requested) {
        throw new Error("Selected weekly cycle does not exist in this workspace.");
      }
      targetCycle = requested;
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

      await db.collection("suppliers").updateOne(
        { tenantId: cleanTenantId, id: linkedSupplier.id },
        {
          $set: {
            runningBalance: balanceAfter,
            updatedAt: nowIso,
          },
        },
      );
    }

    const entryId = newId("spay");
    const entry: SupplierPaymentEntry = {
      id: entryId,
      tenantId: cleanTenantId,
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
      createdByUserId: String(input.userId),
      createdAt: nowIso,
    };

    await db.collection("supplier_payments").insertOne({ ...entry });

    if (linkedSupplier) {
      const balances = await this.getTenantBalances(db, cleanTenantId);
      const ledgerEntry: LedgerEntry = {
        id: newId("led"),
        tenantId: cleanTenantId,
        type: "SUPPLIER_BALANCE",
        partyName,
        inventoryCostDelta: 0,
        receivableDelta: 0,
        inventoryCostBalanceAfter: balances.inventoryAssetValue,
        receivableBalanceAfter: balances.runningReceivableBalance,
        reference: `SPAY-${entryId.slice(-5).toUpperCase()}`,
        notes: `Outgoing supplier payment (${entry.paymentMode}) of ${amount} to ${partyName} (Before: ${balanceBefore} → Remaining: ${balanceAfter})${entry.notes ? ` · ${entry.notes}` : ""}`,
        billDate: paymentDate,
        createdByUserId: String(input.userId),
        createdAt: nowIso,
      };
      await db.collection("ledger").insertOne({ ...ledgerEntry });
    }

    return entry;
  }

  async listAuditLogs(tenantId: string, limit = 100): Promise<AuditLogEntry[]> {
    const db = await this.getDb();
    return db
      .collection<AuditLogEntry>("audit_logs")
      .find({ tenantId: String(tenantId) }, { projection: { _id: 0 } })
      .sort({ createdAt: -1 })
      .limit(Math.max(1, Math.min(250, limit)))
      .toArray();
  }

  private async insertAuditLogMongo(
    db: Db,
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
  ): Promise<AuditLogEntry> {
    const actor = params.userId
      ? await this.findUserById(params.tenantId, params.userId)
      : null;

    const entry: AuditLogEntry = {
      id: newId("aud"),
      tenantId: String(params.tenantId),
      action: params.action,
      targetType: params.targetType,
      targetId: String(params.targetId),
      targetReference: params.targetReference,
      summary: params.summary,
      actorUserId: params.userId || "system",
      actorEmail: actor?.email || "owner@workspace",
      actorName: actor?.fullName || "Owner",
      oldValues: params.oldValues,
      newValues: params.newValues,
      createdAt: new Date().toISOString(),
    };
    await db.collection("audit_logs").insertOne({ ...entry });
    return entry;
  }

  private async recalculateAndPersistMongoSnapshots(
    db: Db,
    tenantId: string,
  ): Promise<{ ledger: LedgerEntry[]; settlements: WeeklySettlement[] }> {
    const cleanTenantId = String(tenantId);
    const [rawLedger, rawSettlements] = await Promise.all([
      db
        .collection<LedgerEntry>("ledger")
        .find({ tenantId: cleanTenantId }, { projection: { _id: 0 } })
        .toArray(),
      db
        .collection<WeeklySettlement>("settlements")
        .find({ tenantId: cleanTenantId }, { projection: { _id: 0 } })
        .toArray(),
    ]);

    const recalculated = recalculateLedgerAndSettlementSnapshots(
      rawLedger,
      rawSettlements,
    );

    if (recalculated.ledger.length > 0) {
      await db.collection("ledger").bulkWrite(
        recalculated.ledger.map((l) => ({
          updateOne: {
            filter: { tenantId: cleanTenantId, id: l.id },
            update: {
              $set: {
                inventoryCostBalanceAfter: l.inventoryCostBalanceAfter,
                receivableBalanceAfter: l.receivableBalanceAfter,
              },
            },
          },
        })),
      );
    }

    if (recalculated.settlements.length > 0) {
      await db.collection("settlements").bulkWrite(
        recalculated.settlements.map((s) => ({
          updateOne: {
            filter: { tenantId: cleanTenantId, id: s.id },
            update: {
              $set: {
                settledAmount: s.settledAmount,
                receivableBefore: s.receivableBefore,
                receivableAfter: s.receivableAfter,
              },
            },
          },
        })),
      );
    }

    return recalculated;
  }

  async editSupplierPayment(
    input: EditSupplierPaymentInput,
  ): Promise<{ payment: SupplierPaymentEntry; auditLog: AuditLogEntry }> {
    const db = await this.getDb();
    const cleanTenantId = String(input.tenantId);
    const cleanPaymentId = String(input.paymentId);

    const existing = await db
      .collection<SupplierPaymentEntry>("supplier_payments")
      .findOne(
        { tenantId: cleanTenantId, id: cleanPaymentId },
        { projection: { _id: 0 } },
      );
    if (!existing) {
      throw new Error("Supplier payment record not found in this workspace.");
    }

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

    // Step 1: Reverse prior supplier deduction if previously linked
    if (existing.supplierId) {
      const oldSup = await db
        .collection<SupplierAccount>("suppliers")
        .findOne(
          { tenantId: cleanTenantId, id: existing.supplierId },
          { projection: { _id: 0 } },
        );
      if (oldSup) {
        await db.collection("suppliers").updateOne(
          { tenantId: cleanTenantId, id: oldSup.id },
          {
            $set: {
              runningBalance: roundMoney(oldSup.runningBalance + existing.amount),
              updatedAt: nowIso,
            },
          },
        );
      }
    }

    // Step 2: Resolve next linked supplier & deduct new amount cleanly
    let nextSupplier: SupplierAccount | null = null;
    if (input.supplierId) {
      nextSupplier = await db
        .collection<SupplierAccount>("suppliers")
        .findOne(
          { tenantId: cleanTenantId, id: String(input.supplierId) },
          { projection: { _id: 0 } },
        );
      if (!nextSupplier) {
        // Restore old supplier deduction before aborting
        if (existing.supplierId) {
          const rollbackSup = await db
            .collection<SupplierAccount>("suppliers")
            .findOne(
              { tenantId: cleanTenantId, id: existing.supplierId },
              { projection: { _id: 0 } },
            );
          if (rollbackSup) {
            await db.collection("suppliers").updateOne(
              { tenantId: cleanTenantId, id: rollbackSup.id },
              { $set: { runningBalance: roundMoney(rollbackSup.runningBalance - existing.amount) } },
            );
          }
        }
        throw new Error("Selected supplier was not found in this workspace.");
      }
    } else if (rawPartyName) {
      nextSupplier = await db
        .collection<SupplierAccount>("suppliers")
        .findOne(
          { tenantId: cleanTenantId, supplierNameLower: rawPartyName.toLowerCase() },
          { projection: { _id: 0 } },
        );
    }

    const nextPartyName = nextSupplier ? nextSupplier.supplierName : rawPartyName;
    const nextDate =
      input.paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(input.paymentDate)
        ? input.paymentDate
        : existing.paymentDate;
    const nextMode: SupplierPaymentEntry["paymentMode"] =
      input.paymentMode === "Bank / Online" ? "Bank / Online" : "Cash";
    const nextNotes = input.notes?.trim() || undefined;

    let balanceBefore: number | undefined;
    let balanceAfter: number | undefined;
    if (nextSupplier) {
      balanceBefore = roundMoney(nextSupplier.runningBalance);
      balanceAfter = roundMoney(balanceBefore - nextAmount);
      await db.collection("suppliers").updateOne(
        { tenantId: cleanTenantId, id: nextSupplier.id },
        {
          $set: {
            runningBalance: balanceAfter,
            updatedAt: nowIso,
          },
        },
      );
    }

    const updated: SupplierPaymentEntry = {
      ...existing,
      supplierId: nextSupplier?.id,
      balanceBefore,
      balanceAfter,
      partyName: nextPartyName,
      amount: nextAmount,
      paymentDate: nextDate,
      paymentMode: nextMode,
      notes: nextNotes,
    };

    await db.collection("supplier_payments").updateOne(
      { tenantId: cleanTenantId, id: cleanPaymentId },
      {
        $set: {
          supplierId: updated.supplierId ?? null,
          balanceBefore: updated.balanceBefore ?? null,
          balanceAfter: updated.balanceAfter ?? null,
          partyName: updated.partyName,
          amount: updated.amount,
          paymentDate: updated.paymentDate,
          paymentMode: updated.paymentMode,
          notes: updated.notes ?? null,
        },
      },
    );

    const spayRef = `SPAY-${cleanPaymentId.slice(-5).toUpperCase()}`;
    const spayLedger = await db
      .collection<LedgerEntry>("ledger")
      .findOne({ tenantId: cleanTenantId, reference: spayRef }, { projection: { _id: 0 } });
    if (spayLedger) {
      await db.collection("ledger").updateOne(
        { tenantId: cleanTenantId, id: spayLedger.id },
        {
          $set: {
            partyName: nextPartyName,
            billDate: nextDate,
            notes: nextSupplier
              ? `Outgoing supplier payment (${nextMode}) of ${nextAmount} to ${nextPartyName} (Before: ${balanceBefore} → Remaining: ${balanceAfter})${nextNotes ? ` · ${nextNotes}` : ""}`
              : `Outgoing supplier payment (${nextMode}) of ${nextAmount} to ${nextPartyName}${nextNotes ? ` · ${nextNotes}` : ""}`,
          },
        },
      );
    }

    const auditLog = await this.insertAuditLogMongo(db, {
      tenantId: cleanTenantId,
      userId: input.userId,
      action: "EDIT",
      targetType: "supplier_payment",
      targetId: cleanPaymentId,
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

    return { payment: updated, auditLog };
  }

  async deleteSupplierPayment(
    tenantId: string,
    paymentId: string,
    actorUserId?: string,
  ): Promise<void> {
    const db = await this.getDb();
    const cleanTenantId = String(tenantId);
    const cleanPaymentId = String(paymentId);

    const existing = await db
      .collection<SupplierPaymentEntry>("supplier_payments")
      .findOne(
        { tenantId: cleanTenantId, id: cleanPaymentId },
        { projection: { _id: 0 } },
      );

    if (!existing) {
      throw new Error("Supplier payment record not found in this workspace.");
    }

    const res = await db
      .collection("supplier_payments")
      .deleteOne({ tenantId: cleanTenantId, id: cleanPaymentId });
    if (res.deletedCount === 0) {
      throw new Error("Supplier payment record not found in this workspace.");
    }

    if (existing.supplierId) {
      const linkedSupplier = await db
        .collection<SupplierAccount>("suppliers")
        .findOne(
          { tenantId: cleanTenantId, id: existing.supplierId },
          { projection: { _id: 0 } },
        );
      if (linkedSupplier) {
        const nowIso = new Date().toISOString();
        const restoredBalance = roundMoney(linkedSupplier.runningBalance + existing.amount);
        await db.collection("suppliers").updateOne(
          { tenantId: cleanTenantId, id: linkedSupplier.id },
          {
            $set: {
              runningBalance: restoredBalance,
              updatedAt: nowIso,
            },
          },
        );
      }
    }

    await this.insertAuditLogMongo(db, {
      tenantId: cleanTenantId,
      userId: actorUserId,
      action: "DELETE",
      targetType: "supplier_payment",
      targetId: cleanPaymentId,
      targetReference: `SPAY-${cleanPaymentId.slice(-5).toUpperCase()}`,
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
  }

  async editLedgerEntry(
    input: EditLedgerEntryInput,
  ): Promise<{ ledgerEntry: LedgerEntry; auditLog: AuditLogEntry }> {
    const db = await this.getDb();
    const cleanTenantId = String(input.tenantId);
    const cleanEntryId = String(input.entryId);

    const entry = await db
      .collection<LedgerEntry>("ledger")
      .findOne({ tenantId: cleanTenantId, id: cleanEntryId }, { projection: { _id: 0 } });
    if (!entry) {
      throw new Error("Ledger entry not found in this workspace.");
    }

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

    const originalReference = entry.reference;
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

      const rawNextItem = await db
        .collection<InventoryItem>("items")
        .findOne(
          { tenantId: cleanTenantId, id: nextItemId, isDeleted: { $ne: true } },
          { projection: { _id: 0 } },
        );
      if (!rawNextItem) {
        throw new Error("Selected inventory SKU was not found in this workspace.");
      }
      const nextItem = normalizeMongoItem(rawNextItem);

      let unitCost = entry.unitCostPrice ?? nextItem.unitCostPrice;
      if (nextItem.id === entry.itemId) {
        const stockDelta = oldQty - nextQty; // positive restores stock, negative deducts
        if (nextItem.qtyOnHand + stockDelta < 0) {
          throw new Error(
            `Insufficient stock for ${nextItem.sku} (${nextItem.name}): only ${nextItem.qtyOnHand} left in inventory.`,
          );
        }
        if (stockDelta !== 0) {
          const filter: Record<string, unknown> = {
            tenantId: cleanTenantId,
            id: nextItem.id,
            isDeleted: { $ne: true },
          };
          if (stockDelta < 0) {
            filter.qtyOnHand = { $gte: Math.abs(stockDelta) };
          }
          const stockRes = await db.collection("items").updateOne(filter, {
            $inc: { qtyOnHand: stockDelta },
            $set: { updatedAt: nowIso },
          });
          if (stockRes.modifiedCount === 0) {
            throw new Error("Stock level changed concurrently; please retry edit.");
          }
        }
      } else {
        if (nextItem.qtyOnHand < nextQty) {
          throw new Error(
            `Insufficient stock for ${nextItem.sku} (${nextItem.name}): requested ${nextQty}, available ${nextItem.qtyOnHand}.`,
          );
        }
        const deductRes = await db.collection("items").updateOne(
          {
            tenantId: cleanTenantId,
            id: nextItem.id,
            isDeleted: { $ne: true },
            qtyOnHand: { $gte: nextQty },
          },
          { $inc: { qtyOnHand: -nextQty }, $set: { updatedAt: nowIso } },
        );
        if (deductRes.modifiedCount === 0) {
          throw new Error("Stock level changed concurrently; please retry edit.");
        }
        if (entry.itemId && oldQty > 0) {
          await db.collection("items").updateOne(
            { tenantId: cleanTenantId, id: entry.itemId },
            { $inc: { qtyOnHand: oldQty }, $set: { updatedAt: nowIso } },
          );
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
        const rawItem = await db
          .collection<InventoryItem>("items")
          .findOne(
            { tenantId: cleanTenantId, id: entry.itemId, isDeleted: { $ne: true } },
            { projection: { _id: 0 } },
          );
        if (!rawItem) {
          throw new Error("Linked inventory SKU was deleted; cannot change quantity.");
        }
        const item = normalizeMongoItem(rawItem);
        const qtyDelta = nextQty - oldQty;
        if (item.qtyOnHand + qtyDelta < 0) {
          throw new Error(
            `Cannot reduce stock-in quantity below zero remaining stock (${item.qtyOnHand} pcs currently left).`,
          );
        }
        const updRes = await db.collection("items").updateOne(
          {
            tenantId: cleanTenantId,
            id: item.id,
            isDeleted: { $ne: true },
            ...(qtyDelta < 0 ? { qtyOnHand: { $gte: Math.abs(qtyDelta) } } : {}),
          },
          { $inc: { qtyOnHand: qtyDelta }, $set: { updatedAt: nowIso } },
        );
        if (updRes.modifiedCount === 0) {
          throw new Error("Stock level changed concurrently; please retry edit.");
        }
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

    await db.collection("ledger").updateOne(
      { tenantId: cleanTenantId, id: cleanEntryId },
      { $set: { ...updated } },
    );

    if (entry.type === "WEEKLY_SETTLEMENT") {
      const linkedStl =
        (await db.collection<WeeklySettlement>("settlements").findOne(
          {
            tenantId: cleanTenantId,
            reference: originalReference,
            createdAt: originalCreatedAt,
          },
          { projection: { _id: 0 } },
        )) ??
        (await db.collection<WeeklySettlement>("settlements").findOne(
          { tenantId: cleanTenantId, reference: originalReference },
          { projection: { _id: 0 } },
        ));
      if (linkedStl) {
        await db.collection("settlements").updateOne(
          { tenantId: cleanTenantId, id: linkedStl.id },
          {
            $set: {
              settledAmount: roundMoney(Math.abs(updated.receivableDelta)),
              recipientName: updated.partyName ?? null,
              reference: updated.reference,
              notes: updated.notes,
              createdAt: updated.createdAt,
            },
          },
        );
      }
    }

    const { ledger: recalculated } =
      await this.recalculateAndPersistMongoSnapshots(db, cleanTenantId);
    const finalEntry = recalculated.find((l) => l.id === cleanEntryId) ?? updated;

    const auditLog = await this.insertAuditLogMongo(db, {
      tenantId: cleanTenantId,
      userId: input.userId,
      action: "EDIT",
      targetType: entry.type === "SALE_DISPATCH" ? "sale_dispatch" : "ledger_entry",
      targetId: cleanEntryId,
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

    return { ledgerEntry: finalEntry, auditLog };
  }

  async deleteLedgerEntry(input: {
    tenantId: string;
    userId: string;
    entryId: string;
    expectedType?: LedgerEntryType;
  }): Promise<{ auditLog: AuditLogEntry; restoredQty?: number }> {
    const db = await this.getDb();
    const cleanTenantId = String(input.tenantId);
    const cleanEntryId = String(input.entryId);

    const entry = await db
      .collection<LedgerEntry>("ledger")
      .findOne({ tenantId: cleanTenantId, id: cleanEntryId }, { projection: { _id: 0 } });
    if (!entry) {
      throw new Error("Ledger entry not found in this workspace.");
    }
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
      await db.collection("items").updateOne(
        { tenantId: cleanTenantId, id: entry.itemId },
        { $inc: { qtyOnHand: restoredQty }, $set: { updatedAt: nowIso } },
      );
    } else if (
      (entry.type === "STOCK_IN" || entry.type === "OPENING_STOCK") &&
      entry.itemId &&
      (entry.quantity ?? 0) > 0
    ) {
      const qty = entry.quantity ?? 0;
      const item = await db
        .collection<InventoryItem>("items")
        .findOne(
          { tenantId: cleanTenantId, id: entry.itemId, isDeleted: { $ne: true } },
          { projection: { _id: 0 } },
        );
      if (item) {
        if (item.qtyOnHand < qty) {
          throw new Error(
            `Cannot delete stock-in record for ${item.sku}: ${qty - item.qtyOnHand} unit(s) already sold.`,
          );
        }
        await db.collection("items").updateOne(
          { tenantId: cleanTenantId, id: item.id, qtyOnHand: { $gte: qty } },
          { $inc: { qtyOnHand: -qty }, $set: { updatedAt: nowIso } },
        );
      }
    } else if (entry.type === "WEEKLY_SETTLEMENT") {
      await db.collection("settlements").deleteOne({
        tenantId: cleanTenantId,
        reference: entry.reference,
        createdAt: entry.createdAt,
      });
    }

    await db
      .collection("ledger")
      .deleteOne({ tenantId: cleanTenantId, id: cleanEntryId });

    await this.recalculateAndPersistMongoSnapshots(db, cleanTenantId);

    const summary =
      entry.type === "SALE_DISPATCH"
        ? `Returned / Deleted Sale (${entry.reference}) · Restored +${restoredQty} units to ${entry.itemSku || entry.itemName || "inventory"}`
        : `Deleted ${entry.type} (${entry.reference})`;

    const auditLog = await this.insertAuditLogMongo(db, {
      tenantId: cleanTenantId,
      userId: input.userId,
      action: "DELETE",
      targetType: entry.type === "SALE_DISPATCH" ? "sale_dispatch" : "ledger_entry",
      targetId: cleanEntryId,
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

    return { auditLog, restoredQty };
  }

  async editWeeklySettlement(
    input: EditWeeklySettlementInput,
  ): Promise<{ settlement: WeeklySettlement; auditLog: AuditLogEntry }> {
    const db = await this.getDb();
    const cleanTenantId = String(input.tenantId);
    const cleanSettlementId = String(input.settlementId);

    const existing = await db
      .collection<WeeklySettlement>("settlements")
      .findOne(
        { tenantId: cleanTenantId, id: cleanSettlementId },
        { projection: { _id: 0 } },
      );
    if (!existing) {
      throw new Error("Weekly settlement not found in this workspace.");
    }

    const nextAmount = roundMoney(input.settledAmount);
    if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
      throw new Error("Settlement amount must be greater than zero.");
    }

    const oldValues: Record<string, unknown> = {
      settledAmount: existing.settledAmount,
      recipientName: existing.recipientName ?? "",
      settlementMethod: existing.settlementMethod,
      weekLabel: existing.weekLabel,
      reference: existing.reference,
      notes: existing.notes,
      date: existing.createdAt.slice(0, 10),
    };

    const nextRecipient =
      input.recipientName !== undefined
        ? input.recipientName.trim() || undefined
        : existing.recipientName;
    const nextMethod = input.settlementMethod ?? existing.settlementMethod;
    const nextWeekLabel =
      input.weekLabel !== undefined && input.weekLabel.trim()
        ? input.weekLabel.trim()
        : existing.weekLabel;
    const nextRef =
      input.reference !== undefined && input.reference.trim()
        ? input.reference.trim()
        : existing.reference;
    const nextNotes =
      input.notes !== undefined
        ? input.notes.trim() || existing.notes
        : existing.notes;
    const nextCreatedAt =
      input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date)
        ? `${input.date}${existing.createdAt.slice(10) || "T12:00:00.000Z"}`
        : existing.createdAt;

    const linkedLedger =
      (await db.collection<LedgerEntry>("ledger").findOne(
        {
          tenantId: cleanTenantId,
          type: "WEEKLY_SETTLEMENT",
          reference: existing.reference,
          createdAt: existing.createdAt,
        },
        { projection: { _id: 0 } },
      )) ??
      (await db.collection<LedgerEntry>("ledger").findOne(
        {
          tenantId: cleanTenantId,
          type: "WEEKLY_SETTLEMENT",
          reference: existing.reference,
        },
        { projection: { _id: 0 } },
      ));

    await db.collection("settlements").updateOne(
      { tenantId: cleanTenantId, id: cleanSettlementId },
      {
        $set: {
          settledAmount: nextAmount,
          recipientName: nextRecipient ?? null,
          settlementMethod: nextMethod,
          weekLabel: nextWeekLabel,
          reference: nextRef,
          notes: nextNotes,
          createdAt: nextCreatedAt,
        },
      },
    );

    if (linkedLedger) {
      await db.collection("ledger").updateOne(
        { tenantId: cleanTenantId, id: linkedLedger.id },
        {
          $set: {
            partyName: nextRecipient ?? null,
            receivableDelta: -nextAmount,
            reference: nextRef,
            notes: `${nextNotes} (${nextMethod.replace("_", " ")})`,
            createdAt: nextCreatedAt,
          },
        },
      );
    }

    const { settlements: recalculatedSettlements } =
      await this.recalculateAndPersistMongoSnapshots(db, cleanTenantId);
    const finalSettlement =
      recalculatedSettlements.find((s) => s.id === cleanSettlementId) ?? {
        ...existing,
        settledAmount: nextAmount,
        recipientName: nextRecipient,
        settlementMethod: nextMethod,
        weekLabel: nextWeekLabel,
        reference: nextRef,
        notes: nextNotes,
        createdAt: nextCreatedAt,
      };

    const auditLog = await this.insertAuditLogMongo(db, {
      tenantId: cleanTenantId,
      userId: input.userId,
      action: "EDIT",
      targetType: "settlement",
      targetId: cleanSettlementId,
      targetReference: finalSettlement.reference,
      summary: `Edited weekly settlement (${finalSettlement.reference}): ${existing.settledAmount} → ${finalSettlement.settledAmount}`,
      oldValues,
      newValues: {
        settledAmount: finalSettlement.settledAmount,
        recipientName: finalSettlement.recipientName ?? "",
        settlementMethod: finalSettlement.settlementMethod,
        weekLabel: finalSettlement.weekLabel,
        reference: finalSettlement.reference,
        notes: finalSettlement.notes,
        date: finalSettlement.createdAt.slice(0, 10),
      },
    });

    return { settlement: finalSettlement, auditLog };
  }

  async deleteWeeklySettlement(input: {
    tenantId: string;
    userId: string;
    settlementId: string;
  }): Promise<{ auditLog: AuditLogEntry }> {
    const db = await this.getDb();
    const cleanTenantId = String(input.tenantId);
    const cleanSettlementId = String(input.settlementId);

    const existing = await db
      .collection<WeeklySettlement>("settlements")
      .findOne(
        { tenantId: cleanTenantId, id: cleanSettlementId },
        { projection: { _id: 0 } },
      );
    if (!existing) {
      throw new Error("Weekly settlement not found in this workspace.");
    }

    await db
      .collection("settlements")
      .deleteOne({ tenantId: cleanTenantId, id: cleanSettlementId });

    await db.collection("ledger").deleteOne({
      tenantId: cleanTenantId,
      type: "WEEKLY_SETTLEMENT",
      reference: existing.reference,
      createdAt: existing.createdAt,
    });

    await this.recalculateAndPersistMongoSnapshots(db, cleanTenantId);

    const auditLog = await this.insertAuditLogMongo(db, {
      tenantId: cleanTenantId,
      userId: input.userId,
      action: "DELETE",
      targetType: "settlement",
      targetId: cleanSettlementId,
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

    return { auditLog };
  }

  async archiveWeeklyCycle(input: ArchiveWeeklyCycleInput): Promise<{
    archivedCycle: WeeklyCycle;
    nextActiveCycle: WeeklyCycle;
    archivedPaymentsCount: number;
  }> {
    const db = await this.getDb();
    const activeCycle = await this.ensureActiveWeeklyCycleMongo(db, input.tenantId);

    const targetCycleId = input.weekCycleId || activeCycle.id;
    const cycle = await db
      .collection<WeeklyCycle>("weekly_cycles")
      .findOne(
        { tenantId: String(input.tenantId), id: String(targetCycleId) },
        { projection: { _id: 0 } },
      );

    if (!cycle) {
      throw new Error("Weekly cycle not found in this workspace.");
    }
    if (cycle.status === "archived") {
      throw new Error("This week is already archived.");
    }

    const nowIso = new Date().toISOString();
    const finalLabel = input.customLabel?.trim() || cycle.label;

    await db.collection("weekly_cycles").updateOne(
      { tenantId: String(input.tenantId), id: cycle.id },
      {
        $set: {
          label: finalLabel,
          status: "archived",
          archivedAt: nowIso,
          archivedByUserId: String(input.userId),
        },
      },
    );

    const payRes = await db.collection("supplier_payments").updateMany(
      { tenantId: String(input.tenantId), weekCycleId: cycle.id },
      { $set: { archived: true } },
    );

    // Zero auto-delete: past records stay intact, and a fresh active weekly view is opened immediately
    const existingCyclesCount = await db
      .collection("weekly_cycles")
      .countDocuments({ tenantId: String(input.tenantId) });
    const bounds = getMondayToSundayCycleBounds();
    const nextLabel =
      bounds.label === finalLabel
        ? `${bounds.label} · Batch ${existingCyclesCount + 1}`
        : bounds.label;

    const nextActiveCycle: WeeklyCycle = {
      id: newId("wkc"),
      tenantId: String(input.tenantId),
      label: nextLabel,
      startDate: bounds.startDate,
      endDate: bounds.endDate,
      status: "active",
      createdAt: new Date(Date.now() + 1).toISOString(),
    };
    await db.collection("weekly_cycles").insertOne({ ...nextActiveCycle });

    return {
      archivedCycle: {
        ...cycle,
        label: finalLabel,
        status: "archived",
        archivedAt: nowIso,
        archivedByUserId: input.userId,
      },
      nextActiveCycle,
      archivedPaymentsCount: payRes.modifiedCount,
    };
  }

  async checkAuthLockout(
    email: string,
    ip: string,
    nowMs: number = Date.now(),
  ): Promise<AuthLockoutStatus> {
    const db = await this.getDb();
    const key = buildAuthLockoutKey(email, ip);
    const record = await db
      .collection<AuthLockoutRecord>("auth_lockouts")
      .findOne({ key }, { projection: { _id: 0 } });
    return evaluateLockoutState(record, nowMs);
  }

  async recordAuthFailure(
    email: string,
    ip: string,
    nowMs: number = Date.now(),
  ): Promise<AuthLockoutStatus> {
    const db = await this.getDb();
    const safeEmail = String(email || "").trim().toLowerCase();
    const safeIp = String(ip || "").trim() || "127.0.0.1";
    const key = buildAuthLockoutKey(safeEmail, safeIp);

    const col = db.collection<AuthLockoutRecord>("auth_lockouts");
    const existing = await col.findOne({ key }, { projection: { _id: 0 } });
    const next = computeNextFailureLockout(existing, nowMs);

    await col.updateOne(
      { key },
      {
        $set: {
          key,
          email: safeEmail,
          ip: safeIp,
          failedAttempts: next.failedAttempts,
          lockUntil: next.lockUntilDate,
          updatedAt: new Date(nowMs).toISOString(),
        },
      },
      { upsert: true },
    );

    return next.status;
  }

  async clearAuthLockout(email: string, ip: string): Promise<void> {
    const db = await this.getDb();
    const safeEmail = String(email || "").trim().toLowerCase();
    const safeIp = String(ip || "").trim() || "127.0.0.1";
    const key = buildAuthLockoutKey(safeEmail, safeIp);

    await db.collection<AuthLockoutRecord>("auth_lockouts").updateOne(
      { key },
      {
        $set: {
          failedAttempts: 0,
          lockUntil: null,
          updatedAt: new Date().toISOString(),
        },
      },
      { upsert: false },
    );
  }

  async resetTenantWorkspace(input: {
    tenantId: string;
    userId: string;
    scope: WorkspaceResetScope;
  }): Promise<{ scope: WorkspaceResetScope; clearedCollections: string[] }> {
    const db = await this.getDb();
    const cleanTenantId = String(input.tenantId);

    const tenant = await this.findTenantById(cleanTenantId);
    if (!tenant) {
      throw new Error("Workspace tenant not found.");
    }

    if (input.scope === "stock_only") {
      await db.collection("items").deleteMany({ tenantId: cleanTenantId });
      return {
        scope: "stock_only",
        clearedCollections: ["items"],
      };
    }

    // full_reset: strictly isolated by tenantId; NEVER touches users, tenants, or other tenants
    const targetCollections = [
      "items",
      "ledger",
      "suppliers",
      "settlements",
      "expenses",
      "weekly_cycles",
      "supplier_payments",
      "audit_logs",
    ];
    await Promise.all(
      targetCollections.map((col) =>
        db.collection(col).deleteMany({ tenantId: cleanTenantId }),
      ),
    );

    return {
      scope: "full_reset",
      clearedCollections: targetCollections,
    };
  }
}
