/**
 * CLI Runner Concurrency, Timeout-Fencing, and Pipeline-Lock Tests (Fake Timers)
 *
 * Directly tests the exact race conditions modeled in `formal/tla/OperationLease.tla`:
 * 1. Concurrent conflicting operations fail fast with conflict = true
 * 2. Timeout transitions lease to `terminating` (NO zombie overlap while child lives)
 * 3. Late `close` from a previously killed child CANNOT clobber a newer holder's lock
 * 4. `runPipeline` holds the exclusive `pipeline` lease across all 3 stages with zero gap
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { OperationCoordinator } from "@hypedelta/core";
import { runCliCommand, runPipeline, type SpawnFn } from "@/lib/cli-runner";

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
}

function createFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  return child;
}

describe("cli-runner OperationCoordinator integration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("holds lock in terminating state on timeout until child exits and prevents stale-close clobber", async () => {
    const coordinator = new OperationCoordinator();
    const child1 = createFakeChild();
    const child2 = createFakeChild();
    let callCount = 0;

    const spawnFn: SpawnFn = vi.fn(() => {
      callCount++;
      return (callCount === 1 ? child1 : child2) as unknown as ChildProcess;
    });

    const p1 = runCliCommand("fetch", ["--days", "1"], {
      operationId: "fetch",
      timeout: 1000,
      killGraceMs: 500,
      spawnFn,
      coordinator,
    });

    // While child1 is running, a second fetch is blocked with conflict=true
    const blocked1 = await runCliCommand("fetch", ["--days", "1"], {
      operationId: "fetch",
      spawnFn,
      coordinator,
    });
    expect(blocked1.conflict).toBe(true);

    // Timeout fires -> SIGTERM sent, lease becomes `terminating` (STILL BLOCKED!)
    await vi.advanceTimersByTimeAsync(1000);
    expect(child1.kill).toHaveBeenCalledWith("SIGTERM");
    expect(coordinator.getLease("fetch")?.state).toBe("terminating");

    const blockedWhileTerminating = await runCliCommand("fetch", ["--days", "1"], {
      operationId: "fetch",
      spawnFn,
      coordinator,
    });
    expect(blockedWhileTerminating.conflict).toBe(true);

    // Grace period expires -> SIGKILL sent and lease released
    await vi.advanceTimersByTimeAsync(500);
    expect(child1.kill).toHaveBeenCalledWith("SIGKILL");
    const res1 = await p1;
    expect(res1.success).toBe(false);
    expect(res1.error).toContain("timed out");
    expect(coordinator.isRunning("fetch")).toBe(false);

    // Now child2 acquires `fetch` with a new generation token
    const p2 = runCliCommand("fetch", ["--days", "1"], {
      operationId: "fetch",
      spawnFn,
      coordinator,
    });
    const token2 = coordinator.getLease("fetch")?.token;
    expect(token2).toBeDefined();

    // Stale `close` event from child1 MUST NOT clobber child2's lease!
    child1.emit("close", 143);
    expect(coordinator.getLease("fetch")?.token).toBe(token2);

    // Child2 exits cleanly -> releases lock
    child2.stdout.emit("data", Buffer.from("done"));
    child2.emit("close", 0);
    const res2 = await p2;
    expect(res2.success).toBe(true);
    expect(coordinator.isRunning("fetch")).toBe(false);
  });

  it("runPipeline holds exclusive pipeline lock continuously across fetch -> process -> synthesize", async () => {
    const coordinator = new OperationCoordinator();
    const children: FakeChild[] = [];
    const observedLocksAtSpawn: string[][] = [];

    const spawnFn: SpawnFn = vi.fn(() => {
      observedLocksAtSpawn.push(coordinator.getRunningOperations());
      const c = createFakeChild();
      children.push(c);
      return c as unknown as ChildProcess;
    });

    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
    };

    const pipelinePromise = runPipeline(7, 100, { spawnFn, coordinator });

    // Wait for step 1 (fetch) to spawn
    await flushMicrotasks();
    expect(children).toHaveLength(1);
    expect(coordinator.isRunning("pipeline")).toBe(true);
    // Concurrent fetch or pipeline is rejected while pipeline runs
    expect(coordinator.tryAcquire("fetch").acquired).toBe(false);
    expect(coordinator.tryAcquire("pipeline").acquired).toBe(false);

    // Finish step 1 (fetch) -> lock MUST remain held during handoff to step 2 (process)!
    children[0].emit("close", 0);
    await flushMicrotasks();
    expect(children).toHaveLength(2);
    expect(coordinator.isRunning("pipeline")).toBe(true);
    expect(coordinator.tryAcquire("process").acquired).toBe(false);

    // Finish step 2 (process) -> lock MUST remain held during handoff to step 3 (synthesize)!
    children[1].emit("close", 0);
    await flushMicrotasks();
    expect(children).toHaveLength(3);
    expect(coordinator.isRunning("pipeline")).toBe(true);
    expect(coordinator.tryAcquire("synthesize").acquired).toBe(false);

    // Finish step 3 (synthesize) -> pipeline completes and releases lock
    children[2].emit("close", 0);
    const result = await pipelinePromise;

    expect(result.success).toBe(true);
    expect(observedLocksAtSpawn).toEqual([["pipeline"], ["pipeline"], ["pipeline"]]);
    expect(coordinator.isRunning("pipeline")).toBe(false);
  });
});
