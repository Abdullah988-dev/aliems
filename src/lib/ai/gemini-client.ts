export const DEFAULT_GEMINI_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.1-flash-lite",
] as const;

const TRANSIENT_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const DEFAULT_BACKOFF_MS = [500, 1000, 1500, 2000] as const;
const MAX_ATTEMPTS = 5;

const MAX_BILL_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

const ALLOWED_BILL_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "application/pdf",
]);

const EXTENSION_TO_BILL_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
};

export function resolveAllowedBillMime(file: File): string | null {
  const rawType = (file.type || "").trim().toLowerCase();
  if (ALLOWED_BILL_MIME_TYPES.has(rawType)) {
    return rawType === "image/jpg" ? "image/jpeg" : rawType;
  }
  if (!rawType || rawType === "application/octet-stream") {
    const name = (file.name || "").toLowerCase();
    const dotIdx = name.lastIndexOf(".");
    if (dotIdx >= 0) {
      const ext = name.slice(dotIdx);
      if (EXTENSION_TO_BILL_MIME[ext]) {
        return EXTENSION_TO_BILL_MIME[ext];
      }
    }
  }
  return null;
}

export async function parseUploadedBillDocument(request: Request): Promise<
  | { ok: true; mimeType: string; base64Data: string; fileName: string }
  | { ok: false; error: string }
> {
  let formData: FormData;
  try {
    formData = await request.formData();
  } catch (parseErr) {
    return {
      ok: false,
      error: `Invalid multipart FormData upload: ${
        parseErr instanceof Error ? parseErr.message : "could not parse body"
      }`,
    };
  }

  const uploaded = formData.get("file") ?? formData.get("image");
  if (!(uploaded instanceof File)) {
    return {
      ok: false,
      error: 'Missing uploaded bill file in FormData (expected field "file" or "image").',
    };
  }

  const mimeType = resolveAllowedBillMime(uploaded);
  if (!mimeType) {
    return {
      ok: false,
      error: `Unsupported file format "${uploaded.type || uploaded.name || "unknown"}". Allowed formats: JPG, PNG, WebP, or PDF.`,
    };
  }

  if (uploaded.size === 0 || uploaded.size > MAX_BILL_UPLOAD_BYTES) {
    return {
      ok: false,
      error: `Invalid file size (${uploaded.size} bytes). Bill file must be between 1 byte and 10 MB.`,
    };
  }

  const buffer = Buffer.from(await uploaded.arrayBuffer());
  return {
    ok: true,
    mimeType,
    base64Data: buffer.toString("base64"),
    fileName: uploaded.name || "bill-upload",
  };
}

export function getGeminiModelPriorityList(): string[] {
  const envModel = process.env.GEMINI_MODEL?.trim();
  const list = envModel ? [envModel, ...DEFAULT_GEMINI_MODELS] : [...DEFAULT_GEMINI_MODELS];
  return Array.from(new Set(list.filter(Boolean)));
}

export interface GeminiRawResponse {
  error?: { message?: string; status?: string };
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
  }>;
}

export type GeminiCallResult =
  | {
      ok: true;
      model: string;
      text: string;
      attempts: number;
    }
  | {
      ok: false;
      status: number;
      error: string;
      attempts: number;
    };

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function callGeminiWithRetry(params: {
  requestBody: string;
  contextTag: string;
  fetchImpl?: typeof fetch;
  backoffMs?: readonly number[];
  timeoutMs?: number;
}): Promise<GeminiCallResult> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    console.error(`[${params.contextTag}] 503: GEMINI_API_KEY is missing.`);
    return {
      ok: false,
      status: 503,
      error: "AI service is not configured on the server.",
      attempts: 0,
    };
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const backoffSchedule = params.backoffMs ?? DEFAULT_BACKOFF_MS;
  const timeoutMs = params.timeoutMs ?? 25_000;
  const candidateModels = getGeminiModelPriorityList();
  const deadModels = new Set<string>();

  let modelCursor = 0;
  let lastStatus = 502;
  let lastError = "Gemini API request failed.";
  let attemptsMade = 0;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    // Pick next non-404 model in priority order (wraps across remaining models if needed)
    let chosenModel: string | null = null;
    for (let checked = 0; checked < candidateModels.length; checked += 1) {
      const idx = (modelCursor + checked) % candidateModels.length;
      const candidate = candidateModels[idx];
      if (!deadModels.has(candidate)) {
        chosenModel = candidate;
        modelCursor = (idx + 1) % candidateModels.length;
        break;
      }
    }

    if (!chosenModel) {
      break;
    }

    attemptsMade = attempt;
    console.info(
      `[Gemini Attempt ${attempt}/${MAX_ATTEMPTS}] Trying ${chosenModel} (${params.contextTag})...`,
    );

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      chosenModel,
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res: Response;
      try {
        res = await fetchFn(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: params.requestBody,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      const data = (await res.json().catch(() => null)) as GeminiRawResponse | null;

      if (res.ok) {
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (typeof rawText === "string" && rawText.trim().length > 0) {
          return {
            ok: true,
            model: chosenModel,
            text: rawText,
            attempts: attempt,
          };
        }

        lastStatus = 502;
        lastError = `Model ${chosenModel} returned an empty response.`;
        console.error(`[${params.contextTag}] ${chosenModel} (200-empty):`, lastError);
      } else {
        lastStatus = res.status;
        lastError =
          data?.error?.message || `Gemini API returned status ${res.status}.`;
        console.error(
          `[${params.contextTag}] ${chosenModel} (${res.status}):`,
          lastError,
        );

        // Immediately skip deprecated/missing 404 model and jump straight to next fallback model
        if (res.status === 404) {
          deadModels.add(chosenModel);
          if (deadModels.size >= candidateModels.length) {
            break;
          }
          continue;
        }

        // Non-transient client errors (e.g. invalid payload 400 or invalid API key 401/403)
        if (!TRANSIENT_STATUS_CODES.has(res.status)) {
          return {
            ok: false,
            status: res.status === 400 ? 400 : 502,
            error: lastError,
            attempts: attempt,
          };
        }
      }
    } catch (err) {
      const isAbort = err instanceof Error && err.name === "AbortError";
      lastStatus = 504;
      lastError = isAbort
        ? `Request to ${chosenModel} timed out.`
        : err instanceof Error
          ? err.message
          : "Network error communicating with Gemini API.";
      console.error(
        `[${params.contextTag}] ${chosenModel} (network/timeout):`,
        lastError,
      );
    }

    if (attempt < MAX_ATTEMPTS) {
      const waitMs =
        backoffSchedule[Math.min(attempt - 1, backoffSchedule.length - 1)] ?? 2000;
      await delay(waitMs);
    }
  }

  return {
    ok: false,
    status: lastStatus === 400 ? 400 : 503,
    error: lastError,
    attempts: attemptsMade,
  };
}

