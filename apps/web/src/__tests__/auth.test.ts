/**
 * Web Auth Token & Password Verification Tests
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  generateAuthToken,
  validateAuthToken,
  verifyAdminPassword,
} from "@/lib/auth";

describe("Web Auth HMAC tokens", () => {
  const originalPassword = process.env.ADMIN_PASSWORD;

  afterEach(() => {
    if (originalPassword === undefined) {
      delete process.env.ADMIN_PASSWORD;
    } else {
      process.env.ADMIN_PASSWORD = originalPassword;
    }
  });

  it("generates and validates HMAC tokens and rejects tampered/expired/future-skewed tokens", async () => {
    const secret = "test-admin-secret-value";
    const token = await generateAuthToken(secret);
    expect(await validateAuthToken(token, secret)).toBe(true);
    expect(await validateAuthToken(token, "wrong-secret")).toBe(false);
    expect(await validateAuthToken(`${token}0`, secret)).toBe(false);
    expect(await validateAuthToken("v2:123:abc:def", secret)).toBe(false);
    expect(await validateAuthToken("", secret)).toBe(false);

    // Expired token (8 days ago)
    const parts = token.split(":");
    const oldTs = Math.floor(Date.now() / 1000) - 60 * 60 * 24 * 8;
    expect(await validateAuthToken(`v1:${oldTs}:${parts[2]}:${parts[3]}`, secret)).toBe(false);

    // Implausibly future-dated token (+1 hour)
    const futureTs = Math.floor(Date.now() / 1000) + 3600;
    expect(await validateAuthToken(`v1:${futureTs}:${parts[2]}:${parts[3]}`, secret)).toBe(false);
  });

  it("verifies admin password and fails closed when unset", async () => {
    delete process.env.ADMIN_PASSWORD;
    expect(await verifyAdminPassword("anything")).toBe(false);

    process.env.ADMIN_PASSWORD = "correct-horse-battery-staple";
    expect(await verifyAdminPassword("correct-horse-battery-staple")).toBe(true);
    expect(await verifyAdminPassword("wrong-password")).toBe(false);
    expect(await verifyAdminPassword("")).toBe(false);
  });
});
