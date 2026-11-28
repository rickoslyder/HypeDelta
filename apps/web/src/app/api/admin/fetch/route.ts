import { NextRequest, NextResponse } from "next/server";
import { runFetch, isOperationRunning, isOperationBlocked } from "@/lib/cli-runner";
import { isAuthenticatedRequest } from "@/lib/auth";
import { parseOptionalJsonBody } from "@/lib/http";
import { clampInt } from "@hypedelta/core";

export async function POST(request: NextRequest) {
  try {
    if (!(await isAuthenticatedRequest(request))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const parsed = await parseOptionalJsonBody(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
    }

    const safeDays = clampInt(parsed.body.days, 1, 1, 30);

    // Atomic acquisition happens inside runFetch via OperationCoordinator
    const result = await runFetch(safeDays);

    if (result.conflict) {
      return NextResponse.json({ error: result.error }, { status: 409 });
    }

    if (result.success) {
      return NextResponse.json({
        success: true,
        message: `Fetch operation completed successfully for ${safeDays} day(s)`,
        output: result.output,
      });
    }

    return NextResponse.json(
      {
        success: false,
        error: result.error || "Fetch operation failed",
        output: result.output,
      },
      { status: 500 }
    );
  } catch (error) {
    console.error("Failed to trigger fetch:", error);
    return NextResponse.json(
      { error: "Failed to trigger fetch operation" },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    running: isOperationRunning("fetch"),
    blocked: isOperationBlocked("fetch"),
    operationId: "fetch",
  });
}
