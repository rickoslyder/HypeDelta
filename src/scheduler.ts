#!/usr/bin/env node
/**
 * AI Intelligence Scheduler
 *
 * Runs the fetch → process → synthesize pipeline on a schedule.
 * Can be run as a background service or via cron.
 *
 * Import is side-effect free: the worker only starts when this file is the
 * process entrypoint (see isMainModule guard at bottom).
 *
 * Hardened with:
 * - Single shared PostgreSQL pool (released cleanly on stop)
 * - Heartbeat lifecycle & fail-closed DB bootstrap + versioned migrations
 * - Truthful pipeline_runs observability receipts & sanitized generic error logging
 * - Per-provider fetch concurrency (`activeFetchTypes`) + staggered initial offsets
 *   (prevents harmonic interval starvation across twitter/substack/youtube/blog/podcast)
 * - OperationCoordinator single-flight + conflict guards + serialized wait queue
 *   for daily synthesis / weekly digest (prevents dropping runs during active processing)
 * - Optional PostgreSQL session advisory locks (`withAdvisoryLock`) when backed by a DB pool
 *   so cross-container worker + CLI `process`/`synthesize` runs serialize cleanly
 * - Unprocessed-only batch ingestion (`getUnprocessed`, preventing duplicate claims)
 * - Full timer tracking (all setTimeout & setInterval handles + lock waiters cleared on stop)
 */

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { AIIntelOrchestrator, type BatchContentItem, type OrchestratorConfig } from './index';
import { AIIntelFetcher } from './fetcher';
import {
  SourceStore,
  ContentStore,
  initializeDatabase,
  createDatabasePool,
  withAdvisoryLock,
  type PoolType,
} from './storage';
import {
  OperationCoordinator,
  operationsConflict,
  type OperationId,
} from './core/operation-coordinator';
import { computeNextWeeklyRun, getIsoWeekNumber } from './core/pipeline-core';
import {
  startHeartbeat,
  type HeartbeatHandle,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
} from './worker-heartbeat';
import { classifyPipelineError, sanitizeJsonbPayload } from './pipeline-error';
import {
  PipelineRunStore,
  SourceFetchAttemptStore,
  type PipelineRunRecordInput,
  type SourceFetchAttemptInput,
} from './pipeline-ledger';
import { createProductionModelRuntime, productionModelEnv } from './model-runtime';

// ============================================================================
// CONFIGURATION
// ============================================================================

const DEFAULT_LOOKBACK_DAYS = 30;
const DEFAULT_BATCH_LIMIT = 50;
const MAX_BATCH_LIMIT = 500;
const MAX_LOOKBACK_DAYS = 365;
/** Bound only ledger record/close — task fn execution stays unbounded. */
export const DEFAULT_LEDGER_RECORD_TIMEOUT_MS = 5_000;

export interface ProcessingConfig {
  lookbackDays: number;
  batchLimit: number;
}

/**
 * Conservative validated env configuration for processing selection.
 * Malformed / zero / negative values fall back to defaults; excessive values clamp.
 */
export function resolveProcessingConfig(
  env: NodeJS.ProcessEnv = process.env
): ProcessingConfig {
  const lookbackDays = parseBoundedInt(
    env.PROCESS_LOOKBACK_DAYS,
    DEFAULT_LOOKBACK_DAYS,
    1,
    MAX_LOOKBACK_DAYS
  );
  const batchLimit = parseBoundedInt(
    env.PROCESS_BATCH_LIMIT,
    DEFAULT_BATCH_LIMIT,
    1,
    MAX_BATCH_LIMIT
  );
  return { lookbackDays, batchLimit };
}

/**
 * Initial fetch/process on start.
 * Absent env → legacy default (run initial cycle).
 * Exactly "false" → skip both initial fetch and initial process.
 */
export function shouldRunInitialCycle(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.WORKER_RUN_INITIAL_CYCLE !== 'false';
}

/**
 * Next future Sunday 09:00 local. Same calendar Sunday only when `now` is
 * strictly before 09:00; at or after 09:00 on Sunday, returns seven days later.
 */
export function nextSundayDigestAt(now: Date = new Date()): Date {
  return computeNextWeeklyRun(now, 0, 9).nextRunAt;
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (i < min) return fallback;
  if (i > max) return max;
  return i;
}

export function loadSchedulerConfig(): OrchestratorConfig {
  return {
    projectDir: process.env.PROJECT_DIR || process.cwd(),
    dbUrl: process.env.DATABASE_URL || 'postgresql://localhost/ai_intel',
    embeddingProvider: (process.env.EMBEDDING_PROVIDER || 'ollama') as 'ollama' | 'openai' | 'voyage',
    useSkills: process.env.USE_SKILLS !== 'false',
  };
}

// Schedule configuration (in milliseconds)
export const SCHEDULES = {
  // High-frequency sources (Twitter) - every 4 hours
  twitter: 4 * 60 * 60 * 1000,

  // Medium-frequency (Substacks, YouTube) - every 6 hours
  substacks: 6 * 60 * 60 * 1000,
  youtube: 6 * 60 * 60 * 1000,

  // Low-frequency (Blogs, Podcasts) - every 12 hours
  blogs: 12 * 60 * 60 * 1000,
  podcasts: 12 * 60 * 60 * 1000,

  // Processing - every 2 hours
  processing: 2 * 60 * 60 * 1000,

  // Synthesis - daily at midnight
  synthesis: 24 * 60 * 60 * 1000,

  // Weekly digest - every Sunday
  weeklyDigest: 7 * 24 * 60 * 60 * 1000,
} as const;

export interface ScheduleConfig {
  readonly twitter: number;
  readonly substacks: number;
  readonly youtube: number;
  readonly blogs: number;
  readonly podcasts: number;
  readonly processing: number;
  readonly synthesis: number;
  readonly weeklyDigest: number;
}

type DeferredOpKind = 'synthesis' | 'weekly-digest';

interface LockWaiter {
  readonly kind: DeferredOpKind;
  wake: () => void;
  cancel: () => void;
}

const DEFAULT_SYNTHESIS_WAIT_TIMEOUT_MS = 30 * 60 * 1000;

// Distinct phase fractions per provider so harmonic intervals (4h/6h/12h) never
// fire simultaneously while still executing within each provider's first interval.
const FETCH_STAGGER_FRACTIONS: Readonly<Record<string, number>> = {
  twitter: 0,
  substack: 0.03,
  youtube: 0.07,
  blog: 0.05,
  podcast: 0.09,
};

type OrchestratorLike = Pick<AIIntelOrchestrator, 'initialize' | 'processBatch' | 'runSynthesis'> & {
  close?: () => Promise<void>;
};
type FetcherLike = Pick<AIIntelFetcher, 'fetchSources'> & {
  close?: () => Promise<void>;
};
type SourceStoreLike = Pick<SourceStore, 'getDueForFetch' | 'getByType'>;
type ContentStoreLike = Pick<ContentStore, 'getUnprocessed'>;

export interface SchedulerDeps {
  orchestrator?: OrchestratorLike;
  fetcher?: FetcherLike;
  sourceStore?: SourceStoreLike;
  contentStore?: ContentStoreLike;
  coordinator?: OperationCoordinator;
  schedules?: ScheduleConfig;
  synthesisWaitTimeoutMs?: number;
  registerSignals?: boolean;
  /** When false (default for constructed instances in tests), start() is not auto-invoked. */
  autoStart?: boolean;
  processingConfig?: ProcessingConfig;
  setIntervalFn?: typeof setInterval;
  setTimeoutFn?: typeof setTimeout;
  clearIntervalFn?: typeof clearInterval;
  clearTimeoutFn?: typeof clearTimeout;
  /** Override heartbeat file path (tests / non-container runs). */
  heartbeatPath?: string;
  /** Override heartbeat refresh interval. */
  heartbeatIntervalMs?: number;
  /** Override initial-cycle decision (defaults to shouldRunInitialCycle()). */
  runInitialCycle?: boolean;
  /**
   * Injected pipeline_runs writer. Never constructed in the class constructor
   * (avoids a real pg Pool in unit tests). Production entrypoint injects one.
   */
  pipelineRunStore?: {
    record(input: PipelineRunRecordInput): Promise<unknown>;
    close?: () => Promise<void>;
  };
  /**
   * Injected source_fetch_attempts writer. Production entrypoint constructs one
   * and passes it into the default fetcher. Never constructed in this class.
   */
  sourceFetchAttemptStore?: {
    record(input: SourceFetchAttemptInput): Promise<number>;
    close?: () => Promise<void>;
  };
  /**
   * Injected model_attempts writer. Production entrypoint constructs one
   * PostgresModelAttemptStore and injects it here and into the orchestrator.
   */
  modelAttemptStore?: {
    record?(input: unknown): Promise<number>;
    close?: () => Promise<void>;
  };
  /** Bound for pipelineRunStore.record and optional store.close (task fn stays unbounded). */
  ledgerTimeoutMs?: number;
  /** Injected process exit (tests); production entrypoint defaults to process.exit. */
  exitFn?: (code?: number) => void;
  /** Injected clock for receipts / duration_ms / scheduling. */
  now?: () => Date;
  /** Override weekly-digest write directory (tests inject a temp path). */
  digestDir?: string;
}

export interface SchedulerTaskResult {
  ok: boolean;
  counts: Record<string, unknown>;
  error?: unknown;
}

function isSchedulerTaskResult(value: unknown): value is SchedulerTaskResult {
  if (value == null || typeof value !== 'object') return false;
  const rec = value as { ok?: unknown; counts?: unknown };
  return typeof rec.ok === 'boolean' && rec.counts != null && typeof rec.counts === 'object';
}

type FetchFailureLike = { source?: unknown; errorClass?: string };

type FetchResultLike = {
  successful: unknown[];
  failed: FetchFailureLike[];
  summary?: {
    successEmpty: number;
    successItems: number;
    failed: number;
    persistedRows: number;
    failuresByClass: Partial<Record<string, number>>;
    skippedCircuit: number;
  };
};

function representativeClassifiedError(errorClass: string | undefined): unknown {
  switch (errorClass) {
    case 'dns':
      return { code: 'ENOTFOUND' };
    case 'timeout':
      return { code: 'ETIMEDOUT' };
    case 'rate_limit':
      return { status: 429 };
    case 'auth':
      return { status: 401 };
    case 'http_4xx':
      return { status: 400 };
    case 'http_5xx':
      return { status: 500 };
    case 'parse':
      return { name: 'SyntaxError', message: 'invalid json' };
    case 'database':
      return { message: 'database' };
    case 'provider':
      return { message: 'provider' };
    case 'internal':
      return new Error('internal');
    default:
      return { message: errorClass || 'unknown' };
  }
}

function toFetchTaskResult(results: FetchResultLike): SchedulerTaskResult {
  const fetched = results.successful.length;
  const failed = results.failed.length;
  const summary = results.summary;
  const counts: Record<string, unknown> = {
    fetched,
    failed,
    persistedRows: summary?.persistedRows ?? 0,
    successEmpty: summary?.successEmpty ?? 0,
    successItems: summary?.successItems ?? 0,
    skippedCircuit: summary?.skippedCircuit ?? 0,
    failuresByClass: summary?.failuresByClass ?? {},
  };
  const ok = failed === 0 || fetched > 0;
  return {
    ok,
    counts,
    error: ok ? undefined : representativeClassifiedError(results.failed[0]?.errorClass),
  };
}

function isOrchestratorConfig(value: unknown): value is OrchestratorConfig {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { dbUrl?: unknown }).dbUrl === 'string' &&
    typeof (value as { projectDir?: unknown }).projectDir === 'string'
  );
}

// ============================================================================
// SCHEDULER CLASS
// ============================================================================

export class AIIntelScheduler {
  private readonly config: OrchestratorConfig;
  private readonly pool: PoolType | null;
  private readonly ownsPool: boolean;
  private orchestrator: OrchestratorLike;
  private fetcher: FetcherLike;
  private sourceStore: SourceStoreLike;
  private contentStore: ContentStoreLike;
  private readonly coordinator: OperationCoordinator;
  private readonly activeFetchTypes = new Set<string>();
  private timers: Map<string, NodeJS.Timeout> = new Map();
  private readonly timeoutKeys = new Set<string>();
  private readonly lockWaiters: LockWaiter[] = [];
  private readonly queuedDeferredKinds = new Set<DeferredOpKind>();
  private readonly waitTimers = new Set<NodeJS.Timeout>();
  private running: boolean = false;
  private inFlight: Set<string> = new Set();
  private processingConfig: ProcessingConfig;
  private readonly schedules: ScheduleConfig;
  private readonly synthesisWaitTimeoutMs: number;
  private readonly registerSignals: boolean;
  private setIntervalFn: typeof setInterval;
  private setTimeoutFn: typeof setTimeout;
  private clearIntervalFn: typeof clearInterval;
  private clearTimeoutFn: typeof clearTimeout;
  private heartbeatPath?: string;
  private heartbeatIntervalMs: number;
  private runInitialCycle: boolean;
  private heartbeat: HeartbeatHandle | null = null;
  private pipelineRunStore?: {
    record(input: PipelineRunRecordInput): Promise<unknown>;
    close?: () => Promise<void>;
  };
  private sourceFetchAttemptStore?: {
    record(input: SourceFetchAttemptInput): Promise<number>;
    close?: () => Promise<void>;
  };
  private modelAttemptStore?: {
    record?(input: unknown): Promise<number>;
    close?: () => Promise<void>;
  };
  private ledgerTimeoutMs: number;
  private exitFn?: (code?: number) => void;
  private stopPromise: Promise<void> | null = null;
  private now: () => Date;
  private digestDir: string;

  constructor(deps?: SchedulerDeps);
  constructor(config: OrchestratorConfig, deps?: SchedulerDeps);
  constructor(
    configOrDeps?: OrchestratorConfig | SchedulerDeps,
    maybeDeps?: SchedulerDeps
  ) {
    let config: OrchestratorConfig;
    let deps: SchedulerDeps;
    if (isOrchestratorConfig(configOrDeps)) {
      config = configOrDeps;
      deps = maybeDeps ?? {};
    } else {
      config = loadSchedulerConfig();
      deps = configOrDeps ?? {};
    }

    this.config = config;
    const needsPool =
      !deps.orchestrator || !deps.fetcher || !deps.sourceStore || !deps.contentStore;
    if (needsPool) {
      if (config.pool) {
        this.pool = config.pool;
        this.ownsPool = false;
      } else {
        this.pool = createDatabasePool(config.dbUrl);
        this.ownsPool = true;
      }
    } else {
      this.pool = config.pool ?? null;
      this.ownsPool = false;
    }

    const poolConfig = this.pool ? { ...config, pool: this.pool } : config;
    this.orchestrator = deps.orchestrator ?? new AIIntelOrchestrator(poolConfig);
    this.fetcher =
      deps.fetcher ??
      new AIIntelFetcher({
        dbUrl: config.dbUrl,
        pool: this.pool ?? undefined,
        sourceFetchAttemptStore: deps.sourceFetchAttemptStore,
      });
    this.sourceStore = deps.sourceStore ?? new SourceStore(this.pool ?? config.dbUrl);
    this.contentStore = deps.contentStore ?? new ContentStore(this.pool ?? config.dbUrl);
    this.coordinator = deps.coordinator ?? new OperationCoordinator();
    this.processingConfig = deps.processingConfig ?? resolveProcessingConfig();
    this.schedules = deps.schedules ?? SCHEDULES;
    this.synthesisWaitTimeoutMs = deps.synthesisWaitTimeoutMs ?? DEFAULT_SYNTHESIS_WAIT_TIMEOUT_MS;
    this.registerSignals = deps.registerSignals ?? false;
    this.setIntervalFn = deps.setIntervalFn ?? setInterval;
    this.setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
    this.clearIntervalFn = deps.clearIntervalFn ?? clearInterval;
    this.clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
    this.heartbeatPath = deps.heartbeatPath;
    this.heartbeatIntervalMs = deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.runInitialCycle = deps.runInitialCycle ?? shouldRunInitialCycle();
    this.pipelineRunStore = deps.pipelineRunStore;
    this.sourceFetchAttemptStore = deps.sourceFetchAttemptStore;
    this.modelAttemptStore = deps.modelAttemptStore;
    this.ledgerTimeoutMs = deps.ledgerTimeoutMs ?? DEFAULT_LEDGER_RECORD_TIMEOUT_MS;
    this.exitFn =
      deps.exitFn ??
      (this.registerSignals
        ? (code?: number) => {
            process.exit(code ?? 0);
          }
        : undefined);
    this.now = deps.now ?? (() => new Date());
    this.digestDir = deps.digestDir ?? 'data/digests';
  }

  async start(): Promise<void> {
    if (this.running) return;
    console.log('🚀 AI Intelligence Scheduler starting...');

    const startedAt = this.now();
    // Immediate starting heartbeat before any initial work (incl. initialize / fetch).
    this.heartbeat = startHeartbeat({
      path: this.heartbeatPath,
      intervalMs: this.heartbeatIntervalMs,
      setIntervalFn: this.setIntervalFn,
      clearIntervalFn: this.clearIntervalFn,
      now: this.now,
    });

    try {
      // Bootstrap + versioned migrations before any store query.
      await initializeDatabase(this.config.dbUrl);

      // Initialize orchestrator (creates skills/agents)
      await this.orchestrator.initialize();
    } catch (err) {
      this.heartbeat.markFailed(classifyPipelineError(err));
      await this.recordPipelineRun({
        taskName: 'startup',
        startedAt,
        finishedAt: this.now(),
        ok: false,
        error: err,
      });
      throw err;
    }

    this.heartbeat.markRunning();
    this.running = true;

    // Schedule all recurring tasks with staggered per-provider offsets
    this.scheduleFetch('twitter', this.schedules.twitter, FETCH_STAGGER_FRACTIONS.twitter);
    this.scheduleFetch('substack', this.schedules.substacks, FETCH_STAGGER_FRACTIONS.substack);
    this.scheduleFetch('youtube', this.schedules.youtube, FETCH_STAGGER_FRACTIONS.youtube);
    this.scheduleFetch('blog', this.schedules.blogs, FETCH_STAGGER_FRACTIONS.blog);
    this.scheduleFetch('podcast', this.schedules.podcasts, FETCH_STAGGER_FRACTIONS.podcast);
    this.scheduleProcessing();
    this.scheduleSynthesis();
    this.scheduleWeeklyDigest();

    if (this.runInitialCycle) {
      // Run initial fetch and process (errors isolated — keep worker alive)
      console.log('📥 Running initial fetch cycle...');
      await this.runTask('fetch-all', () => this.runAllFetches());

      console.log('⚙️  Running initial processing...');
      await this.runTask('processing', () => this.runProcessing());
    } else {
      console.log('Skipping initial fetch/process (WORKER_RUN_INITIAL_CYCLE=false)');
    }

    console.log('✅ Scheduler running. Press Ctrl+C to stop.');

    if (this.registerSignals) {
      const handleShutdown = () => {
        void this.stop();
      };
      process.once('SIGINT', handleShutdown);
      process.once('SIGTERM', handleShutdown);
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.stopOnce();
    return this.stopPromise;
  }

  private async stopOnce(): Promise<void> {
    console.log('\n🛑 Stopping scheduler...');
    this.running = false;

    if (this.heartbeat) {
      this.heartbeat.stop();
      this.heartbeat = null;
    }

    for (const [name, timer] of this.timers) {
      if (this.timeoutKeys.has(name) || name.endsWith('-initial') || name.includes('timeout')) {
        this.clearTimeoutFn(timer);
      } else {
        this.clearIntervalFn(timer);
      }
      console.log(`  ⏹  Stopped: ${name}`);
    }
    this.timers.clear();
    this.timeoutKeys.clear();

    for (const timer of this.waitTimers) {
      this.clearTimeoutFn(timer);
    }
    this.waitTimers.clear();

    const pendingWaiters = this.lockWaiters.splice(0, this.lockWaiters.length);
    for (const waiter of pendingWaiters) {
      waiter.cancel();
    }
    this.queuedDeferredKinds.clear();

    await Promise.all([
      this.safeCloseStore(this.pipelineRunStore),
      this.safeCloseStore(this.sourceFetchAttemptStore),
      this.safeCloseStore(this.modelAttemptStore),
      this.ownsPool && this.pool ? this.safeCloseStore({ close: () => this.pool!.end() }) : Promise.resolve(),
    ]);

    if (this.exitFn) {
      this.exitFn(0);
    }
  }

  private async safeCloseStore(store?: { close?: () => Promise<void> }): Promise<void> {
    if (store && typeof store.close === 'function') {
      try {
        // Bound wait only — does not cancel the underlying close/PG promise.
        await this.withLedgerTimeout(store.close());
      } catch {
        console.error('Scheduler store close failed');
      }
    }
  }

  // ============================================================================
  // TASK GUARD — overlap skip + generic error isolation
  // ============================================================================

  /**
   * Run a named scheduled task with single-flight protection and bounded errors.
   * A second tick while the same name is in flight is skipped (not queued).
   * Failures log a generic message (no env/prompt/content/token leakage) and
   * do not kill the worker. Every executed run records exactly one pipeline_runs
   * receipt and emits one bounded completion JSON line.
   */
  async runTask(
    name: string,
    fn: () => Promise<SchedulerTaskResult | Record<string, unknown> | void | null>,
  ): Promise<void> {
    if (this.inFlight.has(name)) {
      console.log(`  ⏭  Skipping ${name}: previous run still in flight`);
      return;
    }

    this.inFlight.add(name);
    const startedAt = this.now();
    let ok = true;
    let error: unknown;
    let counts: Record<string, unknown> = {};
    try {
      const result = await fn();
      if (isSchedulerTaskResult(result)) {
        ok = result.ok;
        counts = result.counts;
        error = result.error;
      } else if (result && typeof result === 'object') {
        counts = result;
      }
      if (ok) {
        this.heartbeat?.recordSuccess(name);
      } else {
        this.heartbeat?.recordFailure(name, classifyPipelineError(error));
        console.error(`Scheduler task failed: ${name}`);
      }
    } catch (err) {
      ok = false;
      error = err;
      this.heartbeat?.recordFailure(name, classifyPipelineError(err));
      // Generic bounded error — never echo raw exception text (may contain
      // secrets, prompts, content bodies, DB URLs, tokens).
      console.error(`Scheduler task failed: ${name}`);
    } finally {
      this.inFlight.delete(name);
    }
    const finishedAt = this.now();
    this.emitCompletionLine(name, ok, error, startedAt, finishedAt, counts);
    await this.recordPipelineRun({
      taskName: name,
      startedAt,
      finishedAt,
      ok,
      error: ok ? undefined : error,
      counts,
    });
  }

  /**
   * Bound wait for ledger record/close. Does not cancel the underlying
   * Postgres promise; late settle is ignored after timeout. Timeout handles
   * are not added to `this.timers`.
   */
  private withLedgerTimeout<T>(promise: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = this.setTimeoutFn(() => {
        reject(new Error('ledger timeout'));
      }, this.ledgerTimeoutMs);
      promise.then(
        (value) => {
          this.clearTimeoutFn(timer);
          resolve(value);
        },
        (err: unknown) => {
          this.clearTimeoutFn(timer);
          reject(err);
        },
      );
    });
  }

  private async recordPipelineRun(input: PipelineRunRecordInput): Promise<void> {
    if (!this.pipelineRunStore) return;
    try {
      await this.withLedgerTimeout(this.pipelineRunStore.record(input));
    } catch {
      console.error('Scheduler ledger write failed');
    }
  }

  private emitCompletionLine(
    task: string,
    ok: boolean,
    error: unknown,
    startedAt: Date,
    finishedAt: Date,
    counts: Record<string, unknown>,
  ): void {
    const payload = {
      task,
      ok,
      error_class: ok ? null : classifyPipelineError(error),
      duration_ms: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
      counts: sanitizeJsonbPayload(counts),
    };
    console.log(JSON.stringify(payload));
  }

  // ============================================================================
  // SCHEDULED TASKS
  // ============================================================================

  private scheduleFetch(sourceType: string, interval: number, offsetFraction = 0): void {
    const triggerFetch = () => {
      if (!this.running) return;
      void this.runTask(`fetch-${sourceType}`, () => this.runFetch(sourceType));
    };

    const offsetMs =
      offsetFraction > 0 && interval > 1
        ? Math.min(Math.floor(interval * offsetFraction), interval - 1)
        : 0;

    if (offsetMs > 0) {
      const firstDelay = Math.max(1, interval - offsetMs);
      const initialKey = `fetch-${sourceType}-initial`;
      const initialTimer = this.setTimeoutFn(() => {
        this.timers.delete(initialKey);
        this.timeoutKeys.delete(initialKey);
        if (!this.running) return;

        triggerFetch();

        const recurringTimer = this.setIntervalFn(triggerFetch, interval);
        this.timers.set(`fetch-${sourceType}`, recurringTimer);
      }, firstDelay);

      this.timers.set(initialKey, initialTimer);
      this.timeoutKeys.add(initialKey);
      console.log(
        `  📅 Scheduled: ${sourceType} fetch every ${interval / 1000 / 60} minutes (first in ${(firstDelay / 1000 / 60).toFixed(1)} min)`
      );
      return;
    }

    const timer = this.setIntervalFn(triggerFetch, interval);
    this.timers.set(`fetch-${sourceType}`, timer);
    console.log(`  📅 Scheduled: ${sourceType} fetch every ${interval / 1000 / 60} minutes`);
  }

  private scheduleProcessing(): void {
    const timer = this.setIntervalFn(() => {
      if (!this.running) return;
      void this.runTask('processing', () => this.runProcessing());
    }, this.schedules.processing);

    this.timers.set('processing', timer);
    console.log(`  📅 Scheduled: processing every ${this.schedules.processing / 1000 / 60} minutes`);
  }

  private scheduleSynthesis(): void {
    const timer = this.setIntervalFn(() => {
      if (!this.running) return;
      void this.runTask('synthesis', () => this.runSynthesis());
    }, this.schedules.synthesis);

    this.timers.set('synthesis', timer);
    console.log(
      `  📅 Scheduled: synthesis every ${this.schedules.synthesis / 1000 / 60 / 60} hours`
    );
  }

  private scheduleWeeklyDigest(): void {
    const now = this.now();
    const nextSunday = nextSundayDigestAt(now);
    const msUntilNextSunday = Math.max(1, nextSunday.getTime() - now.getTime());

    // Retain the initial timeout handle so stop() can clear it before first fire.
    const initialTimeout = this.setTimeoutFn(() => {
      // Drop the one-shot handle once it has fired.
      this.timers.delete('weekly-digest-initial');
      this.timeoutKeys.delete('weekly-digest-initial');

      // Install the recurring interval regardless of the first-run outcome.
      if (!this.timers.has('weekly-digest')) {
        const timer = this.setIntervalFn(() => {
          if (!this.running) return;
          void this.runTask('weekly-digest', () => this.runWeeklyDigest());
        }, this.schedules.weeklyDigest);
        this.timers.set('weekly-digest', timer);
      }

      if (!this.running) return;
      void this.runTask('weekly-digest', () => this.runWeeklyDigest());
    }, msUntilNextSunday);

    this.timers.set('weekly-digest-initial', initialTimeout);
    this.timeoutKeys.add('weekly-digest-initial');

    console.log(`  📅 Scheduled: weekly digest (next: ${nextSunday.toISOString()})`);
  }

  // ============================================================================
  // TASK IMPLEMENTATIONS (SINGLE-FLIGHT GUARDED + SERIALIZED SYNTHESIS QUEUE)
  // ============================================================================

  private notifyLockWaiters(): void {
    const waiters = this.lockWaiters.splice(0, this.lockWaiters.length);
    for (const waiter of waiters) {
      waiter.wake();
    }
  }

  private waitForLockRelease(kind: DeferredOpKind, retryDelayMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const finish = (shouldRetry: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) {
          this.clearTimeoutFn(timer);
          this.waitTimers.delete(timer);
        }
        const idx = this.lockWaiters.indexOf(waiter);
        if (idx >= 0) {
          this.lockWaiters.splice(idx, 1);
        }
        resolve(shouldRetry);
      };

      const waiter: LockWaiter = {
        kind,
        wake: () => finish(true),
        cancel: () => finish(false),
      };

      this.lockWaiters.push(waiter);
      timer = this.setTimeoutFn(() => finish(true), retryDelayMs);
      this.waitTimers.add(timer);
    });
  }

  private async withOperationLock<T>(
    operationId: OperationId,
    fn: () => Promise<T>
  ): Promise<T | null> {
    const acquired = this.coordinator.tryAcquire(operationId, this.now().getTime());
    if (!acquired.acquired) {
      console.log(
        `  ⏭  Skipping ${operationId}: conflicting operation(s) active (${acquired.conflicting.join(', ')})`
      );
      return null;
    }

    try {
      return await fn();
    } finally {
      this.coordinator.release(operationId, acquired.lease.token);
      this.notifyLockWaiters();
    }
  }

  /**
   * Acquire an operation lease for high-value daily/weekly operations
   * (`runSynthesis`, `runWeeklyDigest`). If a conflicting operation (such as an
   * active `process` batch) currently holds the lock, waits cleanly in a
   * bounded serialized queue rather than dropping the entire day/week.
   */
  private async withSerializedOperationLock<T>(
    operationId: OperationId,
    kind: DeferredOpKind,
    fn: () => Promise<T>
  ): Promise<T | null> {
    let acquired = this.coordinator.tryAcquire(operationId, this.now().getTime());

    if (!acquired.acquired) {
      if (this.queuedDeferredKinds.has(kind)) {
        console.log(
          `  ⏭  Skipping duplicate queued ${kind}: already waiting for active operation`
        );
        return null;
      }

      console.log(
        `  ⏳ Queueing ${kind} (${operationId}): waiting for conflicting operation(s) (${acquired.conflicting.join(', ')})`
      );
      this.queuedDeferredKinds.add(kind);

      const deadlineMs = this.now().getTime() + this.synthesisWaitTimeoutMs;
      const retryIntervalMs = Math.max(
        10,
        Math.min(5000, Math.floor(this.schedules.processing / 4))
      );

      try {
        while (!acquired.acquired) {
          const remainingMs = deadlineMs - this.now().getTime();
          if (remainingMs <= 0) {
            console.log(`  ⏭  Skipping ${kind}: timed out waiting for conflicting operation(s)`);
            return null;
          }

          const shouldRetry = await this.waitForLockRelease(
            kind,
            Math.min(retryIntervalMs, remainingMs)
          );
          if (!shouldRetry) {
            return null;
          }

          acquired = this.coordinator.tryAcquire(operationId, this.now().getTime());
        }
      } finally {
        this.queuedDeferredKinds.delete(kind);
      }
    }

    try {
      return await fn();
    } finally {
      this.coordinator.release(operationId, acquired.lease.token);
      this.notifyLockWaiters();
    }
  }

  private async runWithOptionalPgAdvisoryLock<T>(
    lockName: 'processSynthesize',
    wait: boolean,
    fn: () => Promise<T>
  ): Promise<T | null> {
    if (!this.pool) {
      return fn();
    }
    const result = await withAdvisoryLock(this.pool, lockName, fn, { wait });
    if (!result.acquired) {
      console.log(
        `  ⏭  Skipping operation: PostgreSQL advisory lock '${lockName}' held by another process`
      );
      return null;
    }
    return result.value ?? null;
  }

  async runAllFetches(): Promise<SchedulerTaskResult> {
    if (this.activeFetchTypes.size > 0) {
      console.log(
        `  ⏭  Skipping full fetch sweep: per-provider fetch(es) active (${Array.from(this.activeFetchTypes).join(', ')})`
      );
      return { ok: true, counts: { skipped: true } };
    }

    const res = await this.withOperationLock('fetch', async () => {
      const sources = await this.sourceStore.getDueForFetch();
      console.log(`📡 Fetching ${sources.length} due sources...`);

      const results = await this.fetcher.fetchSources(sources);

      console.log(`  ✓ Fetched: ${results.successful.length}`);
      if (results.failed.length > 0) {
        // Bounded counts + safe source id only — never raw provider/network error
        // strings (may embed URLs, tokens, or response bodies).
        console.log(`  ✗ Failed: ${results.failed.length}`);
        for (const f of results.failed) {
          const sourceId =
            typeof f.source === 'string'
              ? f.source
              : String((f as { source?: unknown }).source ?? 'unknown');
          const safeSource = sourceId.replace(/https?:\/\/\S+/gi, '[url]').slice(0, 80);
          console.log(`    - ${safeSource}`);
        }
      }
      return toFetchTaskResult(results);
    });

    return res ?? { ok: true, counts: { skipped: true } };
  }

  async runFetch(sourceType: string): Promise<SchedulerTaskResult> {
    // Per-provider concurrency guard: never drop one provider (e.g. youtube or podcast)
    // because a different provider (e.g. substack or twitter) is fetching.
    if (this.activeFetchTypes.has(sourceType)) {
      console.log(`  ⏭  Skipping ${sourceType} fetch: previous run still in progress`);
      return { ok: true, counts: { skipped: true } };
    }

    // Still respect conflicting non-provider operations (e.g. exclusive `pipeline` or full `fetch` sweep).
    if (this.coordinator.isBlocked('fetch')) {
      const conflicting = this.coordinator
        .getRunningOperations()
        .filter((op) => operationsConflict('fetch', op));
      console.log(
        `  ⏭  Skipping ${sourceType} fetch: conflicting operation(s) active (${conflicting.join(', ')})`
      );
      return { ok: true, counts: { skipped: true } };
    }

    this.activeFetchTypes.add(sourceType);
    try {
      console.log(`📡 [${this.now().toISOString()}] Fetching ${sourceType}...`);

      const sources = await this.sourceStore.getByType(sourceType);
      const results = await this.fetcher.fetchSources(sources);

      console.log(
        `  ✓ ${sourceType}: ${results.successful.length} fetched, ${results.failed.length} failed`
      );
      return toFetchTaskResult(results);
    } finally {
      this.activeFetchTypes.delete(sourceType);
    }
  }

  async runProcessing(): Promise<Record<string, number>> {
    const res = await this.withOperationLock('process', async () => {
      return this.runWithOptionalPgAdvisoryLock('processSynthesize', false, async () => {
        console.log(`⚙️  [${this.now().toISOString()}] Processing content...`);

        const { lookbackDays, batchLimit } = this.processingConfig;
        const content = await this.contentStore.getUnprocessed(lookbackDays, batchLimit);

        if (content.length === 0) {
          console.log('  ℹ️  No new content to process');
          return { processed: 0, relevant: 0, claimsExtracted: 0 };
        }

        const result = await this.orchestrator.processBatch(
          content as unknown as BatchContentItem[]
        );

        console.log(
          `  ✓ Processed: ${result.processed}, Relevant: ${result.relevant}, Claims: ${result.claimsExtracted}`
        );
        return {
          processed: result.processed,
          relevant: result.relevant,
          claimsExtracted: result.claimsExtracted,
        };
      });
    });

    return res ?? { processed: 0, relevant: 0, claimsExtracted: 0 };
  }

  async runSynthesis(): Promise<Record<string, number>> {
    const res = await this.withSerializedOperationLock('synthesize', 'synthesis', async () => {
      return this.runWithOptionalPgAdvisoryLock('processSynthesize', true, async () => {
        console.log(`🔬 [${this.now().toISOString()}] Running synthesis...`);

        const result = await this.orchestrator.runSynthesis({
          lookbackDays: 7,
          generateDigest: false,
        });

        console.log(`  ✓ Synthesized ${result.syntheses.length} topics`);
        return { topics: result.syntheses.length };
      });
    });

    return res ?? { topics: 0 };
  }

  async runWeeklyDigest(): Promise<Record<string, unknown>> {
    const res = await this.withSerializedOperationLock('synthesize', 'weekly-digest', async () => {
      return this.runWithOptionalPgAdvisoryLock('processSynthesize', true, async () => {
        console.log(`📝 [${this.now().toISOString()}] Generating weekly digest...`);

        const result = await this.orchestrator.runSynthesis({
          lookbackDays: 7,
          generateDigest: true,
        });

        if (result.digest) {
          // Save digest to file (injectable dir so tests never write into the repo)
          const fs = await import('node:fs/promises');
          const now = this.now();
          const weekNumber = getIsoWeekNumber(now);
          const filename = join(this.digestDir, `${now.getFullYear()}-W${weekNumber}.md`);
          const digestContent =
            typeof result.digest === 'string' ? result.digest : JSON.stringify(result.digest);

          await fs.mkdir(this.digestDir, { recursive: true });
          await fs.writeFile(filename, digestContent);

          console.log(`  ✓ Digest saved to ${filename}`);
        }

        return {
          topics: result.syntheses.length,
          digestWritten: Boolean(result.digest),
        };
      });
    });

    return res ?? { topics: 0, digestWritten: false };
  }
}

// ============================================================================
// RUN (entrypoint only — import is side-effect free)
// ============================================================================

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const baseConfig = loadSchedulerConfig();
  const pool = createDatabasePool(baseConfig.dbUrl);
  const runtime = createProductionModelRuntime({
    env: productionModelEnv(process.env),
    dbUrl: baseConfig.dbUrl,
  });
  const attemptStore = new SourceFetchAttemptStore(baseConfig.dbUrl);
  const scheduler = new AIIntelScheduler(
    { ...baseConfig, pool },
    {
      orchestrator: new AIIntelOrchestrator({
        ...baseConfig,
        pool,
        agent: runtime.agent,
        modelAttemptStore: runtime.store,
      }),
      pipelineRunStore: new PipelineRunStore(baseConfig.dbUrl),
      sourceFetchAttemptStore: attemptStore,
      modelAttemptStore: runtime.store,
      registerSignals: true,
    }
  );
  scheduler.start().catch((err) => {
    console.error('Fatal error during scheduler startup');
    // Startup/init failure remains fatal; still avoid dumping raw secrets.
    if (err instanceof Error && err.stack) {
      // Keep stack frames only (no message that might embed config).
      const frames = err.stack.split('\n').slice(1, 8).join('\n');
      if (frames) console.error(frames);
    }
    void pool.end().finally(() => process.exit(1));
  });
}
