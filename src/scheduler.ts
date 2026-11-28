#!/usr/bin/env node
/**
 * AI Intelligence Scheduler
 *
 * Runs the fetch → process → synthesize pipeline on a schedule.
 * Hardened with:
 * - Single shared PostgreSQL pool (released cleanly on stop)
 * - OperationCoordinator single-flight + conflict guards (no overlapping runs)
 * - Unprocessed-only batch ingestion (`getUnprocessed`, preventing duplicate claims)
 * - Strictly future weekly digest scheduling (`computeNextWeeklyRun`)
 * - Full timer tracking (both setTimeout & setInterval cleared on stop)
 */

import { pathToFileURL } from 'node:url';
import { AIIntelOrchestrator, type BatchContentItem, type OrchestratorConfig } from './index';
import { AIIntelFetcher } from './fetcher';
import { SourceStore, ContentStore, createDatabasePool, type PoolType } from './storage';
import { OperationCoordinator, type OperationId } from './core/operation-coordinator';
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

export interface SchedulerDeps {
  orchestrator?: Pick<AIIntelOrchestrator, 'initialize' | 'processBatch' | 'runSynthesis' | 'close'>;
  fetcher?: Pick<AIIntelFetcher, 'fetchSources' | 'close'>;
  sourceStore?: Pick<SourceStore, 'getDueForFetch' | 'getByType'>;
  contentStore?: Pick<ContentStore, 'getUnprocessed'>;
  coordinator?: OperationCoordinator;
  now?: () => Date;
  schedules?: typeof SCHEDULES;
  runInitialCycle?: boolean;
  registerSignals?: boolean;
}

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
  private readonly now: () => Date;
  private readonly schedules: typeof SCHEDULES;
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

    // Schedule all recurring tasks
    this.scheduleFetch('twitter', this.schedules.twitter);
    this.scheduleFetch('substack', this.schedules.substacks);
    this.scheduleFetch('youtube', this.schedules.youtube);
    this.scheduleFetch('blog', this.schedules.blogs);
    this.scheduleFetch('podcast', this.schedules.podcasts);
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

    if (this.pool) {
      await this.pool.end();
    }
  }

  // ============================================================================
  // SCHEDULED TASKS
  // ============================================================================

  private scheduleFetch(sourceType: string, interval: number): void {
    const timer = setInterval(() => {
      if (!this.running) return;
      void this.runFetch(sourceType).catch((err) => {
        console.error(`Scheduled fetch (${sourceType}) failed:`, err);
      });
    }, interval);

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

  private scheduleWeeklyDigest(): void {
    const { nextRunAt, delayMs } = computeNextWeeklyRun(this.now(), 0, 9);

    const initialTimer = setTimeout(() => {
      this.timeouts.delete('weekly-digest-initial');
      if (!this.running) return;

      void this.runWeeklyDigest().catch((err) => {
        console.error('Scheduled weekly digest failed:', err);
      });

      const recurringTimer = setInterval(() => {
        if (!this.running) return;
        void this.runWeeklyDigest().catch((err) => {
          console.error('Scheduled weekly digest failed:', err);
        });
      }, this.schedules.weeklyDigest);

      this.intervals.set('weekly-digest', recurringTimer);
    }, delayMs);

    this.timeouts.set('weekly-digest-initial', initialTimer);
    console.log(`  📅 Scheduled: weekly digest (next: ${nextRunAt.toISOString()})`);
  }

  // ============================================================================
  // TASK IMPLEMENTATIONS (SINGLE-FLIGHT GUARDED)
  // ============================================================================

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
    }
  }

  async runAllFetches(): Promise<void> {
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
    if (this.activeFetchTypes.has(sourceType)) {
      console.log(`  ⏭  Skipping ${sourceType} fetch: previous run still in progress`);
      return;
    }
    this.activeFetchTypes.add(sourceType);
    try {
      await this.withOperationLock('fetch', async () => {
        console.log(`📡 [${this.now().toISOString()}] Fetching ${sourceType}...`);

        const sources = await this.sourceStore.getByType(sourceType);
        const results = await this.fetcher.fetchSources(sources);

        console.log(`  ✓ ${sourceType}: ${results.successful.length} fetched, ${results.failed.length} failed`);
      });
    } finally {
      this.activeFetchTypes.delete(sourceType);
    }
  }

  async runProcessing(): Promise<void> {
    await this.withOperationLock('process', async () => {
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
  }

  async runSynthesis(): Promise<void> {
    await this.withOperationLock('synthesize', async () => {
      console.log(`🔬 [${this.now().toISOString()}] Running synthesis...`);

      const result = await this.orchestrator.runSynthesis({
        lookbackDays: 7,
        generateDigest: false
      });

      console.log(`  ✓ Synthesized ${result.syntheses.length} topics`);
    });
  }

  async runWeeklyDigest(): Promise<void> {
    await this.withOperationLock('synthesize', async () => {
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
