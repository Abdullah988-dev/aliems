import DOMPurify from "dompurify";

/**
 * Strip HTML tags, null bytes, and ASCII control characters from plain text inputs
 * so persisted inventory names, party names, and notes cannot inject markup or XSS.
 */
export function sanitizePlainText(value: string): string {
  const withoutNullAndControls = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  // Strip any HTML/XML tag-like sequences cleanly while preserving normal math/comparison punctuation
  return withoutNullAndControls.replace(/<\/?[a-zA-Z][^>]*>/g, "").trim();
}

/**
 * Recursively strip MongoDB query operator keys (keys starting with '$' or containing '.')
 * and prototype-pollution keys ('__proto__', 'constructor', 'prototype') from parsed JSON bodies.
 */
export function stripMongoOperators<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => stripMongoOperators(entry)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (
        key.startsWith("$") ||
        key.includes(".") ||
        key === "__proto__" ||
        key === "constructor" ||
        key === "prototype"
      ) {
        continue;
      }
      clean[key] = stripMongoOperators(val);
    }
    return clean as T;
  }
  return value;
}

/**
 * Validate either an opaque app resource ID (e.g. itm_...) or a 24-hex MongoDB ObjectId.
 */
export function isValidMongoOrAppId(id: string): boolean {
  const trimmed = id.trim();
  return /^[a-zA-Z0-9_-]{3,80}$/.test(trimmed) || /^[a-fA-F0-9]{24}$/.test(trimmed);
}

/**
 * Sanitize dynamic HTML safely in browser contexts using DOMPurify.
 * On the server, falls back to stripping tags entirely.
 */
export function sanitizeHtml(dirtyHtml: string): string {
  if (typeof window !== "undefined") {
    return DOMPurify.sanitize(dirtyHtml, {
      ALLOWED_TAGS: ["b", "i", "em", "strong", "span", "br"],
      ALLOWED_ATTR: [],
    });
  }
  return sanitizePlainText(dirtyHtml);
}
