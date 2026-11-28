import type { NextRequest } from "next/server";

export type OptionalBodyResult =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false };

/**
 * Safely parse an optional JSON object body.
 * Empty body -> `{ ok: true, body: {} }`.
 * Invalid JSON or non-object JSON -> `{ ok: false }`.
 */
export async function parseOptionalJsonBody(
  request: NextRequest
): Promise<OptionalBodyResult> {
  const raw = await request.text();
  if (!raw.trim()) return { ok: true, body: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, body: parsed as Record<string, unknown> };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}
