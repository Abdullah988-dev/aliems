import { NextResponse } from "next/server";
import {
  callGeminiWithRetry,
  parseUploadedBillDocument,
} from "@/lib/ai/gemini-client";
import { jsonError, requireApiSession, safeApiError } from "@/lib/api-helpers";
import { computeBillItemsTotal, normalizeScannedItem } from "@/lib/bill-helpers";
import { enforceApiRateLimit } from "@/lib/rate-limit";
import { sanitizePlainText } from "@/lib/sanitize";
import type { ScannedBillItem, ScannedBillPayload } from "@/types/domain";

function badRequest(reason: string) {
  console.error("[POST /api/ai/scan-bill] 400:", reason);
  return jsonError(reason, 400);
}

export async function POST(request: Request) {
  const limited = enforceApiRateLimit(request, "ai:scan-bill", 20, 15 * 60 * 1000);
  if (limited) return limited;

  const { error } = await requireApiSession();
  if (error) {
    console.error("[POST /api/ai/scan-bill] 401: Authentication required.");
    return error;
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    console.error("[POST /api/ai/scan-bill] 503: GEMINI_API_KEY is missing.");
    return jsonError(
      "Bill scanner service is not configured on the server.",
      503,
    );
  }

  try {
    const upload = await parseUploadedBillDocument(request);
    if (!upload.ok) {
      return badRequest(upload.error);
    }

    const mimeType = upload.mimeType;
    const base64Data = upload.base64Data;

    const prompt = [
      "You are an expert back-office accounting OCR extractor for an electronics, mobile, and home appliances distributor.",
      "Inspect the attached supplier bill / purchase invoice document and extract all purchased stock line items into structured JSON.",
      "Rules:",
      "- supplierName: supplier/vendor name if visible, else empty string.",
      "- billDate: YYYY-MM-DD if visible (or exact date text), else empty string.",
      "- items: array of every purchased product line with itemName, skuOrModel (model/code if visible, else short generated code), category (e.g. Washing Machines, Fans & Air Cooling, Smartphones, Electronics, etc.), quantity (positive integer), unitCost (numeric unit price), and lineTotal (quantity * unitCost).",
      "- billTotal: total invoice/bill amount as a number.",
      "- Do not invent extra items that are not on the bill.",
    ].join("\n");

    const requestBody = JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { text: prompt },
            {
              inline_data: {
                mime_type: mimeType,
                data: base64Data,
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
            supplierName: { type: "STRING" },
            billDate: { type: "STRING" },
            billTotal: { type: "NUMBER" },
            items: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  itemName: { type: "STRING" },
                  skuOrModel: { type: "STRING" },
                  category: { type: "STRING" },
                  quantity: { type: "NUMBER" },
                  unitCost: { type: "NUMBER" },
                  lineTotal: { type: "NUMBER" },
                },
                required: [
                  "itemName",
                  "skuOrModel",
                  "category",
                  "quantity",
                  "unitCost",
                  "lineTotal",
                ],
              },
            },
          },
          required: ["items", "billTotal"],
        },
      },
    });

    const geminiResult = await callGeminiWithRetry({
      requestBody,
      contextTag: "POST /api/ai/scan-bill",
    });

    if (!geminiResult.ok) {
      return jsonError(
        `Gemini API error: ${geminiResult.error}`,
        geminiResult.status,
      );
    }

    const activeModel = geminiResult.model;
    const rawText = geminiResult.text;

    const parsed = JSON.parse(rawText) as {
      supplierName?: string;
      billDate?: string;
      billTotal?: number;
      items?: Array<Partial<ScannedBillItem>>;
    };

    const items = (Array.isArray(parsed.items) ? parsed.items : []).map((row, idx) =>
      normalizeScannedItem(
        {
          ...row,
          itemName: row.itemName ? sanitizePlainText(String(row.itemName)) : undefined,
          skuOrModel: row.skuOrModel ? sanitizePlainText(String(row.skuOrModel)) : undefined,
          category: row.category ? sanitizePlainText(String(row.category)) : undefined,
        },
        idx,
      ),
    );

    const payload: ScannedBillPayload = {
      supplierName: sanitizePlainText(parsed.supplierName || ""),
      billDate: sanitizePlainText(parsed.billDate || ""),
      items,
      billTotal:
        typeof parsed.billTotal === "number" &&
        Number.isFinite(parsed.billTotal) &&
        parsed.billTotal > 0 &&
        items.length === 0
          ? parsed.billTotal
          : computeBillItemsTotal(items),
    };

    return NextResponse.json({
      model: activeModel,
      extracted: payload,
    });
  } catch (err) {
    return safeApiError(err, "Failed to scan bill file.", 500, "POST /api/ai/scan-bill");
  }
}

