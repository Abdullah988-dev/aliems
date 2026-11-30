import { NextResponse } from "next/server";
import {
  callGeminiWithRetry,
  parseUploadedBillDocument,
} from "@/lib/ai/gemini-client";
import { jsonError, requireApiSession, safeApiError } from "@/lib/api-helpers";
import { normalizeExpenseSlipPayload } from "@/lib/expense-helpers";
import { enforceApiRateLimit } from "@/lib/rate-limit";

export async function POST(request: Request) {
  const limited = enforceApiRateLimit(request, "ai:scan-expense", 20, 15 * 60 * 1000);
  if (limited) return limited;

  if (new URL(request.url).search) {
    return jsonError("Query parameters are not permitted on upload requests.", 400);
  }

  const { error } = await requireApiSession();
  if (error) return error;

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    console.error("[POST /api/ai/scan-expense] 503: GEMINI_API_KEY is missing.");
    return jsonError("AI expense slip scanner is not configured on the server.", 503);
  }

  try {
    const upload = await parseUploadedBillDocument(request);
    if (!upload.ok) {
      console.error("[POST /api/ai/scan-expense] 400:", upload.error);
      return jsonError(upload.error, 400);
    }

    const prompt = [
      "You are an expert OCR expense receipt extractor for a Pakistani shopkeeper (AliEMS).",
      "Inspect the attached utility bill, transport receipt, or handwritten Urdu / Roman Urdu / English daily shop expense parchi/slip.",
      "Extract structured JSON:",
      "- vendorOrTitle: clear concise title/vendor name (e.g., 'LESCO Electricity Bill', 'Tea & Samosa', 'Riksha Delivery Kiraya').",
      "- category: MUST be one of: 'Tea & Food', 'Electricity & Bills', 'Shop Rent', 'Transport & Delivery', 'Staff & Mazdoori', 'Maintenance', 'Other'.",
      "- expenseDate: YYYY-MM-DD if written on the slip, else empty string.",
      "- items: array of line items with description, category (same 7-category list), and numeric amount.",
      "- totalAmount: total payable/paid amount on the slip.",
      "- paymentMode: 'Cash' or 'Online' (default 'Cash').",
      "- notes: brief summary note of the expense slip.",
      "- Do NOT invent amounts not on the slip.",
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
            vendorOrTitle: { type: "STRING" },
            category: {
              type: "STRING",
              enum: [
                "Tea & Food",
                "Electricity & Bills",
                "Shop Rent",
                "Transport & Delivery",
                "Staff & Mazdoori",
                "Maintenance",
                "Other",
              ],
            },
            expenseDate: { type: "STRING" },
            paymentMode: { type: "STRING", enum: ["Cash", "Online"] },
            totalAmount: { type: "NUMBER" },
            notes: { type: "STRING" },
            items: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  description: { type: "STRING" },
                  category: {
                    type: "STRING",
                    enum: [
                      "Tea & Food",
                      "Electricity & Bills",
                      "Shop Rent",
                      "Transport & Delivery",
                      "Staff & Mazdoori",
                      "Maintenance",
                      "Other",
                    ],
                  },
                  amount: { type: "NUMBER" },
                },
                required: ["description", "category", "amount"],
              },
            },
          },
          required: ["vendorOrTitle", "category", "totalAmount"],
        },
      },
    });

    const geminiResult = await callGeminiWithRetry({
      requestBody,
      contextTag: "POST /api/ai/scan-expense",
    });

    if (!geminiResult.ok) {
      return jsonError(
        `Gemini API error: ${geminiResult.error}`,
        geminiResult.status,
      );
    }

    const parsedJson = JSON.parse(geminiResult.text) as Record<string, unknown>;
    const normalized = normalizeExpenseSlipPayload({
      vendorOrTitle:
        typeof parsedJson.vendorOrTitle === "string"
          ? parsedJson.vendorOrTitle
          : undefined,
      category:
        typeof parsedJson.category === "string" ? parsedJson.category : undefined,
      expenseDate:
        typeof parsedJson.expenseDate === "string"
          ? parsedJson.expenseDate
          : undefined,
      paymentMode:
        typeof parsedJson.paymentMode === "string"
          ? parsedJson.paymentMode
          : undefined,
      totalAmount:
        typeof parsedJson.totalAmount === "number"
          ? parsedJson.totalAmount
          : undefined,
      notes: typeof parsedJson.notes === "string" ? parsedJson.notes : undefined,
      items: Array.isArray(parsedJson.items)
        ? (parsedJson.items as Array<Record<string, unknown>>)
        : [],
    });

    return NextResponse.json({
      model: geminiResult.model,
      extracted: normalized,
    });
  } catch (err) {
    return safeApiError(
      err,
      "Failed to scan expense slip.",
      500,
      "POST /api/ai/scan-expense",
    );
  }
}

