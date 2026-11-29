#!/usr/bin/env node
/**
 * AI Intelligence Scheduler
 *
 * Runs the fetch → process → synthesize pipeline on a schedule.
 * Hardened with:
 * - Single shared PostgreSQL pool (released cleanly on stop)
 * - Per-provider fetch concurrency (`activeFetchTypes`) + staggered initial offsets
 *   (prevents harmonic interval starvation across twitter/substack/youtube/blog/podcast)
 * - OperationCoordinator single-flight + conflict guards + serialized wait queue
 *   for daily synthesis / weekly digest (prevents dropping runs during active processing)
 * - Optional PostgreSQL session advisory locks (`withAdvisoryLock`) when backed by a DB pool
 *   so cross-container worker + CLI `process`/`synthesize` runs serialize cleanly
 * - Unprocessed-only batch ingestion (`getUnprocessed`, preventing duplicate claims)
 * - DST-safe recursive weekly digest scheduling (`computeNextWeeklyRun`)
 * - Full timer tracking (all setTimeout & setInterval handles + lock waiters cleared on stop)
 */

import { pathToFileURL } from 'node:url';
import { AIIntelOrchestrator, type BatchContentItem, type OrchestratorConfig } from './index';
import { AIIntelFetcher } from './fetcher';
import {
  SourceStore,
  ContentStore,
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

// ============================================================================
// CONFIGURATION
// ============================================================================

export function loadSchedulerConfig(): OrchestratorConfig {
  return {
    projectDir: process.env.PROJECT_DIR || process.cwd(),
    dbUrl: process.env.DATABASE_URL || 'postgresql://localhost/ai_intel',
    embeddingProvider: (process.env.EMBEDDING_PROVIDER || 'ollama') as 'ollama' | 'openai' | 'voyage',
    useSkills: process.env.USE_SKILLS !== 'false',
    glmFallback: process.env.GLM_FALLBACK === 'true'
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
  weeklyDigest: 7 * 24 * 60 * 60 * 1000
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

export interface SchedulerDeps {
  orchestrator?: Pick<AIIntelOrchestrator, 'initialize' | 'processBatch' | 'runSynthesis' | 'close'>;
  fetcher?: Pick<AIIntelFetcher, 'fetchSources' | 'close'>;
  sourceStore?: Pick<SourceStore, 'getDueForFetch' | 'getByType'>;
  contentStore?: Pick<ContentStore, 'getUnprocessed'>;
  coordinator?: OperationCoordinator;
  now?: () => Date;
  schedules?: ScheduleConfig;
  synthesisWaitTimeoutMs?: number;
  runInitialCycle?: boolean;
  registerSignals?: boolean;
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

// ============================================================================
// SCHEDULER CLASS
// ============================================================================

export class AIIntelScheduler {
  private readonly pool: PoolType | null;
  private readonly orchestrator: Pick<AIIntelOrchestrator, 'initialize' | 'processBatch' | 'runSynthesis' | 'close'>;
  private readonly fetcher: Pick<AIIntelFetcher, 'fetchSources' | 'close'>;
  private readonly sourceStore: Pick<SourceStore, 'getDueForFetch' | 'getByType'>;
  private readonly contentStore: Pick<ContentStore, 'getUnprocessed'>;
  private readonly coordinator: OperationCoordinator;
  private readonly activeFetchTypes = new Set<string>();
  private readonly intervals = new Map<string, NodeJS.Timeout>();
  private readonly timeouts = new Map<string, NodeJS.Timeout>();
  private readonly lockWaiters: LockWaiter[] = [];
  private readonly queuedDeferredKinds = new Set<DeferredOpKind>();
  private readonly waitTimers = new Set<NodeJS.Timeout>();
  private readonly now: () => Date;
  private readonly schedules: ScheduleConfig;
  private readonly synthesisWaitTimeoutMs: number;
  private readonly runInitialCycle: boolean;
  private readonly registerSignals: boolean;
  private running = false;

  constructor(config: OrchestratorConfig = loadSchedulerConfig(), deps: SchedulerDeps = {}) {
    const needsPool = !deps.orchestrator || !deps.fetcher || !deps.sourceStore || !deps.contentStore;
    this.pool = needsPool ? (config.pool ?? createDatabasePool(config.dbUrl)) : null;

    const poolConfig = this.pool ? { ...config, pool: this.pool } : config;
    this.orchestrator = deps.orchestrator ?? new AIIntelOrchestrator(poolConfig);
    this.fetcher = deps.fetcher ?? new AIIntelFetcher({ dbUrl: config.dbUrl, pool: this.pool ?? undefined });
    this.sourceStore = deps.sourceStore ?? new SourceStore(this.pool!);
    this.contentStore = deps.contentStore ?? new ContentStore(this.pool!);
    this.coordinator = deps.coordinator ?? new OperationCoordinator();
    this.now = deps.now ?? (() => new Date());
    this.schedules = deps.schedules ?? SCHEDULES;
    this.synthesisWaitTimeoutMs = deps.synthesisWaitTimeoutMs ?? DEFAULT_SYNTHESIS_WAIT_TIMEOUT_MS;
    this.runInitialCycle = deps.runInitialCycle ?? true;
    this.registerSignals = deps.registerSignals ?? false;
  }

  async start(): Promise<void> {
    if (this.running) return;
    console.log('🚀 AI Intelligence Scheduler starting...');

    await this.orchestrator.initialize();

    this.running = true;

    // Run initial fetch and process BEFORE starting recurring intervals so the
    // startup cycle cannot collide with the first scheduled tick.
    if (this.runInitialCycle) {
      console.log('📥 Running initial fetch cycle...');
      await this.runAllFetches();

      console.log('⚙️  Running initial processing...');
      await this.runProcessing();
    }

    if (!this.running) return;

    // Schedule all recurring tasks with staggered per-provider offsets
    this.scheduleFetch('twitter', this.schedules.twitter, FETCH_STAGGER_FRACTIONS.twitter);
    this.scheduleFetch('substack', this.schedules.substacks, FETCH_STAGGER_FRACTIONS.substack);
    this.scheduleFetch('youtube', this.schedules.youtube, FETCH_STAGGER_FRACTIONS.youtube);
    this.scheduleFetch('blog', this.schedules.blogs, FETCH_STAGGER_FRACTIONS.blog);
    this.scheduleFetch('podcast', this.schedules.podcasts, FETCH_STAGGER_FRACTIONS.podcast);
    this.scheduleProcessing();
    this.scheduleSynthesis();
    this.scheduleWeeklyDigest();

    console.log('✅ Scheduler running. Press Ctrl+C to stop.');

    if (this.registerSignals) {
      const handleShutdown = () => {
        void this.stop().finally(() => process.exit(0));
      };
      process.once('SIGINT', handleShutdown);
      process.once('SIGTERM', handleShutdown);
    }
  }

  async stop(): Promise<void> {
    console.log('\n🛑 Stopping scheduler...');
    this.running = false;

    for (const [name, timer] of this.intervals) {
      clearInterval(timer);
      console.log(`  ⏹  Stopped interval: ${name}`);
    }
    this.intervals.clear();

    for (const [name, timer] of this.timeouts) {
      clearTimeout(timer);
      console.log(`  ⏹  Stopped timeout: ${name}`);
    }
    this.timeouts.clear();

    for (const timer of this.waitTimers) {
      clearTimeout(timer);
    }
    this.waitTimers.clear();

    const pendingWaiters = this.lockWaiters.splice(0, this.lockWaiters.length);
    for (const waiter of pendingWaiters) {
      waiter.cancel();
    }
    this.queuedDeferredKinds.clear();

    if (this.pool) {
      await this.pool.end();
    }
  }

  // ============================================================================
  // SCHEDULED TASKS
  // ============================================================================

  private scheduleFetch(sourceType: string, interval: number, offsetFraction = 0): void {
    const triggerFetch = () => {
      if (!this.running) return;
      void this.runFetch(sourceType).catch((err) => {
        console.error(`Scheduled fetch (${sourceType}) failed:`, err);
      });
    };

    const offsetMs =
      offsetFraction > 0 && interval > 1
        ? Math.min(Math.floor(interval * offsetFraction), interval - 1)
        : 0;

    if (offsetMs > 0) {
      const firstDelay = Math.max(1, interval - offsetMs);
      const initialKey = `fetch-${sourceType}-initial`;
      const initialTimer = setTimeout(() => {
        this.timeouts.delete(initialKey);
        if (!this.running) return;

        triggerFetch();

        const recurringTimer = setInterval(triggerFetch, interval);
        this.intervals.set(`fetch-${sourceType}`, recurringTimer);
      }, firstDelay);

      this.timeouts.set(initialKey, initialTimer);
      console.log(
        `  📅 Scheduled: ${sourceType} fetch every ${interval / 1000 / 60} minutes (first in ${(firstDelay / 1000 / 60).toFixed(1)} min)`
      );
      return;
    }

    const timer = setInterval(triggerFetch, interval);
    this.intervals.set(`fetch-${sourceType}`, timer);
    console.log(`  📅 Scheduled: ${sourceType} fetch every ${interval / 1000 / 60} minutes`);
  }

  private scheduleProcessing(): void {
    const timer = setInterval(() => {
      if (!this.running) return;
      void this.runProcessing().catch((err) => {
        console.error('Scheduled processing failed:', err);
      });
    }, this.schedules.processing);

    this.intervals.set('processing', timer);
    console.log(`  📅 Scheduled: processing every ${this.schedules.processing / 1000 / 60} minutes`);
  }

  private scheduleSynthesis(): void {
    const timer = setInterval(() => {
      if (!this.running) return;
      void this.runSynthesis().catch((err) => {
        console.error('Scheduled synthesis failed:', err);
      });
    }, this.schedules.synthesis);

    this.intervals.set('synthesis', timer);
    console.log(`  📅 Scheduled: synthesis every ${this.schedules.synthesis / 1000 / 60 / 60} hours`);
  }

  private scheduleWeeklyDigest(referenceNow?: Date): void {
    const now = this.now();
    const { nextRunAt } = computeNextWeeklyRun(referenceNow ?? now, 0, 9);
    const delayMs = Math.max(1, nextRunAt.getTime() - now.getTime());

    const timer = setTimeout(() => {
      this.timeouts.delete('weekly-digest');
      if (!this.running) return;

      void this.runWeeklyDigest().catch((err) => {
        console.error('Scheduled weekly digest failed:', err);
      });

      // Recompute next Sunday 09:00 local time on every firing so DST changes
      // never cause 1-hour drift (and use max(now, nextRunAt) to avoid 1ms jitter double-fires).
      const nextReference = new Date(Math.max(this.now().getTime(), nextRunAt.getTime()));
      this.scheduleWeeklyDigest(nextReference);
    }, delayMs);

    this.timeouts.set('weekly-digest', timer);
    console.log(`  📅 Scheduled: weekly digest (next: ${nextRunAt.toISOString()})`);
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
          clearTimeout(timer);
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
      timer = setTimeout(() => finish(true), retryDelayMs);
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
        console.log(`  ⏭  Skipping duplicate queued ${kind}: already waiting for active operation`);
        return null;
      }

      console.log(
        `  ⏳ Queueing ${kind} (${operationId}): waiting for conflicting operation(s) (${acquired.conflicting.join(', ')})`
      );
      this.queuedDeferredKinds.add(kind);

      const deadlineMs = this.now().getTime() + this.synthesisWaitTimeoutMs;
      const retryIntervalMs = Math.max(10, Math.min(5000, Math.floor(this.schedules.processing / 4)));

      try {
        while (!acquired.acquired) {
          const remainingMs = deadlineMs - this.now().getTime();
          if (remainingMs <= 0) {
            console.log(`  ⏭  Skipping ${kind}: timed out waiting for conflicting operation(s)`);
            return null;
          }

          const shouldRetry = await this.waitForLockRelease(kind, Math.min(retryIntervalMs, remainingMs));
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
      console.log(`  ⏭  Skipping operation: PostgreSQL advisory lock '${lockName}' held by another process`);
      return null;
    }
    return result.value ?? null;
  }

  async runAllFetches(): Promise<void> {
    if (this.activeFetchTypes.size > 0) {
      console.log(
        `  ⏭  Skipping full fetch sweep: per-provider fetch(es) active (${Array.from(this.activeFetchTypes).join(', ')})`
      );
      return;
    }

    await this.withOperationLock('fetch', async () => {
      const sources = await this.sourceStore.getDueForFetch();
      console.log(`📡 Fetching ${sources.length} due sources...`);

      const results = await this.fetcher.fetchSources(sources);

      console.log(`  ✓ Fetched: ${results.successful.length}`);
      if (results.failed.length > 0) {
        console.log(`  ✗ Failed: ${results.failed.length}`);
        results.failed.forEach(f => console.log(`    - ${f.source}: ${f.error}`));
      }
    });
  }

  async runFetch(sourceType: string): Promise<void> {
    // Per-provider concurrency guard: never drop one provider (e.g. youtube or podcast)
    // because a different provider (e.g. substack or twitter) is fetching.
    if (this.activeFetchTypes.has(sourceType)) {
      console.log(`  ⏭  Skipping ${sourceType} fetch: previous run still in progress`);
      return;
    }

    // Still respect conflicting non-provider operations (e.g. exclusive `pipeline` or full `fetch` sweep).
    if (this.coordinator.isBlocked('fetch')) {
      const conflicting = this.coordinator
        .getRunningOperations()
        .filter((op) => operationsConflict('fetch', op));
      console.log(
        `  ⏭  Skipping ${sourceType} fetch: conflicting operation(s) active (${conflicting.join(', ')})`
      );
      return;
    }

    this.activeFetchTypes.add(sourceType);
    try {
      console.log(`📡 [${this.now().toISOString()}] Fetching ${sourceType}...`);

      const sources = await this.sourceStore.getByType(sourceType);
      const results = await this.fetcher.fetchSources(sources);

      console.log(`  ✓ ${sourceType}: ${results.successful.length} fetched, ${results.failed.length} failed`);
    } finally {
      this.activeFetchTypes.delete(sourceType);
    }
  }

  async runProcessing(): Promise<void> {
    await this.withOperationLock('process', async () => {
      await this.runWithOptionalPgAdvisoryLock('processSynthesize', false, async () => {
        console.log(`⚙️  [${this.now().toISOString()}] Processing unprocessed content...`);

        // Fetch ONLY unprocessed content (prevents re-extracting duplicate claims every cycle)
        const content = await this.contentStore.getUnprocessed(1);

        if (content.length === 0) {
          console.log('  ℹ️  No new unprocessed content to process');
          return;
        }

        const result = await this.orchestrator.processBatch(content as unknown as BatchContentItem[]);

        console.log(`  ✓ Processed: ${result.processed}, Relevant: ${result.relevant}, Claims: ${result.claimsExtracted}`);
      });
    });
  }

  async runSynthesis(): Promise<void> {
    await this.withSerializedOperationLock('synthesize', 'synthesis', async () => {
      await this.runWithOptionalPgAdvisoryLock('processSynthesize', true, async () => {
        console.log(`🔬 [${this.now().toISOString()}] Running synthesis...`);

        const result = await this.orchestrator.runSynthesis({
          lookbackDays: 7,
          generateDigest: false
        });

        console.log(`  ✓ Synthesized ${result.syntheses.length} topics`);
      });
    });
  }

  async runWeeklyDigest(): Promise<void> {
    await this.withSerializedOperationLock('synthesize', 'weekly-digest', async () => {
      await this.runWithOptionalPgAdvisoryLock('processSynthesize', true, async () => {
        console.log(`📝 [${this.now().toISOString()}] Generating weekly digest...`);

        const result = await this.orchestrator.runSynthesis({
          lookbackDays: 7,
          generateDigest: true
        });

        if (result.digest) {
          const fs = await import('node:fs/promises');
          const now = this.now();
          const weekNumber = getIsoWeekNumber(now);
          const filename = `data/digests/${now.getFullYear()}-W${weekNumber}.md`;

          await fs.mkdir('data/digests', { recursive: true });
          await fs.writeFile(filename, result.digest);

          console.log(`  ✓ Digest saved to ${filename}`);
        }
      });
    });
  }
}

// ============================================================================
// CLI ENTRYPOINT (GUARDED SO IMPORTS HAVE ZERO SIDE EFFECTS)
// ============================================================================

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  const scheduler = new AIIntelScheduler(loadSchedulerConfig(), { registerSignals: true });
  scheduler.start().catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}
