import crypto from "crypto";

interface LockEntry {
  expiresAt: number;
}

declare global {
  var __aliemsIdempotencyLocks: Map<string, LockEntry> | undefined;
}

function getLockStore(): Map<string, LockEntry> {
  if (!globalThis.__aliemsIdempotencyLocks) {
    globalThis.__aliemsIdempotencyLocks = new Map<string, LockEntry>();
  }
  return globalThis.__aliemsIdempotencyLocks;
}

export function buildPayloadFingerprint(payload: unknown): string {
  const json = JSON.stringify(payload ?? null);
  return crypto.createHash("sha256").update(json).digest("hex").slice(0, 32);
}

/**
 * Prevent double stock additions, double deductions, or duplicate bill submissions
 * via explicit client `X-Idempotency-Key` headers AND rapid content-fingerprint checks.
 */
export function claimIdempotencyGuard(params: {
  tenantId: string;
  scope: string;
  idempotencyKey?: string | null;
  fingerprintPayload: unknown;
  keyTtlMs?: number;
  fingerprintTtlMs?: number;
}):
  | { ok: true; release: () => void }
  | { ok: false; error: string } {
  const store = getLockStore();
  const now = Date.now();

  if (store.size > 5000) {
    for (const [k, v] of store.entries()) {
      if (v.expiresAt <= now) store.delete(k);
    }
  }

  const keyTtl = params.keyTtlMs ?? 5 * 60 * 1000;
  const fpTtl = params.fingerprintTtlMs ?? 12_000;
  const acquiredKeys: string[] = [];

  const cleanKey = params.idempotencyKey?.trim().slice(0, 128);
  if (cleanKey) {
    const lockKey = `${params.tenantId}:${params.scope}:key:${cleanKey}`;
    const existing = store.get(lockKey);
    if (existing && existing.expiresAt > now) {
      return {
        ok: false,
        error:
          "Duplicate submission blocked: this transaction was already processed.",
      };
    }
    acquiredKeys.push(lockKey);
  }

  const fp = buildPayloadFingerprint(params.fingerprintPayload);
  const fpKey = `${params.tenantId}:${params.scope}:fp:${fp}`;
  const existingFp = store.get(fpKey);
  if (existingFp && existingFp.expiresAt > now) {
    return {
      ok: false,
      error:
        "Duplicate submission prevented: identical request already submitted moments ago.",
    };
  }
  acquiredKeys.push(fpKey);

  if (cleanKey) {
    store.set(acquiredKeys[0], { expiresAt: now + keyTtl });
  }
  store.set(fpKey, { expiresAt: now + fpTtl });

  return {
    ok: true,
    release: () => {
      for (const k of acquiredKeys) {
        store.delete(k);
      }
    },
  };
}

