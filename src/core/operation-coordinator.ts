/**
 * Canonical Operation Lock & Conflict Coordinator
 *
 * Single owner of operation mutual-exclusion rules and generation-fenced leases
 * shared between the Web CLI runner (`apps/web/src/lib/cli-runner.ts`), Admin API
 * routes, and the Worker Scheduler (`src/scheduler.ts`).
 *
 * Scope Boundary (Single-Process In-Memory Locking):
 * - `OperationCoordinator` enforces atomic, synchronous mutual exclusion strictly
 *   within a SINGLE Node.js process (e.g., inside the web server process OR inside
 *   the worker scheduler process).
 * - Cross-process / cross-container serialization between the `worker` container
 *   and `web`-spawned CLI subprocesses is NOT provided by this in-memory map alone;
 *   cross-container `process` / `synthesize` runs pair this coordinator with the
 *   PostgreSQL session advisory lock helper (`withAdvisoryLock` in `src/storage.ts`).
 *
 * Formally verified:
 * - Finite conflict & slot transition tables exported to Lean 4 (`formal/lean/`).
 * - Single-process concurrent acquire / timeout / terminate / close-gated release
 *   fencing verified in TLA+ (`formal/tla/OperationLease.tla`).
 */

// ============================================================================
// FINITE OPERATION DOMAIN (EXPORTED TO LEAN 4)
// ============================================================================

export const OPERATION_IDS = ['fetch', 'process', 'synthesize', 'pipeline'] as const;
export type OperationId = (typeof OPERATION_IDS)[number];

export const OPERATION_SLOT_STATES = ['idle', 'running', 'terminating'] as const;
export type OperationSlotState = (typeof OPERATION_SLOT_STATES)[number];

export const OPERATION_SLOT_EVENTS = ['acquire', 'timeout', 'release'] as const;
export type OperationSlotEvent = (typeof OPERATION_SLOT_EVENTS)[number];

export interface OperationConflictEntry {
  readonly opA: OperationId;
  readonly opB: OperationId;
  readonly conflicts: boolean;
}

export interface OperationSlotTransitionRule {
  readonly from: OperationSlotState;
  readonly event: OperationSlotEvent;
  readonly allowed: boolean;
  readonly next: OperationSlotState;
  readonly occupiesLock: boolean;
}

/**
 * Symmetric conflict relation between operations:
 * - Every operation conflicts with itself (single-flight per operation).
 * - `pipeline` conflicts with every operation (exclusive end-to-end lock).
 * - `process` and `synthesize` conflict (prevents synthesis snapshotting mid-extraction).
 * - `fetch` may run concurrently with `process` or `synthesize` (writes new content rows
 *   without colliding with claim extraction/synthesis), unless a full `pipeline` holds the lock.
 */
export function operationsConflict(a: OperationId, b: OperationId): boolean {
  if (a === b) return true;
  if (a === 'pipeline' || b === 'pipeline') return true;
  if ((a === 'process' && b === 'synthesize') || (a === 'synthesize' && b === 'process')) {
    return true;
  }
  return false;
}

export const OPERATION_CONFLICT_TABLE: readonly OperationConflictEntry[] =
  OPERATION_IDS.flatMap((opA) =>
    OPERATION_IDS.map((opB) => ({
      opA,
      opB,
      conflicts: operationsConflict(opA, opB),
    }))
  );

/**
 * Slot lifecycle rules (3 x 3 = 9 rows):
 * - `idle` + `acquire` -> `running` (occupiesLock = true)
 * - `running` + `timeout` -> `terminating` (occupiesLock = true; zombie cannot overlap!)
 * - `running` + `release` -> `idle` (occupiesLock = false)
 * - `terminating` + `release` -> `idle` (occupiesLock = false; only after exit confirmed)
 * - All other transitions are disallowed and preserve current state.
 */
export const OPERATION_SLOT_TRANSITIONS: readonly OperationSlotTransitionRule[] = [
  { from: 'idle', event: 'acquire', allowed: true, next: 'running', occupiesLock: true },
  { from: 'idle', event: 'timeout', allowed: false, next: 'idle', occupiesLock: false },
  { from: 'idle', event: 'release', allowed: false, next: 'idle', occupiesLock: false },
  { from: 'running', event: 'acquire', allowed: false, next: 'running', occupiesLock: true },
  { from: 'running', event: 'timeout', allowed: true, next: 'terminating', occupiesLock: true },
  { from: 'running', event: 'release', allowed: true, next: 'idle', occupiesLock: false },
  { from: 'terminating', event: 'acquire', allowed: false, next: 'terminating', occupiesLock: true },
  { from: 'terminating', event: 'timeout', allowed: false, next: 'terminating', occupiesLock: true },
  { from: 'terminating', event: 'release', allowed: true, next: 'idle', occupiesLock: false },
];

const SLOT_TRANSITION_INDEX = new Map<string, OperationSlotTransitionRule>(
  OPERATION_SLOT_TRANSITIONS.map((rule) => [`${rule.from}::${rule.event}`, rule])
);

/**
 * Look up the canonical, Lean-proved slot transition rule for `(from, event)`.
 */
export function transitionOperationSlot(
  from: OperationSlotState,
  event: OperationSlotEvent
): OperationSlotTransitionRule {
  const rule = SLOT_TRANSITION_INDEX.get(`${from}::${event}`);
  if (!rule) {
    throw new Error(`Missing operation slot transition rule for (${from}, ${event})`);
  }
  return rule;
}

export function canTransitionOperationSlot(
  from: OperationSlotState,
  event: OperationSlotEvent
): boolean {
  return transitionOperationSlot(from, event).allowed;
}

// ============================================================================
// GENERATION-FENCED OPERATION COORDINATOR (SINGLE STATE OWNER)
// ============================================================================

export interface ActiveLease {
  readonly operationId: OperationId;
  readonly token: number;
  readonly state: Exclude<OperationSlotState, 'idle'>;
  readonly acquiredAt: number;
}

export type AcquireResult =
  | { readonly acquired: true; readonly lease: ActiveLease }
  | { readonly acquired: false; readonly conflicting: OperationId[] };

export class OperationCoordinator {
  private readonly leases = new Map<OperationId, ActiveLease>();
  private nextToken = 1;

  /**
   * Atomically check conflicts and acquire a generation-fenced lease.
   * Synchronous so check-and-acquire has zero await gap (eliminates TOCTOU).
   * Slot transitions are driven directly by `OPERATION_SLOT_TRANSITIONS`.
   */
  tryAcquire(operationId: OperationId, nowMs: number = Date.now()): AcquireResult {
    const conflicting: OperationId[] = [];
    for (const activeId of this.leases.keys()) {
      if (operationsConflict(operationId, activeId)) {
        conflicting.push(activeId);
      }
    }

    if (conflicting.length > 0) {
      return { acquired: false, conflicting };
    }

    const currentState: OperationSlotState = this.leases.get(operationId)?.state ?? 'idle';
    const rule = transitionOperationSlot(currentState, 'acquire');
    if (!rule.allowed || rule.next === 'idle') {
      return { acquired: false, conflicting: [operationId] };
    }

    const lease: ActiveLease = {
      operationId,
      token: this.nextToken++,
      state: rule.next,
      acquiredAt: nowMs,
    };
    this.leases.set(operationId, lease);
    return { acquired: true, lease };
  }

  /**
   * Mark a lease as `terminating` (e.g., SIGTERM sent on timeout).
   * The lock remains held until the process exits and calls `release(op, token)`.
   */
  markTerminating(operationId: OperationId, token: number): boolean {
    const current = this.leases.get(operationId);
    const currentState: OperationSlotState = current?.state ?? 'idle';
    const rule = transitionOperationSlot(currentState, 'timeout');
    if (!current || current.token !== token || !rule.allowed || rule.next === 'idle') {
      return false;
    }
    this.leases.set(operationId, { ...current, state: rule.next });
    return true;
  }

  /**
   * Release a lease ONLY if the caller presents the exact matching generation token.
   * Prevents a late-exiting timed-out child from deleting a newer holder's lock.
   */
  release(operationId: OperationId, token: number): boolean {
    const current = this.leases.get(operationId);
    const currentState: OperationSlotState = current?.state ?? 'idle';
    const rule = transitionOperationSlot(currentState, 'release');
    if (!current || current.token !== token || !rule.allowed) {
      return false;
    }
    if (!rule.occupiesLock) {
      this.leases.delete(operationId);
    } else if (rule.next !== 'idle') {
      this.leases.set(operationId, { ...current, state: rule.next });
    }
    return true;
  }

  isRunning(operationId: OperationId): boolean {
    return this.leases.has(operationId);
  }

  isBlocked(operationId: OperationId): boolean {
    for (const activeId of this.leases.keys()) {
      if (operationsConflict(operationId, activeId)) {
        return true;
      }
    }
    return false;
  }

  getRunningOperations(): OperationId[] {
    return Array.from(this.leases.keys());
  }

  getLease(operationId: OperationId): ActiveLease | undefined {
    return this.leases.get(operationId);
  }

  /**
   * Reset all leases (for tests only).
   */
  reset(): void {
    this.leases.clear();
  }
}
