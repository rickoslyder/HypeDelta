import { NextRequest, NextResponse } from "next/server";
import { runProcess, isOperationRunning, isOperationBlocked } from "@/lib/cli-runner";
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

    const safeLimit = clampInt(parsed.body.limit, 50, 1, 500);

    const result = await runProcess(safeLimit);

    if (result.conflict) {
      return NextResponse.json({ error: result.error }, { status: 409 });
    }

    if (result.success) {
      return NextResponse.json({
        success: true,
        message: `Process operation completed successfully (limit: ${safeLimit})`,
        output: result.output,
      });
    }

    return NextResponse.json(
      {
        success: false,
        error: result.error || "Process operation failed",
        output: result.output,
      },
      { status: 500 }
    );
  } catch (error) {
    console.error("Failed to trigger process:", error);
    return NextResponse.json(
      { error: "Failed to trigger process operation" },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    running: isOperationRunning("process"),
    blocked: isOperationBlocked("process"),
    operationId: "process",
  });
}
