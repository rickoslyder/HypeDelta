/**
 * Pure Discriminated-Union UI State Reducers & Safe Client Boundary Helpers
 *
 * Zero React or DOM dependencies so every state transition, generation guard,
 * abort path, and malformed response boundary can be unit & property tested.
 */

import {
  OPERATION_IDS,
  operationsConflict,
  type OperationId,
} from "@hypedelta/core";

// ============================================================================
// SAFE REDIRECT SANITIZER (PREVENTS OPEN REDIRECTS ON /login)
// ============================================================================

export function sanitizeRedirectPath(
  raw: string | null | undefined,
  fallback = "/admin"
): string {
  if (!raw || typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  // Must be a single-slash internal relative path (reject protocol-relative `//`,
  // backslash tricks `/\`, external URLs, or ASCII control characters).
  if (!trimmed.startsWith("/")) return fallback;
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return fallback;
  if (/[\x00-\x1f\x7f\\]/.test(trimmed)) return fallback;
  // Reject self-redirects back to `/login` (e.g. `/login`, `/login/`, `/login?next=...`)
  const pathname = trimmed.split(/[?#]/, 1)[0].toLowerCase();
  if (pathname === "/login" || pathname.startsWith("/login/")) return fallback;
  return trimmed;
}

// ============================================================================
// SAFE API RESPONSE PARSER (HANDLES 5xx HTML, EMPTY BODIES, NON-JSON)
// ============================================================================

export type ParsedApiResponse<T = Record<string, unknown>> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly rawBody?: string };

export interface ResponseLike {
  ok: boolean;
  status: number;
  statusText?: string;
  text(): Promise<string>;
}

export async function safeParseApiResponse<T = Record<string, unknown>>(
  response: ResponseLike
): Promise<ParsedApiResponse<T>> {
  let rawText = "";
  try {
    rawText = await response.text();
  } catch {
    return {
      ok: false,
      status: response.status,
      error: `Failed to read response body (HTTP ${response.status})`,
    };
  }

  let parsed: unknown = null;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  if (response.ok) {
    if (parsed !== null && typeof parsed === "object") {
      return { ok: true, status: response.status, data: parsed as T };
    }
    return {
      ok: false,
      status: response.status,
      error: `Unexpected non-JSON response from server (HTTP ${response.status})`,
      rawBody: rawText.slice(0, 200),
    };
  }

  const structuredError =
    parsed && typeof parsed === "object"
      ? typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : typeof (parsed as { message?: unknown }).message === "string"
          ? (parsed as { message: string }).message
          : null
      : null;

  const fallbackError =
    structuredError ||
    `Request failed with HTTP ${response.status}${response.statusText ? ` (${response.statusText})` : ""}`;

  return {
    ok: false,
    status: response.status,
    error: fallbackError,
    rawBody: rawText.slice(0, 200),
  };
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      "name" in error &&
      (error as { name?: unknown }).name === "AbortError")
  );
}

// ============================================================================
// ADMIN OPERATIONS REDUCER (/admin/operations)
// ============================================================================

export type OperationSlotView =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly requestId: number }
  | {
      readonly status: "succeeded";
      readonly requestId: number;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    }
  | { readonly status: "failed"; readonly requestId: number; readonly error: string };

export interface OperationsViewState {
  readonly slots: Record<OperationId, OperationSlotView>;
  readonly serverActive: readonly OperationId[];
  readonly nextRequestId: number;
}

export type OperationsAction =
  | { readonly type: "START"; readonly operation: OperationId; readonly requestId?: number }
  | {
      readonly type: "SUCCEED";
      readonly operation: OperationId;
      readonly requestId: number;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    }
  | {
      readonly type: "FAIL";
      readonly operation: OperationId;
      readonly requestId: number;
      readonly error: string;
    }
  | { readonly type: "ABORT"; readonly operation: OperationId; readonly requestId: number }
  | { readonly type: "DISMISS"; readonly operation: OperationId }
  | { readonly type: "SYNC_SERVER_STATUS"; readonly activeOperations: readonly OperationId[] };

export function createInitialOperationsState(): OperationsViewState {
  return {
    slots: {
      fetch: { status: "idle" },
      process: { status: "idle" },
      synthesize: { status: "idle" },
      pipeline: { status: "idle" },
    },
    serverActive: [],
    nextRequestId: 1,
  };
}

export const SERVER_STATUS_POLL_INTERVAL_MS = 4000;

export function shouldPollServerStatus(state: OperationsViewState): boolean {
  return state.serverActive.length > 0;
}

export interface ServerStatusPoller {
  probe(): Promise<boolean>;
  setPolling(active: boolean): void;
  dispose(): void;
  isPolling(): boolean;
}

/**
 * Pure/DI server-status probe & polling controller for `/admin/operations`.
 *
 * - Polls every `intervalMs` (default 4000ms) while `setPolling(true)` is active
 *   (i.e. whenever `state.serverActive.length > 0`).
 * - Aborts any stale in-flight probe when a newer probe starts, when polling
 *   stops (`serverActive` empties), or on `dispose()` (component unmount).
 */
export function createServerStatusPoller(options: {
  fetchStatus: (signal: AbortSignal) => Promise<ResponseLike>;
  onSync: (activeOperations: OperationId[]) => void;
  intervalMs?: number;
}): ServerStatusPoller {
  const intervalMs = options.intervalMs ?? SERVER_STATUS_POLL_INTERVAL_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlightController: AbortController | null = null;
  let disposed = false;

  const abortInFlight = () => {
    if (inFlightController) {
      inFlightController.abort();
      inFlightController = null;
    }
  };

  const probe = async (): Promise<boolean> => {
    if (disposed) return false;

    abortInFlight();
    const controller = new AbortController();
    inFlightController = controller;

    try {
      const response = await options.fetchStatus(controller.signal);
      if (disposed || controller.signal.aborted) return false;

      const parsed = await safeParseApiResponse<{ operations?: OperationId[] }>(response);
      if (disposed || controller.signal.aborted) return false;

      if (parsed.ok && Array.isArray(parsed.data.operations)) {
        options.onSync(parsed.data.operations);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      if (inFlightController === controller) {
        inFlightController = null;
      }
    }
  };

  const stopPolling = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    abortInFlight();
  };

  const setPolling = (active: boolean) => {
    if (disposed || !active) {
      stopPolling();
      return;
    }
    if (timer !== null) return;
    timer = setInterval(() => {
      void probe();
    }, intervalMs);
  };

  const dispose = () => {
    disposed = true;
    stopPolling();
  };

  return {
    probe,
    setPolling,
    dispose,
    isPolling: () => timer !== null,
  };
}

export function getActiveClientOperations(state: OperationsViewState): OperationId[] {
  return OPERATION_IDS.filter((op) => state.slots[op].status === "running");
}

export function isOperationDisabledInUI(
  state: OperationsViewState,
  operation: OperationId
): boolean {
  for (const activeOp of getActiveClientOperations(state)) {
    if (operationsConflict(operation, activeOp)) return true;
  }
  for (const serverOp of state.serverActive) {
    if (operationsConflict(operation, serverOp)) return true;
  }
  return false;
}

export function operationsReducer(
  state: OperationsViewState,
  action: OperationsAction
): OperationsViewState {
  switch (action.type) {
    case "START": {
      if (isOperationDisabledInUI(state, action.operation)) {
        return state;
      }
      const requestId = action.requestId ?? state.nextRequestId;
      return {
        ...state,
        nextRequestId: Math.max(state.nextRequestId, requestId + 1),
        slots: {
          ...state.slots,
          [action.operation]: { status: "running", requestId },
        },
      };
    }

    case "SUCCEED": {
      const slot = state.slots[action.operation];
      // Generation guard: drop out-of-order / stale completions
      if (slot.status !== "running" || slot.requestId !== action.requestId) {
        return state;
      }
      return {
        ...state,
        serverActive: state.serverActive.filter((op) => op !== action.operation),
        slots: {
          ...state.slots,
          [action.operation]: {
            status: "succeeded",
            requestId: action.requestId,
            message: action.message,
            details: action.details,
          },
        },
      };
    }

    case "FAIL": {
      const slot = state.slots[action.operation];
      if (slot.status !== "running" || slot.requestId !== action.requestId) {
        return state;
      }
      return {
        ...state,
        slots: {
          ...state.slots,
          [action.operation]: {
            status: "failed",
            requestId: action.requestId,
            error: action.error,
          },
        },
      };
    }

    case "ABORT": {
      const slot = state.slots[action.operation];
      if (slot.status !== "running" || slot.requestId !== action.requestId) {
        return state;
      }
      return {
        ...state,
        slots: {
          ...state.slots,
          [action.operation]: { status: "idle" },
        },
      };
    }

    case "DISMISS": {
      const slot = state.slots[action.operation];
      if (slot.status === "running" || slot.status === "idle") {
        return state;
      }
      return {
        ...state,
        slots: {
          ...state.slots,
          [action.operation]: { status: "idle" },
        },
      };
    }

    case "SYNC_SERVER_STATUS": {
      const valid = action.activeOperations.filter((op): op is OperationId =>
        (OPERATION_IDS as readonly string[]).includes(op)
      );
      return {
        ...state,
        serverActive: Array.from(new Set(valid)),
      };
    }
  }
}

// ============================================================================
// SOURCE TOGGLE REDUCER (components/source-toggle.tsx)
// ============================================================================

export type SourceToggleState =
  | { readonly status: "idle"; readonly active: boolean; readonly nextRequestId: number }
  | {
      readonly status: "saving";
      readonly active: boolean;
      readonly targetActive: boolean;
      readonly requestId: number;
      readonly nextRequestId: number;
    }
  | {
      readonly status: "error";
      readonly active: boolean;
      readonly error: string;
      readonly requestId: number;
      readonly nextRequestId: number;
    };

export type SourceToggleAction =
  | { readonly type: "TOGGLE_START"; readonly requestId?: number }
  | { readonly type: "TOGGLE_SUCCESS"; readonly requestId: number; readonly active: boolean }
  | { readonly type: "TOGGLE_ERROR"; readonly requestId: number; readonly error: string }
  | { readonly type: "TOGGLE_ABORT"; readonly requestId: number }
  | { readonly type: "SYNC_PROP"; readonly active: boolean }
  | { readonly type: "DISMISS_ERROR" };

export function createInitialSourceToggleState(initialActive: boolean): SourceToggleState {
  return { status: "idle", active: initialActive, nextRequestId: 1 };
}

export function sourceToggleReducer(
  state: SourceToggleState,
  action: SourceToggleAction
): SourceToggleState {
  switch (action.type) {
    case "TOGGLE_START": {
      if (state.status === "saving") return state;
      const requestId = action.requestId ?? state.nextRequestId;
      return {
        status: "saving",
        active: state.active,
        targetActive: !state.active,
        requestId,
        nextRequestId: Math.max(state.nextRequestId, requestId + 1),
      };
    }

    case "TOGGLE_SUCCESS": {
      if (state.status !== "saving" || state.requestId !== action.requestId) return state;
      return {
        status: "idle",
        active: action.active,
        nextRequestId: state.nextRequestId,
      };
    }

    case "TOGGLE_ERROR": {
      if (state.status !== "saving" || state.requestId !== action.requestId) return state;
      return {
        status: "error",
        active: state.active,
        error: action.error,
        requestId: action.requestId,
        nextRequestId: state.nextRequestId,
      };
    }

    case "TOGGLE_ABORT": {
      if (state.status !== "saving" || state.requestId !== action.requestId) return state;
      return {
        status: "idle",
        active: state.active,
        nextRequestId: state.nextRequestId,
      };
    }

    case "SYNC_PROP": {
      if (state.status === "saving") return state;
      if (state.active === action.active && state.status === "idle") return state;
      return {
        status: "idle",
        active: action.active,
        nextRequestId: state.nextRequestId,
      };
    }

    case "DISMISS_ERROR": {
      if (state.status !== "error") return state;
      return {
        status: "idle",
        active: state.active,
        nextRequestId: state.nextRequestId,
      };
    }
  }
}

// ============================================================================
// LOGIN FORM REDUCER (/login)
// ============================================================================

export type LoginState =
  | { readonly status: "idle"; readonly error: string | null; readonly nextRequestId: number }
  | { readonly status: "submitting"; readonly requestId: number; readonly nextRequestId: number }
  | { readonly status: "redirecting"; readonly nextRequestId: number }
  | { readonly status: "error"; readonly error: string; readonly nextRequestId: number };

export type LoginAction =
  | { readonly type: "SUBMIT_START"; readonly requestId?: number }
  | { readonly type: "SUBMIT_SUCCESS"; readonly requestId: number }
  | { readonly type: "SUBMIT_ERROR"; readonly requestId: number; readonly error: string }
  | { readonly type: "SUBMIT_ABORT"; readonly requestId: number }
  | { readonly type: "CLEAR_ERROR" };

export function createInitialLoginState(initialError: string | null = null): LoginState {
  return initialError
    ? { status: "error", error: initialError, nextRequestId: 1 }
    : { status: "idle", error: null, nextRequestId: 1 };
}

export function mapLoginHttpError(status: number, fallbackError?: string): string {
  if (status === 503) {
    return "Admin access is not configured. Set ADMIN_PASSWORD to enable login.";
  }
  if (status === 429) {
    return "Too many failed attempts. Please wait before trying again.";
  }
  if (status === 401) {
    return "Invalid password";
  }
  return fallbackError || "An error occurred";
}

export function loginReducer(state: LoginState, action: LoginAction): LoginState {
  switch (action.type) {
    case "SUBMIT_START": {
      if (state.status === "submitting" || state.status === "redirecting") return state;
      const requestId = action.requestId ?? state.nextRequestId;
      return {
        status: "submitting",
        requestId,
        nextRequestId: Math.max(state.nextRequestId, requestId + 1),
      };
    }

    case "SUBMIT_SUCCESS": {
      if (state.status !== "submitting" || state.requestId !== action.requestId) return state;
      return { status: "redirecting", nextRequestId: state.nextRequestId };
    }

    case "SUBMIT_ERROR": {
      if (state.status !== "submitting" || state.requestId !== action.requestId) return state;
      return {
        status: "error",
        error: action.error,
        nextRequestId: state.nextRequestId,
      };
    }

    case "SUBMIT_ABORT": {
      if (state.status !== "submitting" || state.requestId !== action.requestId) return state;
      return { status: "idle", error: null, nextRequestId: state.nextRequestId };
    }

    case "CLEAR_ERROR": {
      if (state.status !== "error") return state;
      return { status: "idle", error: null, nextRequestId: state.nextRequestId };
    }
  }
}
