/**
 * CLI Runner utility for executing HypeDelta CLI commands from the web frontend.
 *
 * Hardened with:
 * - Atomic synchronous `OperationCoordinator` locking (eliminates TOCTOU)
 * - Direct local `tsx` spawning with detached POSIX process groups (no `npx` wrapper,
 *   no orphaned grandchild processes)
 * - `terminating` state + process-group `SIGTERM` -> `SIGKILL` escalation
 *   (`process.kill(-pid, signal)` with `child.kill` fallback)
 * - Close-gated generation-fenced release: lease is released ONLY after child `"close"`
 *   exit (never pre-exit on killTimer), keeping runtime aligned with `OperationLease.tla`
 * - End-to-end `pipeline` lease held across fetch -> process -> synthesize with stage
 *   `onTimeout` propagating `markTerminating("pipeline", token)`
 * - Bounded stdout/stderr capture (1 MiB cap per stream)
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  OperationCoordinator,
  clampInt,
  type OperationId,
} from "@hypedelta/core";

export interface CliResult {
  success: boolean;
  output: string;
  error?: string;
  exitCode: number | null;
  conflict?: boolean;
}

export interface PipelineStepSummary {
  success: boolean;
  output?: string;
  error?: string;
}

export interface PipelineRunResult {
  success: boolean;
  conflict?: boolean;
  failedStage?: "fetch" | "process" | "synthesize";
  message: string;
  results: {
    fetch?: PipelineStepSummary;
    process?: PipelineStepSummary;
    synthesize?: PipelineStepSummary;
  };
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess;

const MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MiB cap per stream
const DEFAULT_KILL_GRACE_MS = 5000;

// Shared single-process operation lock owner
export const operationCoordinator = new OperationCoordinator();

function appendBounded(current: string, chunk: string): string {
  if (current.length >= MAX_OUTPUT_BYTES) return current;
  const remaining = MAX_OUTPUT_BYTES - current.length;
  if (chunk.length <= remaining) return current + chunk;
  return `${current}${chunk.slice(0, remaining)}\n...[output truncated]`;
}

function resolveTsxCommand(projectRoot: string): string {
  const binName = process.platform === "win32" ? "tsx.cmd" : "tsx";
  const localBin = path.join(projectRoot, "node_modules", ".bin", binName);
  if (existsSync(localBin)) {
    return localBin;
  }
  return binName;
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Process group may not exist (e.g. already exited or non-detached test double); fall back
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process may already have exited
  }
}

/**
 * Execute a CLI command under generation-fenced coordination.
 */
export async function runCliCommand(
  command: string,
  args: string[],
  options: {
    timeout?: number;
    operationId?: OperationId;
    skipLock?: boolean;
    killGraceMs?: number;
    onTimeout?: () => void;
    spawnFn?: SpawnFn;
    coordinator?: OperationCoordinator;
  } = {}
): Promise<CliResult> {
  const {
    timeout = 300000,
    operationId,
    skipLock = false,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    onTimeout,
    spawnFn = spawn,
    coordinator = operationCoordinator,
  } = options;

  let leaseToken: number | null = null;
  if (operationId && !skipLock) {
    const acquired = coordinator.tryAcquire(operationId);
    if (!acquired.acquired) {
      return {
        success: false,
        conflict: true,
        output: "",
        error: `Operation '${operationId}' blocked by active operation(s): ${acquired.conflicting.join(", ")}`,
        exitCode: null,
      };
    }
    leaseToken = acquired.lease.token;
  }

  const releaseLease = () => {
    if (operationId && leaseToken !== null) {
      coordinator.release(operationId, leaseToken);
    }
  };

  return new Promise((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: CliResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const projectRoot = path.resolve(process.cwd(), "../..");
    const tsxBin = resolveTsxCommand(projectRoot);
    const fullArgs = ["src/cli.ts", command, ...args];

    console.log(`[CLI Runner] Executing: ${tsxBin} ${fullArgs.join(" ")} in ${projectRoot}`);

    let child: ChildProcess;
    try {
      child = spawnFn(tsxBin, fullArgs, {
        cwd: projectRoot,
        detached: process.platform !== "win32",
        env: {
          ...process.env,
          NODE_ENV: "production",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      releaseLease();
      finish({
        success: false,
        output: "",
        error: `Failed to start process: ${err instanceof Error ? err.message : String(err)}`,
        exitCode: null,
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let sigkillEscalated = false;

    child.stdout?.on("data", (data: Buffer | string) => {
      stdout = appendBounded(stdout, data.toString());
    });

    child.stderr?.on("data", (data: Buffer | string) => {
      stderr = appendBounded(stderr, data.toString());
    });

    const timeoutId = setTimeout(() => {
      timedOut = true;
      // Transition lease to `terminating` instead of deleting early; this keeps
      // conflicting operations blocked until the child actually exits (`close`).
      if (operationId && leaseToken !== null) {
        coordinator.markTerminating(operationId, leaseToken);
      }
      onTimeout?.();

      signalProcessTree(child, "SIGTERM");

      killTimer = setTimeout(() => {
        sigkillEscalated = true;
        // Escalate SIGKILL to the entire process group; lease stays held until OS `close`!
        signalProcessTree(child, "SIGKILL");
      }, killGraceMs);
    }, timeout);

    child.on("close", (code) => {
      clearTimeout(timeoutId);
      if (killTimer) clearTimeout(killTimer);
      // Close-gated generation-fenced release: ONLY release once OS process exit is confirmed.
      releaseLease();

      if (timedOut) {
        finish({
          success: false,
          output: stdout,
          error: sigkillEscalated
            ? `Operation timed out after ${timeout / 1000} seconds (killed)`
            : `Operation timed out after ${timeout / 1000} seconds`,
          exitCode: code,
        });
        return;
      }

      finish({
        success: code === 0,
        output: stdout,
        error: code !== 0 ? stderr || `Process exited with code ${code}` : undefined,
        exitCode: code,
      });
    });

    child.on("error", (err) => {
      clearTimeout(timeoutId);
      if (killTimer) clearTimeout(killTimer);
      releaseLease();

      finish({
        success: false,
        output: stdout,
        error: `Failed to start process: ${err.message}`,
        exitCode: null,
      });
    });
  });
}

export interface StageCliOptions {
  skipLock?: boolean;
  timeout?: number;
  killGraceMs?: number;
  onTimeout?: () => void;
  spawnFn?: SpawnFn;
  coordinator?: OperationCoordinator;
}

/**
 * Run the fetch command
 */
export async function runFetch(
  days: number = 1,
  opts: StageCliOptions = {}
): Promise<CliResult> {
  const safeDays = clampInt(days, 1, 1, 30);
  return runCliCommand("fetch", ["--days", safeDays.toString()], {
    operationId: "fetch",
    timeout: 600000, // 10 minutes
    ...opts,
  });
}

/**
 * Run the process command
 */
export async function runProcess(
  limit: number = 50,
  opts: StageCliOptions = {}
): Promise<CliResult> {
  const safeLimit = clampInt(limit, 50, 1, 500);
  return runCliCommand("process", ["--limit", safeLimit.toString()], {
    operationId: "process",
    timeout: 1800000, // 30 minutes
    ...opts,
  });
}

/**
 * Run the synthesize command
 */
export async function runSynthesize(
  days: number = 7,
  opts: StageCliOptions = {}
): Promise<CliResult> {
  const safeDays = clampInt(days, 7, 1, 90);
  return runCliCommand("synthesize", ["--days", safeDays.toString()], {
    operationId: "synthesize",
    timeout: 600000, // 10 minutes
    ...opts,
  });
}

/**
 * Run the full pipeline (fetch -> process -> synthesize) under ONE exclusive
 * `pipeline` lease held continuously across all three stages (zero lock gap).
 * Stage timeouts propagate `markTerminating("pipeline", token)` and hold the
 * lease until the timed-out stage child exits.
 */
export async function runPipeline(
  days: number = 7,
  limit: number = 100,
  opts: {
    spawnFn?: SpawnFn;
    coordinator?: OperationCoordinator;
    stageTimeoutMs?: number;
    killGraceMs?: number;
  } = {}
): Promise<PipelineRunResult> {
  const coordinator = opts.coordinator ?? operationCoordinator;
  const acquired = coordinator.tryAcquire("pipeline");
  if (!acquired.acquired) {
    return {
      success: false,
      conflict: true,
      message: `Operations already running: ${acquired.conflicting.join(", ")}`,
      results: {},
    };
  }

  const safeDays = clampInt(days, 7, 1, 30);
  const safeLimit = clampInt(limit, 100, 1, 500);
  const results: PipelineRunResult["results"] = {};
  const sharedStageOpts: StageCliOptions = {
    skipLock: true,
    spawnFn: opts.spawnFn,
    coordinator,
    ...(opts.stageTimeoutMs !== undefined ? { timeout: opts.stageTimeoutMs } : {}),
    ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
    onTimeout: () => {
      coordinator.markTerminating("pipeline", acquired.lease.token);
    },
  };

  try {
    console.log("[Pipeline] Starting fetch...");
    const fetchResult = await runFetch(safeDays, sharedStageOpts);
    results.fetch = {
      success: fetchResult.success,
      output: fetchResult.output,
      error: fetchResult.error,
    };
    if (!fetchResult.success) {
      return {
        success: false,
        failedStage: "fetch",
        message: "Pipeline failed at fetch stage",
        results,
      };
    }

    console.log("[Pipeline] Starting process...");
    const processResult = await runProcess(safeLimit, sharedStageOpts);
    results.process = {
      success: processResult.success,
      output: processResult.output,
      error: processResult.error,
    };
    if (!processResult.success) {
      return {
        success: false,
        failedStage: "process",
        message: "Pipeline failed at process stage",
        results,
      };
    }

    console.log("[Pipeline] Starting synthesize...");
    const synthesizeResult = await runSynthesize(safeDays, sharedStageOpts);
    results.synthesize = {
      success: synthesizeResult.success,
      output: synthesizeResult.output,
      error: synthesizeResult.error,
    };
    if (!synthesizeResult.success) {
      return {
        success: false,
        failedStage: "synthesize",
        message: "Pipeline failed at synthesize stage",
        results,
      };
    }

    return {
      success: true,
      message: `Full pipeline completed successfully (${safeDays} days, limit: ${safeLimit})`,
      results,
    };
  } finally {
    coordinator.release("pipeline", acquired.lease.token);
  }
}

export function isOperationRunning(operationId: OperationId): boolean {
  return operationCoordinator.isRunning(operationId);
}

export function isOperationBlocked(operationId: OperationId): boolean {
  return operationCoordinator.isBlocked(operationId);
}

export function getRunningOperations(): OperationId[] {
  return operationCoordinator.getRunningOperations();
}
