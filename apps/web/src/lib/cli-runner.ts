/**
 * CLI Runner utility for executing HypeDelta CLI commands from the web frontend.
 *
 * Hardened with:
 * - Atomic synchronous `OperationCoordinator` locking (eliminates TOCTOU)
 * - Generation-fenced release (stale close from a timed-out child can never
 *   clobber a newer operation's lock)
 * - `terminating` state + SIGTERM -> SIGKILL escalation (eliminates zombie overlap)
 * - End-to-end `pipeline` lease held across fetch -> process -> synthesize
 * - Bounded stdout/stderr capture (1 MiB cap per stream)
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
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
    spawnFn?: SpawnFn;
    coordinator?: OperationCoordinator;
  } = {}
): Promise<CliResult> {
  const {
    timeout = 300000,
    operationId,
    skipLock = false,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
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
    const fullArgs = ["src/cli.ts", command, ...args];

    console.log(`[CLI Runner] Executing: tsx ${fullArgs.join(" ")} in ${projectRoot}`);

    let child: ChildProcess;
    try {
      child = spawnFn("npx", ["tsx", ...fullArgs], {
        cwd: projectRoot,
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

    child.stdout?.on("data", (data: Buffer | string) => {
      stdout = appendBounded(stdout, data.toString());
    });

    child.stderr?.on("data", (data: Buffer | string) => {
      stderr = appendBounded(stderr, data.toString());
    });

    const timeoutId = setTimeout(() => {
      timedOut = true;
      // Transition lease to `terminating` instead of deleting early; this keeps
      // conflicting operations blocked until the child actually exits.
      if (operationId && leaseToken !== null) {
        coordinator.markTerminating(operationId, leaseToken);
      }

      try {
        child.kill("SIGTERM");
      } catch {
        // Process may already have exited
      }

      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore if already exited
        }
        // Fallback release only after SIGKILL escalation has fired
        releaseLease();
        finish({
          success: false,
          output: stdout,
          error: `Operation timed out after ${timeout / 1000} seconds (killed)`,
          exitCode: null,
        });
      }, killGraceMs);
    }, timeout);

    child.on("close", (code) => {
      clearTimeout(timeoutId);
      if (killTimer) clearTimeout(killTimer);
      // Generation-fenced release: safe even if a timeout fallback already released
      releaseLease();

      if (timedOut) {
        finish({
          success: false,
          output: stdout,
          error: `Operation timed out after ${timeout / 1000} seconds`,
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

/**
 * Run the fetch command
 */
export async function runFetch(
  days: number = 1,
  opts: { skipLock?: boolean; spawnFn?: SpawnFn; coordinator?: OperationCoordinator } = {}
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
  opts: { skipLock?: boolean; spawnFn?: SpawnFn; coordinator?: OperationCoordinator } = {}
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
  opts: { skipLock?: boolean; spawnFn?: SpawnFn; coordinator?: OperationCoordinator } = {}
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
 */
export async function runPipeline(
  days: number = 7,
  limit: number = 100,
  opts: { spawnFn?: SpawnFn; coordinator?: OperationCoordinator } = {}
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

  try {
    console.log("[Pipeline] Starting fetch...");
    const fetchResult = await runFetch(safeDays, {
      skipLock: true,
      spawnFn: opts.spawnFn,
      coordinator,
    });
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
    const processResult = await runProcess(safeLimit, {
      skipLock: true,
      spawnFn: opts.spawnFn,
      coordinator,
    });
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
    const synthesizeResult = await runSynthesize(safeDays, {
      skipLock: true,
      spawnFn: opts.spawnFn,
      coordinator,
    });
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
