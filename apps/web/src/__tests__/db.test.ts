/**
 * Web DB Boundary Tests
 *
 * Verifies atomic `deleteSourceIfUnused` handling including concurrent PostgreSQL
 * foreign-key violation (`23503`) mapping cleanly to `"has_content"`.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockQuery } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
}));

vi.mock("pg", () => {
  const MockPool = vi.fn(() => ({
    query: mockQuery,
    end: vi.fn(),
  }));
  return { default: { Pool: MockPool }, Pool: MockPool };
});

import { deleteSourceIfUnused } from "@/lib/db";

describe("deleteSourceIfUnused", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DATABASE_URL = "postgresql://localhost/test";
  });

  it("maps concurrent PostgreSQL foreign-key violation (23503) to has_content", async () => {
    const fkError = Object.assign(new Error("update or delete on table violates foreign key constraint"), {
      code: "23503",
    });
    mockQuery.mockRejectedValueOnce(fkError);

    const result = await deleteSourceIfUnused(42);
    expect(result).toBe("has_content");
  });

  it("returns deleted, has_content, and not_found accurately and rethrows non-FK errors", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ existed: true, has_content: false, deleted: true }] });
    expect(await deleteSourceIfUnused(1)).toBe("deleted");

    mockQuery.mockResolvedValueOnce({ rows: [{ existed: true, has_content: true, deleted: false }] });
    expect(await deleteSourceIfUnused(2)).toBe("has_content");

    mockQuery.mockResolvedValueOnce({ rows: [{ existed: false, has_content: false, deleted: false }] });
    expect(await deleteSourceIfUnused(3)).toBe("not_found");

    mockQuery.mockRejectedValueOnce(Object.assign(new Error("connection refused"), { code: "08006" }));
    await expect(deleteSourceIfUnused(4)).rejects.toThrow("connection refused");
  });
});
