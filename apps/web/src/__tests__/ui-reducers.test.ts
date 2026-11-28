/**
 * UI Reducer & Chaos Boundary Tests ("No User Stuck")
 *
 * Tests discriminated-union reducers and safe HTTP/redirect boundary helpers
 * against out-of-order responses, stale requestIds, AbortError, 5xx HTML
 * gateway bodies, empty bodies, open-redirect attacks, and random action fuzzing.
 */

import { describe, it, expect } from "vitest";
import {
  createInitialOperationsState,
  operationsReducer,
  isOperationDisabledInUI,
  createInitialSourceToggleState,
  sourceToggleReducer,
  createInitialLoginState,
  loginReducer,
  mapLoginHttpError,
  safeParseApiResponse,
  sanitizeRedirectPath,
  isAbortError,
} from "@/lib/ui-reducers";
import { OPERATION_IDS, operationsConflict, type OperationId } from "@hypedelta/core";

describe("sanitizeRedirectPath (open-redirect defense)", () => {
  it("allows safe internal paths and rejects external/protocol-relative/backslash URLs", () => {
    expect(sanitizeRedirectPath("/admin/sources")).toBe("/admin/sources");
    expect(sanitizeRedirectPath("/admin/operations?tab=1")).toBe("/admin/operations?tab=1");
    expect(sanitizeRedirectPath("https://evil.com")).toBe("/admin");
    expect(sanitizeRedirectPath("//evil.com/phish")).toBe("/admin");
    expect(sanitizeRedirectPath("/\\evil.com")).toBe("/admin");
    expect(sanitizeRedirectPath("/admin\r\nSet-Cookie: x=1")).toBe("/admin");
    expect(sanitizeRedirectPath("")).toBe("/admin");
    expect(sanitizeRedirectPath(null)).toBe("/admin");
  });
});

describe("safeParseApiResponse (5xx HTML, empty body, malformed JSON chaos)", () => {
  it("handles 502 HTML gateway responses cleanly without throwing SyntaxError", async () => {
    const res = await safeParseApiResponse({
      ok: false,
      status: 502,
      statusText: "Bad Gateway",
      text: async () => "<html><body><h1>502 Bad Gateway</h1></body></html>",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(502);
      expect(res.error).toContain("502");
    }
  });

  it("extracts JSON error messages and handles 200 HTML/empty bodies gracefully", async () => {
    const errRes = await safeParseApiResponse({
      ok: false,
      status: 409,
      text: async () => JSON.stringify({ error: "Fetch already running" }),
    });
    expect(errRes).toEqual({
      ok: false,
      status: 409,
      error: "Fetch already running",
      rawBody: '{"error":"Fetch already running"}',
    });

    const html200 = await safeParseApiResponse({
      ok: true,
      status: 200,
      text: async () => "<html>Login redirect</html>",
    });
    expect(html200.ok).toBe(false);

    const readThrow = await safeParseApiResponse({
      ok: false,
      status: 500,
      text: async () => {
        throw new Error("socket closed");
      },
    });
    expect(readThrow.ok).toBe(false);
  });

  it("detects AbortError across standard DOMException and plain objects", () => {
    const err = new Error("Aborted");
    err.name = "AbortError";
    expect(isAbortError(err)).toBe(true);
    expect(isAbortError({ name: "AbortError" })).toBe(true);
    expect(isAbortError(new Error("Network error"))).toBe(false);
  });
});

describe("operationsReducer (out-of-order, abort, conflict, no stuck spinner)", () => {
  it("ignores stale requestId completions and never leaves UI stuck after abort", () => {
    let state = createInitialOperationsState();

    // Start fetch -> requestId = 1
    state = operationsReducer(state, { type: "START", operation: "fetch" });
    expect(state.slots.fetch).toEqual({ status: "running", requestId: 1 });
    expect(isOperationDisabledInUI(state, "pipeline")).toBe(true);
    expect(isOperationDisabledInUI(state, "fetch")).toBe(true);
    // Non-conflicting synthesize remains enabled
    expect(isOperationDisabledInUI(state, "synthesize")).toBe(false);

    // Abort fetch -> returns to idle (never stuck)
    state = operationsReducer(state, { type: "ABORT", operation: "fetch", requestId: 1 });
    expect(state.slots.fetch).toEqual({ status: "idle" });

    // Start fetch again -> requestId = 2
    state = operationsReducer(state, { type: "START", operation: "fetch" });
    expect(state.slots.fetch).toEqual({ status: "running", requestId: 2 });

    // Late response from aborted requestId = 1 MUST be ignored!
    state = operationsReducer(state, {
      type: "FAIL",
      operation: "fetch",
      requestId: 1,
      error: "stale failure",
    });
    expect(state.slots.fetch).toEqual({ status: "running", requestId: 2 });

    // Real response from requestId = 2 transitions cleanly
    state = operationsReducer(state, {
      type: "SUCCEED",
      operation: "fetch",
      requestId: 2,
      message: "Fetched 12 items",
    });
    expect(state.slots.fetch.status).toBe("succeeded");

    // Dismiss clears result back to idle
    state = operationsReducer(state, { type: "DISMISS", operation: "fetch" });
    expect(state.slots.fetch).toEqual({ status: "idle" });
  });

  it("blocks conflicting operations when server status reports active pipeline", () => {
    let state = createInitialOperationsState();
    state = operationsReducer(state, {
      type: "SYNC_SERVER_STATUS",
      activeOperations: ["pipeline", "unknown-op" as OperationId],
    });
    expect(state.serverActive).toEqual(["pipeline"]);
    for (const op of OPERATION_IDS) {
      expect(isOperationDisabledInUI(state, op)).toBe(true);
      const next = operationsReducer(state, { type: "START", operation: op });
      expect(next).toBe(state);
    }
  });

  it("chaos: 500 random action sequences never produce conflicting simultaneously running slots", () => {
    let state = createInitialOperationsState();
    let seed = 99;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (let i = 0; i < 500; i++) {
      const op = OPERATION_IDS[Math.floor(rand() * OPERATION_IDS.length)];
      const reqId = Math.max(1, Math.floor(rand() * (state.nextRequestId + 2)));
      const roll = rand();
      if (roll < 0.35) {
        state = operationsReducer(state, { type: "START", operation: op });
      } else if (roll < 0.55) {
        state = operationsReducer(state, { type: "SUCCEED", operation: op, requestId: reqId, message: "ok" });
      } else if (roll < 0.75) {
        state = operationsReducer(state, { type: "FAIL", operation: op, requestId: reqId, error: "err" });
      } else if (roll < 0.9) {
        state = operationsReducer(state, { type: "ABORT", operation: op, requestId: reqId });
      } else {
        state = operationsReducer(state, { type: "DISMISS", operation: op });
      }

      const running = OPERATION_IDS.filter((id) => state.slots[id].status === "running");
      for (let a = 0; a < running.length; a++) {
        for (let b = a + 1; b < running.length; b++) {
          expect(operationsConflict(running[a], running[b])).toBe(false);
        }
      }
    }
  });
});

describe("sourceToggleReducer & loginReducer", () => {
  it("keeps SourceToggle synced with server props, prevents double-click, and ignores stale responses", () => {
    let state = createInitialSourceToggleState(true);
    state = sourceToggleReducer(state, { type: "TOGGLE_START" });
    expect(state.status).toBe("saving");
    if (state.status !== "saving") throw new Error("expected saving");
    const req1 = state.requestId;

    // Duplicate click while saving is ignored
    expect(sourceToggleReducer(state, { type: "TOGGLE_START" })).toBe(state);
    // Prop sync while saving does not clobber in-flight state
    expect(sourceToggleReducer(state, { type: "SYNC_PROP", active: false })).toBe(state);
    // Stale completion ignored
    expect(sourceToggleReducer(state, { type: "TOGGLE_SUCCESS", requestId: req1 + 99, active: false })).toBe(state);

    // Error keeps original active state & exposes recoverable error
    state = sourceToggleReducer(state, { type: "TOGGLE_ERROR", requestId: req1, error: "HTTP 502" });
    expect(state.status).toBe("error");
    expect(state.active).toBe(true);

    // Retry succeeds
    state = sourceToggleReducer(state, { type: "TOGGLE_START" });
    if (state.status !== "saving") throw new Error("expected saving");
    state = sourceToggleReducer(state, { type: "TOGGLE_SUCCESS", requestId: state.requestId, active: false });
    expect(state).toEqual({ status: "idle", active: false, nextRequestId: 3 });

    // Server refresh updates idle state
    state = sourceToggleReducer(state, { type: "SYNC_PROP", active: true });
    expect(state.active).toBe(true);
  });

  it("handles Login form lifecycle, HTTP status mapping, abort, and stale response protection", () => {
    expect(mapLoginHttpError(503)).toContain("not configured");
    expect(mapLoginHttpError(429)).toContain("Too many");
    expect(mapLoginHttpError(401)).toBe("Invalid password");
    expect(mapLoginHttpError(502, "Bad Gateway")).toBe("Bad Gateway");

    let state = createInitialLoginState();
    state = loginReducer(state, { type: "SUBMIT_START" });
    if (state.status !== "submitting") throw new Error("expected submitting");
    const req1 = state.requestId;

    // Double-submit ignored
    expect(loginReducer(state, { type: "SUBMIT_START" })).toBe(state);
    // Abort unlocks form cleanly
    state = loginReducer(state, { type: "SUBMIT_ABORT", requestId: req1 });
    expect(state.status).toBe("idle");

    // Re-submit & stale error ignored
    state = loginReducer(state, { type: "SUBMIT_START" });
    if (state.status !== "submitting") throw new Error("expected submitting");
    expect(loginReducer(state, { type: "SUBMIT_ERROR", requestId: req1, error: "stale" })).toBe(state);

    // Matching success enters redirecting (prevents further submits)
    state = loginReducer(state, { type: "SUBMIT_SUCCESS", requestId: state.requestId });
    expect(state.status).toBe("redirecting");
    expect(loginReducer(state, { type: "SUBMIT_START" })).toBe(state);
  });
});
