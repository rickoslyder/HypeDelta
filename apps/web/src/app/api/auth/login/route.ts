import { NextRequest, NextResponse } from "next/server";
import {
  generateAuthToken,
  getAdminSessionSecret,
  isAdminAuthConfigured,
  verifyAdminPassword,
} from "@/lib/auth";

// Bounded in-memory rate limiting - track failed attempts per IP
const failedAttempts = new Map<string, { count: number; lastAttempt: number }>();
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute
const MAX_FAILED_ATTEMPTS = 5;
const MAX_TRACKED_IPS = 10_000;

function pruneRateLimitMap(now: number): void {
  if (failedAttempts.size < MAX_TRACKED_IPS) return;
  for (const [key, record] of failedAttempts) {
    if (now - record.lastAttempt > RATE_LIMIT_WINDOW) {
      failedAttempts.delete(key);
    }
  }
  // If still above cap (active flood), evict oldest inserted entries
  while (failedAttempts.size >= MAX_TRACKED_IPS) {
    const oldestKey = failedAttempts.keys().next().value;
    if (oldestKey === undefined) break;
    failedAttempts.delete(oldestKey);
  }
}

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const record = failedAttempts.get(ip);

  if (!record) return true;

  if (now - record.lastAttempt > RATE_LIMIT_WINDOW) {
    failedAttempts.delete(ip);
    return true;
  }

  return record.count < MAX_FAILED_ATTEMPTS;
}

function recordFailedAttempt(ip: string): void {
  const now = Date.now();
  pruneRateLimitMap(now);
  const record = failedAttempts.get(ip);

  if (!record || now - record.lastAttempt > RATE_LIMIT_WINDOW) {
    failedAttempts.set(ip, { count: 1, lastAttempt: now });
  } else {
    failedAttempts.set(ip, { count: record.count + 1, lastAttempt: now });
  }
}

function clearFailedAttempts(ip: string): void {
  failedAttempts.delete(ip);
}

export async function POST(request: NextRequest) {
  try {
    const ip =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      request.headers.get("x-real-ip") ||
      "unknown";

    if (!checkRateLimit(ip)) {
      return NextResponse.json(
        { error: "Too many failed attempts. Please wait before trying again." },
        { status: 429 }
      );
    }

    let password: unknown;
    try {
      const body: unknown = await request.json();
      password =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as { password?: unknown }).password
          : undefined;
    } catch {
      return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
    }

    const sessionSecret = getAdminSessionSecret();

    // Fail closed: both login credential and session secret must be configured.
    if (!isAdminAuthConfigured() || !sessionSecret) {
      return NextResponse.json(
        { error: "Admin access is not configured" },
        { status: 503 }
      );
    }

    if (typeof password !== "string" || !(await verifyAdminPassword(password))) {
      recordFailedAttempt(ip);
      return NextResponse.json(
        { error: "Invalid password" },
        { status: 401 }
      );
    }

    clearFailedAttempts(ip);

    // Generate secure token (HMAC-signed with ADMIN_SESSION_SECRET; the token
    // never contains the password itself)
    const token = await generateAuthToken(sessionSecret);

    const response = NextResponse.json({ success: true });
    response.cookies.set("admin-auth", token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 60 * 60 * 24 * 7, // 7 days
      path: "/",
    });

    return response;
  } catch (error) {
    console.error("Login error:", error);
    return NextResponse.json(
      { error: "An error occurred" },
      { status: 500 }
    );
  }
}
