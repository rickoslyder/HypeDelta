/**
 * CLI Runner Concurrency, Process-Group Escalation, Close-Gated Release & Pipeline Tests
 *
 * Directly tests the exact race conditions modeled in `formal/tla/OperationLease.tla`:
 * 1. Spawns local `tsx` directly (never `npx`) with detached POSIX process groups
 * 2. Concurrent conflicting operations fail fast with conflict = true
 * 3. Timeout transitions lease to `terminating`, escalates `SIGTERM` -> `SIGKILL` to
 *    the entire process group (`process.kill(-pid, signal)` with `child.kill` fallback),
 *    and NEVER releases the lease pre-exit (release happens strictly on `"close"`)
 * 4. Late `close` from a previously killed child CANNOT clobber a newer holder's lock
 * 5. `runPipeline` holds the exclusive `pipeline` lease continuously across all 3 stages
 *    and propagates stage timeouts to `markTerminating("pipeline", token)`
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { OperationCoordinator } from "@hypedelta/core";
import { runCliCommand, runPipeline, type SpawnFn } from "@/lib/cli-runner";

interface FakeChild extends EventEmitter {
  pid?: number;
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
}

function createFakeChild(pid?: number): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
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

  it("spawns local tsx directly with detached process group, escalates -pid SIGTERM->SIGKILL, and releases ONLY on close", async () => {
    const coordinator = new OperationCoordinator();
    const child1 = createFakeChild(42424);
    const child2 = createFakeChild(42425);
    const spawnCalls: Array<{ cmd: string; args: readonly string[]; opts: SpawnOptions }> = [];
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    const spawnFn: SpawnFn = vi.fn((cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      return (spawnCalls.length === 1 ? child1 : child2) as unknown as ChildProcess;
    });

    const p1 = runCliCommand("fetch", ["--days", "1"], {
      operationId: "fetch",
      timeout: 1000,
      killGraceMs: 500,
      spawnFn,
      coordinator,
    });

    // Must spawn `tsx` directly (NOT `npx`) with detached process group on POSIX
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].cmd).not.toBe("npx");
    expect(spawnCalls[0].cmd).toMatch(/tsx(\.cmd)?$/);
    expect(spawnCalls[0].args).toEqual(["src/cli.ts", "fetch", "--days", "1"]);
    expect(spawnCalls[0].opts.detached).toBe(process.platform !== "win32");

    // While child1 is running, a second fetch is blocked with conflict=true
    const blocked1 = await runCliCommand("fetch", ["--days", "1"], {
      operationId: "fetch",
      spawnFn,
      coordinator,
    });
    expect(blocked1.conflict).toBe(true);

    // Timeout fires -> process group receives SIGTERM, lease becomes `terminating` (STILL BLOCKED!)
    await vi.advanceTimersByTimeAsync(1000);
    if (process.platform !== "win32") {
      expect(killSpy).toHaveBeenCalledWith(-42424, "SIGTERM");
    } else {
      expect(child1.kill).toHaveBeenCalledWith("SIGTERM");
    }
    expect(coordinator.getLease("fetch")?.state).toBe("terminating");

    const blockedWhileTerminating = await runCliCommand("fetch", ["--days", "1"], {
      operationId: "fetch",
      spawnFn,
      coordinator,
    });
    expect(blockedWhileTerminating.conflict).toBe(true);

    // Grace period expires -> SIGKILL escalated to process group, BUT lease stays held until `close`!
    await vi.advanceTimersByTimeAsync(500);
    if (process.platform !== "win32") {
      expect(killSpy).toHaveBeenCalledWith(-42424, "SIGKILL");
    } else {
      expect(child1.kill).toHaveBeenCalledWith("SIGKILL");
    }
    expect(coordinator.getLease("fetch")?.state).toBe("terminating");

    const stillBlockedBeforeClose = await runCliCommand("fetch", ["--days", "1"], {
      operationId: "fetch",
      spawnFn,
      coordinator,
    });
    expect(stillBlockedBeforeClose.conflict).toBe(true);

    // Only when OS confirms child exit via `close` is the lease released!
    child1.emit("close", null);
    const res1 = await p1;
    expect(res1.success).toBe(false);
    expect(res1.error).toContain("timed out");
    expect(res1.error).toContain("(killed)");
    expect(coordinator.isRunning("fetch")).toBe(false);

    // Now child2 acquires `fetch` with a new generation token
    const p2 = runCliCommand("fetch", ["--days", "1"], {
      operationId: "fetch",
      spawnFn,
      coordinator,
    });
    const token2 = coordinator.getLease("fetch")?.token;
    expect(token2).toBeDefined();

    // Duplicate/stale `close` event from child1 MUST NOT clobber child2's lease!
    child1.emit("close", 143);
    expect(coordinator.getLease("fetch")?.token).toBe(token2);

    // Child2 exits cleanly -> releases lock
    child2.stdout.emit("data", Buffer.from("done"));
    child2.emit("close", 0);
    const res2 = await p2;
    expect(res2.success).toBe(true);
    expect(coordinator.isRunning("fetch")).toBe(false);
  });

  it("falls back to child.kill when process-group kill throws ESRCH or pid is absent", async () => {
    const coordinator = new OperationCoordinator();
    const child = createFakeChild(51515);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("ESRCH");
    });

    const spawnFn: SpawnFn = vi.fn(() => child as unknown as ChildProcess);

    const p = runCliCommand("process", ["--limit", "10"], {
      operationId: "process",
      timeout: 500,
      killGraceMs: 250,
      spawnFn,
      coordinator,
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");

    await vi.advanceTimersByTimeAsync(250);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");

    child.emit("close", 137);
    const res = await p;
    expect(res.success).toBe(false);
    expect(coordinator.isRunning("process")).toBe(false);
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

  it("runPipeline marks the parent pipeline lease terminating when a stage times out and waits for child close", async () => {
    const coordinator = new OperationCoordinator();
    const fetchChild = createFakeChild(61616);
    vi.spyOn(process, "kill").mockImplementation(() => true);

    const spawnFn: SpawnFn = vi.fn(() => fetchChild as unknown as ChildProcess);

    const pipelinePromise = runPipeline(7, 100, {
      spawnFn,
      coordinator,
      stageTimeoutMs: 1000,
      killGraceMs: 500,
    });

    await Promise.resolve();
    expect(coordinator.getLease("pipeline")?.state).toBe("running");

    // Stage 1 times out -> parent `pipeline` lease MUST transition to `terminating`!
    await vi.advanceTimersByTimeAsync(1000);
    expect(coordinator.getLease("pipeline")?.state).toBe("terminating");
    expect(coordinator.tryAcquire("fetch").acquired).toBe(false);

    // Grace period expires -> still terminating until child closes
    await vi.advanceTimersByTimeAsync(500);
    expect(coordinator.getLease("pipeline")?.state).toBe("terminating");

    // Child exits -> pipeline fails at fetch stage and releases lease cleanly
    fetchChild.emit("close", null);
    const result = await pipelinePromise;
    expect(result.success).toBe(false);
    expect(result.failedStage).toBe("fetch");
    expect(coordinator.isRunning("pipeline")).toBe(false);
  });
});
