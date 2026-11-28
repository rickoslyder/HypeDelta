import { NextRequest, NextResponse } from "next/server";
import { runPipeline, getRunningOperations } from "@/lib/cli-runner";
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

    const safeDays = clampInt(parsed.body.days, 7, 1, 30);
    const safeLimit = clampInt(parsed.body.limit, 100, 1, 500);

    // Acquires exclusive `pipeline` lease atomically and holds across all 3 stages
    const result = await runPipeline(safeDays, safeLimit);

    if (result.conflict) {
      return NextResponse.json({ error: result.message }, { status: 409 });
    }

    if (!result.success) {
      return NextResponse.json(
        {
          success: false,
          error: result.message,
          message: result.message,
          results: result.results,
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      message: result.message,
      results: result.results,
    });
  } catch (error) {
    console.error("Failed to run pipeline:", error);
    return NextResponse.json(
      { error: "Failed to run pipeline" },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const running = getRunningOperations();
  return NextResponse.json({
    running: running.length > 0,
    operations: running,
  });
}
