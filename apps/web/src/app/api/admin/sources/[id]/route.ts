import { NextRequest, NextResponse } from "next/server";
import { isAuthenticatedRequest } from "@/lib/auth";
import { updateSource, deleteSourceIfUnused, type SourceUpdatePatch } from "@/lib/db";

const PG_INT4_MAX = 2_147_483_647;

function parseSourceId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= PG_INT4_MAX ? parsed : null;
}

// PATCH /api/admin/sources/[id] - Update source (via single DB owner)
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const sourceId = parseSourceId(id);

  if (sourceId === null) {
    return NextResponse.json({ error: "Invalid source ID" }, { status: 400 });
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
  }

  const patch: SourceUpdatePatch = {};

  if (typeof body.is_active === "boolean") {
    patch.is_active = body.is_active;
  }

  if (body.fetch_frequency_hours !== undefined) {
    const freq = body.fetch_frequency_hours;
    if (
      typeof freq !== "number" ||
      !Number.isFinite(freq) ||
      !Number.isInteger(freq) ||
      freq < 1 ||
      freq > 720
    ) {
      return NextResponse.json(
        { error: "fetch_frequency_hours must be an integer between 1 and 720" },
        { status: 400 }
      );
    }
    patch.fetch_frequency_hours = freq;
  }

  if (typeof body.author_name === "string") {
    patch.author_name = body.author_name;
  }

  if (typeof body.category === "string") {
    patch.category = body.category;
  }

  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: "No valid fields to update" }, { status: 400 });
  }

  try {
    const updated = await updateSource(sourceId, patch);
    if (!updated) {
      return NextResponse.json({ error: "Source not found" }, { status: 404 });
    }
    return NextResponse.json({ success: true, source: updated });
  } catch (error) {
    console.error("Error updating source:", error);
    return NextResponse.json({ error: "Failed to update source" }, { status: 500 });
  }
}

// DELETE /api/admin/sources/[id] - Atomically delete source iff it has no content
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const sourceId = parseSourceId(id);

  if (sourceId === null) {
    return NextResponse.json({ error: "Invalid source ID" }, { status: 400 });
  }

  try {
    const outcome = await deleteSourceIfUnused(sourceId);
    if (outcome === "not_found") {
      return NextResponse.json({ error: "Source not found" }, { status: 404 });
    }
    if (outcome === "has_content") {
      return NextResponse.json(
        { error: "Cannot delete source with associated content. Deactivate it instead." },
        { status: 400 }
      );
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting source:", error);
    return NextResponse.json({ error: "Failed to delete source" }, { status: 500 });
  }
}
