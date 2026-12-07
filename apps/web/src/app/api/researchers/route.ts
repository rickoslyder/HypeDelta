import { NextRequest, NextResponse } from "next/server";
import { getResearchers, RESEARCHER_PUBLIC_WINDOW_DAYS } from "@/lib/db";
import { clampInt } from "@hypedelta/core";

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const days = clampInt(
      searchParams.get("days"),
      RESEARCHER_PUBLIC_WINDOW_DAYS,
      1,
      365
    );

    const researchers = await getResearchers(days);

    return NextResponse.json({ researchers });
  } catch (error) {
    console.error("Failed to get researchers:", error);
    return NextResponse.json(
      { error: "Failed to get researchers" },
      { status: 500 }
    );
  }
}
