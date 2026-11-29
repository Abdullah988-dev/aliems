import { NextResponse } from "next/server";
import {
  callGeminiWithRetry,
  parseUploadedBillDocument,
} from "@/lib/ai/gemini-client";
import { jsonError, requireApiSession, safeApiError } from "@/lib/api-helpers";
import { getDb } from "@/lib/db";
import { enforceApiRateLimit } from "@/lib/rate-limit";
import { normalizeScannedSaleBillPayload } from "@/lib/sale-bill-helpers";

export async function POST(request: Request) {
  const limited = enforceApiRateLimit(request, "ai:scan-sale-bill", 20, 15 * 60 * 1000);
  if (limited) return limited;

  if (new URL(request.url).search) {
    return jsonError("Query parameters are not permitted on upload requests.", 400);
  }

  const { session, error } = await requireApiSession();
  if (error) return error;

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    console.error("[POST /api/ai/scan-sale-bill] 503: GEMINI_API_KEY is missing.");
    return jsonError(
      "AI customer bill scanner is not configured on the server.",
      503,
    );
  }

  try {
    const upload = await parseUploadedBillDocument(request);
    if (!upload.ok) {
      console.error("[POST /api/ai/scan-sale-bill] 400:", upload.error);
      return jsonError(upload.error, 400);
    }

    const db = await getDb();
    const overview = await db.getTenantOverview(session.tenantId, session.userId);
    if (!overview) {
      return jsonError("Tenant workspace not found.", 404);
    }

    const categoryMap = new Map(overview.categories.map((c) => [c.id, c.name]));
    const activeItems = overview.items.filter((item) => !item.isDeleted);

    const catalogSnapshot = activeItems.map((item) => ({
      _id: item.id,
      sku: item.sku,
      brand: item.brand,
      name: item.name,
      category: categoryMap.get(item.categoryId) || "",
      qtyOnHand: item.qtyOnHand,
      unitCostPrice: item.unitCostPrice,
      targetSalePrice: item.targetSalePrice ?? null,
    }));

    const prompt = [
      "You are an expert OCR and sales-invoice extractor for a Pakistani electronics, home appliances, and mobile retail/wholesale distributor.",
      "Inspect the attached handwritten OR printed Customer Sale Bill / Cash Memo / Shop Bill Book invoice photo (which may contain English, Urdu, or Roman Urdu handwriting/numbers).",
      "Extract every sold line item and match it to the closest inventory SKU in the tenant catalog JSON below.",
      "Rules:",
      "- customerName: customer name written on the bill, or 'Walk-in Customer' if absent.",
      "- customerPhone: phone number if written, else empty string.",
      "- invoiceNumber: receipt/bill book serial number if visible, else empty string.",
      "- billDate: YYYY-MM-DD if written (or exact date normalized), else empty string.",
      "- For each sold line item in items:",
      "  * matchedItemId: exact '_id' string from the catalog below that best matches the item, or empty string if uncertain.",
      "  * rawItemName: exact line text read from the bill.",
      "  * brandOrName: clean brand/product name.",
      "  * modelOrType: extracted model/type/variant (e.g. 'AC/DC', '770', '1.5T').",
      "  * quantity: positive integer (default 1 if unclear).",
      "  * saleUnitPrice: numeric per-unit selling price from the bill. If only a line total is written alongside qty > 1, compute lineTotal / quantity accurately.",
      "  * lineTotal: quantity * saleUnitPrice.",
      "  * confidence: 'high', 'medium', or 'low' depending on handwriting clarity and SKU match certainty.",
      "- grandTotal: total billed amount.",
      "- amountPaid: advance/paid/received amount if written on the receipt, otherwise equal to grandTotal.",
      "- notes: concise receipt summary.",
      "- Do NOT invent items not written on the invoice.",
      `Active tenant inventory catalog:\n${JSON.stringify(catalogSnapshot)}`,
    ].join("\n");

    const requestBody = JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { text: prompt },
            {
              inline_data: {
                mime_type: upload.mimeType,
                data: upload.base64Data,
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            customerName: { type: "STRING" },
            customerPhone: { type: "STRING" },
            invoiceNumber: { type: "STRING" },
            billDate: { type: "STRING" },
            grandTotal: { type: "NUMBER" },
            amountPaid: { type: "NUMBER" },
            notes: { type: "STRING" },
            items: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  matchedItemId: { type: "STRING", nullable: true },
                  rawItemName: { type: "STRING" },
                  brandOrName: { type: "STRING" },
                  modelOrType: { type: "STRING" },
                  quantity: { type: "NUMBER" },
                  saleUnitPrice: { type: "NUMBER" },
                  lineTotal: { type: "NUMBER" },
                  confidence: { type: "STRING", enum: ["high", "medium", "low"] },
                },
                required: [
                  "rawItemName",
                  "brandOrName",
                  "modelOrType",
                  "quantity",
                  "saleUnitPrice",
                  "lineTotal",
                  "confidence",
                ],
              },
            },
          },
          required: ["customerName", "items", "grandTotal"],
        },
      },
    });

    const geminiResult = await callGeminiWithRetry({
      requestBody,
      contextTag: "POST /api/ai/scan-sale-bill",
    });

    if (!geminiResult.ok) {
      return jsonError(
        `Gemini API error: ${geminiResult.error}`,
        geminiResult.status,
      );
    }

    const parsedJson = JSON.parse(geminiResult.text) as Record<string, unknown>;
    const normalized = normalizeScannedSaleBillPayload({
      raw: {
        customerName:
          typeof parsedJson.customerName === "string" ? parsedJson.customerName : undefined,
        customerPhone:
          typeof parsedJson.customerPhone === "string"
            ? parsedJson.customerPhone
            : undefined,
        invoiceNumber:
          typeof parsedJson.invoiceNumber === "string"
            ? parsedJson.invoiceNumber
            : undefined,
        billDate:
          typeof parsedJson.billDate === "string" ? parsedJson.billDate : undefined,
        grandTotal:
          typeof parsedJson.grandTotal === "number" ? parsedJson.grandTotal : undefined,
        amountPaid:
          typeof parsedJson.amountPaid === "number" ? parsedJson.amountPaid : undefined,
        notes: typeof parsedJson.notes === "string" ? parsedJson.notes : undefined,
        items: Array.isArray(parsedJson.items)
          ? (parsedJson.items as Array<Record<string, unknown>>)
          : [],
      },
      items: overview.items,
      categories: overview.categories,
    });

    return NextResponse.json({
      model: geminiResult.model,
      extracted: normalized,
    });
  } catch (err) {
    return safeApiError(
      err,
      "Failed to scan customer sale invoice.",
      500,
      "POST /api/ai/scan-sale-bill",
    );
  }
}

