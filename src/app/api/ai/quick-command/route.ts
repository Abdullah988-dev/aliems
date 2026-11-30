import { NextResponse } from "next/server";
import { callGeminiWithRetry } from "@/lib/ai/gemini-client";
import {
  jsonError,
  readSafeJsonBody,
  requireApiSession,
  safeApiError,
} from "@/lib/api-helpers";
import { getDb } from "@/lib/db";
import { normalizeQuickCommandResult } from "@/lib/quick-command-helpers";
import { enforceApiRateLimit } from "@/lib/rate-limit";
import { formatZodError, quickCommandSchema } from "@/lib/validation";

export async function POST(request: Request) {
  const limited = enforceApiRateLimit(request, "ai:quick-command", 30, 15 * 60 * 1000);
  if (limited) return limited;

  if (new URL(request.url).search) {
    return jsonError("Query parameters are not permitted on state-changing requests.", 400);
  }

  const { session, error } = await requireApiSession();
  if (error) return error;

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    console.error("[POST /api/ai/quick-command] 503: GEMINI_API_KEY is missing.");
    return jsonError("AI command service is not configured on the server.", 503);
  }

  try {
    const bodyRes = await readSafeJsonBody(request);
    if (!bodyRes.ok) return bodyRes.error;

    const parsedInput = quickCommandSchema.safeParse(bodyRes.data);
    if (!parsedInput.success) {
      return jsonError(formatZodError(parsedInput.error), 400);
    }

    const command = parsedInput.data.command;
    const db = await getDb();
    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    if (!overview) {
      return jsonError("Tenant workspace not found.", 404);
    }

    const categoryMap = new Map(overview.categories.map((c) => [c.id, c.name]));
    const activeItems = overview.items.filter((item) => !item.isDeleted);

    const catalogPayload = activeItems.map((item) => ({
      _id: item.id,
      sku: item.sku,
      brand: item.brand,
      name: item.name,
      category: categoryMap.get(item.categoryId) || "",
      qtyOnHand: item.qtyOnHand,
      unitCostPrice: item.unitCostPrice,
      targetSalePrice: item.targetSalePrice ?? null,
    }));

    const suppliersPayload = overview.suppliers.map((s) => ({
      _id: s.id,
      supplierName: s.supplierName,
      runningBalance: s.runningBalance,
    }));

    const systemInstruction = [
      "You are the AliEMS AI Shopkeeper Assistant for a Pakistani electronics, home appliances, and mobile distributor.",
      "Parse natural-language commands written in Roman Urdu, Urdu (transliterated or script), or English.",
      "Examples of Roman Urdu / shopkeeper phrasing:",
      '- "mene royal fan ac/dc ceiling 10000 ka sell kia ha" -> SALE_DISPATCH, brandOrName: "Royal", category: "Ceiling Fan", itemTypeOrModel: "AC/DC", qty: 1, unitPrice: 10000, totalAmount: 10000',
      '- "2 SuperAsia 770 washing machine 14500 ki bechi hain" -> SALE_DISPATCH, qty: 2; "14500 ki" -> unitPrice: 14500, totalAmount: 29000 (if phrasing says "total 29000 ke", divide total by qty accurately).',
      '- "Ali Traders ko 25000 payment di hai" or "umar farooq traders settle 50000" -> SUPPLIER_PAYMENT, partyName: "Ali Traders", qty: 1, unitPrice: 25000, totalAmount: 25000.',
      '- "aaj 10000 kharcha hua", "1500 bijli bill aur 500 chai khana ka kharcha", "2000 mazdoori aur riksha kiraya diya" -> SHOP_EXPENSE, brandOrName: concise expense title (e.g. "Bijli Bill & Chai Khana" or "Daily Shop Kharcha"), category MUST be one of ("Tea & Food", "Electricity & Bills", "Shop Rent", "Transport & Delivery", "Staff & Mazdoori", "Maintenance", "Other"), qty: 1, unitPrice: summed total expense (e.g. 2000), totalAmount: 2000, paymentMode: "Cash" or "Online", expenseDate: today YYYY-MM-DD if not given.',
      "Rules:",
      "- intent MUST be 'SALE_DISPATCH' (selling/bechna/dispatch), 'SUPPLIER_PAYMENT' (paying/settling a supplier/vendor), or 'SHOP_EXPENSE' (shop/daily expenses like kharcha, bill, chai, khana, mazdoori, kiraya, rent, repair, transport).",
      "- matchedItemId MUST be the exact '_id' string from the provided inventory catalog for SALE_DISPATCH, or empty string.",
      "- quantity defaults to 1 if not specified.",
      "- Calculate unitPrice and totalAmount accurately (totalAmount = quantity * unitPrice).",
      "- Populate notes cleanly (e.g., 'Royal Ceiling Fan (AC/DC) - 1 pc @ Rs. 10,000' or 'Bijli Bill & Chai - Rs. 2,000').",
      "- Set warning only if SALE_DISPATCH stock qtyOnHand < quantity or matchedItemId could not be matched.",
    ].join("\n");

    const promptBody = JSON.stringify({
      command,
      todayDate: new Date().toISOString().slice(0, 10),
      currency: overview.tenant.currency,
      inventoryCatalog: catalogPayload,
      suppliersCatalog: suppliersPayload,
    });

    const requestBody = JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { text: systemInstruction },
            { text: `Workspace input JSON:\n${promptBody}` },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            intent: {
              type: "STRING",
              enum: ["SALE_DISPATCH", "SUPPLIER_PAYMENT", "SHOP_EXPENSE"],
            },
            matchedItemId: { type: "STRING", nullable: true },
            brandOrName: { type: "STRING" },
            category: { type: "STRING" },
            itemTypeOrModel: { type: "STRING" },
            quantity: { type: "NUMBER" },
            unitPrice: { type: "NUMBER" },
            totalAmount: { type: "NUMBER" },
            partyName: { type: "STRING" },
            expenseDate: { type: "STRING" },
            paymentMode: { type: "STRING", enum: ["Cash", "Online"] },
            notes: { type: "STRING" },
            warning: { type: "STRING", nullable: true },
          },
          required: [
            "intent",
            "brandOrName",
            "category",
            "itemTypeOrModel",
            "quantity",
            "unitPrice",
            "totalAmount",
            "notes",
          ],
        },
      },
    });

    const geminiResult = await callGeminiWithRetry({
      requestBody,
      contextTag: "POST /api/ai/quick-command",
    });

    if (!geminiResult.ok) {
      return jsonError(
        `AI parser failed: ${geminiResult.error}`,
        geminiResult.status,
      );
    }

    const activeModel = geminiResult.model;
    const rawText = geminiResult.text;

    const parsedJson = JSON.parse(rawText) as Record<string, unknown>;
    const normalized = normalizeQuickCommandResult({
      raw: {
        intent: typeof parsedJson.intent === "string" ? parsedJson.intent : undefined,
        matchedItemId:
          typeof parsedJson.matchedItemId === "string" ? parsedJson.matchedItemId : null,
        brandOrName:
          typeof parsedJson.brandOrName === "string" ? parsedJson.brandOrName : undefined,
        category:
          typeof parsedJson.category === "string" ? parsedJson.category : undefined,
        itemTypeOrModel:
          typeof parsedJson.itemTypeOrModel === "string"
            ? parsedJson.itemTypeOrModel
            : undefined,
        quantity: typeof parsedJson.quantity === "number" ? parsedJson.quantity : undefined,
        unitPrice:
          typeof parsedJson.unitPrice === "number" ? parsedJson.unitPrice : undefined,
        totalAmount:
          typeof parsedJson.totalAmount === "number" ? parsedJson.totalAmount : undefined,
        partyName:
          typeof parsedJson.partyName === "string" ? parsedJson.partyName : undefined,
        notes: typeof parsedJson.notes === "string" ? parsedJson.notes : undefined,
        warning: typeof parsedJson.warning === "string" ? parsedJson.warning : null,
        expenseDate:
          typeof parsedJson.expenseDate === "string" ? parsedJson.expenseDate : undefined,
        paymentMode:
          typeof parsedJson.paymentMode === "string" ? parsedJson.paymentMode : undefined,
      },
      rawCommand: command,
      items: overview.items,
      categories: overview.categories,
      suppliers: overview.suppliers,
    });

    return NextResponse.json({
      model: activeModel,
      parsed: normalized,
    });
  } catch (err) {
    return safeApiError(
      err,
      "Unable to process AI quick command.",
      500,
      "POST /api/ai/quick-command",
    );
  }
}

