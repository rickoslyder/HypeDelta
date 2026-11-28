import { NextRequest, NextResponse } from "next/server";
import { getClaims } from "@/lib/db";
import { clampInt } from "@hypedelta/core";

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    const options = {
      topic: searchParams.get("topic") || undefined,
      author: searchParams.get("author") || undefined,
      authorCategory: searchParams.get("authorCategory") || undefined,
      claimType: searchParams.get("claimType") || undefined,
      search: searchParams.get("q") || searchParams.get("search") || undefined,
      days: clampInt(searchParams.get("days"), 30, 1, 365),
      limit: clampInt(searchParams.get("limit"), 50, 1, 500),
      offset: clampInt(searchParams.get("offset"), 0, 0, 1_000_000),
    };

    const result = await getClaims(options);

    return NextResponse.json(result);
  } catch (error) {
    console.error("Failed to get claims:", error);
    return NextResponse.json(
      { error: "Failed to get claims" },
      { status: 500 }
    );
  }
}
