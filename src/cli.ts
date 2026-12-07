#!/usr/bin/env node
/**
 * AI Intelligence CLI
 *
 * Commands:
 *   fetch [source]     - Fetch content from sources
 *   process            - Process pending content through extraction pipeline
 *   synthesize         - Run synthesis and generate digest
 *   query <topic>      - Query claims by topic
 *   status             - Show system status
 *   init               - Initialize database
 */

import { Command } from 'commander';
import { pathToFileURL } from 'node:url';
import { AIIntelOrchestrator, type BatchContentItem } from './index';
import {
  initializeDatabase,
  createDatabasePool,
  withAdvisoryLock,
  SourceStore,
  ContentStore,
  ClaimStore,
  SynthesisStore,
  PredictionTracker,
} from './storage';
import {
  runQuoteBackfillCommand,
  formatQuoteBackfillSummary,
  createRouterQuoteRecoverer,
} from './quote-backfill';
import { getEmbeddingDimension } from './embeddings';
import { AIIntelFetcher } from './fetcher';
import { SourceFetchAttemptStore } from './pipeline-ledger';
import { createProductionModelRuntime, productionModelEnv } from './model-runtime';
import { clampInt } from './core/pipeline-core';
import type { SynthesisOptions, Topic } from './types';

// ============================================================================
// CLI SETUP
// ============================================================================

const program = new Command();

program
  .name('ai-intel')
  .description('AI Research Intelligence Aggregation System')
  .version('0.1.0');

// Load config
const config = {
  projectDir: process.env.PROJECT_DIR || process.cwd(),
  dbUrl: process.env.DATABASE_URL || 'postgresql://localhost/ai_intel',
  embeddingProvider: (process.env.EMBEDDING_PROVIDER || 'ollama') as 'ollama' | 'openai' | 'voyage',
};

function createInferenceRuntime() {
  return createProductionModelRuntime({
    env: productionModelEnv(process.env),
    dbUrl: config.dbUrl,
  });
}

async function withCleanup(
  resources: Array<{ close: () => Promise<void> }>,
  fn: () => Promise<void>
): Promise<void> {
  try {
    await fn();
  } finally {
    await Promise.all(resources.map((r) => r.close()));
  }
}

// ============================================================================
// COMMANDS
// ============================================================================

program
  .command('init')
  .description('Initialize database schema')
  .action(async () => {
    const dimension = getEmbeddingDimension(
      config.embeddingProvider,
      process.env.EMBEDDING_MODEL
    );
    console.log(`Initializing database (embedding dimension: ${dimension})...`);
    await initializeDatabase(config.dbUrl, dimension);
    console.log('✓ Database initialized');
  });

program
  .command('seed')
  .description('Seed sources from data/sources.json')
  .action(async () => {
    const { seedSources } = await import('./fetcher');
    console.log('Seeding sources...');
    await seedSources(config.dbUrl);
    console.log('✓ Sources seeded');
  });

program
  .command('fetch')
  .description('Fetch content from sources')
  .option('-s, --source <type>', 'Specific source type to fetch')
  .option('-a, --all', 'Fetch from all sources')
  .option('--due', 'Only fetch sources due for update')
  .option('-d, --days <number>', 'Fetch lookback hint (1 = due sources, >1 = all active sources)')
  .action(async (options) => {
    const pool = createDatabasePool(config.dbUrl);
    const attemptStore = new SourceFetchAttemptStore(config.dbUrl);
    const fetcher = new AIIntelFetcher({
      ...config,
      pool,
      sourceFetchAttemptStore: attemptStore,
    });
    const sourceStore = new SourceStore(pool);

    await withCleanup(
      [fetcher, sourceStore, attemptStore, { close: () => pool.end() }],
      async () => {
        const days = options.days !== undefined ? clampInt(options.days, 1, 1, 30) : undefined;
        let sources;
        if (options.due || (days !== undefined && days <= 1 && !options.all && !options.source)) {
          sources = await sourceStore.getDueForFetch();
          console.log(`Found ${sources.length} sources due for fetch`);
        } else if (options.source) {
          sources = await sourceStore.getByType(options.source);
          console.log(`Fetching ${sources.length} ${options.source} sources`);
        } else {
          sources = await sourceStore.getActive();
          console.log(`Fetching all ${sources.length} active sources`);
        }

        const results = await fetcher.fetchSources(sources);

        console.log('\n📊 Fetch Results:');
        console.log(`  ✓ Fetched: ${results.successful.length}`);
        console.log(`  ✗ Failed: ${results.failed.length}`);
        const summary = results.summary;
        if (summary) {
          console.log(`  success-empty: ${summary.successEmpty}`);
          console.log(`  success-items: ${summary.successItems}`);
          console.log(`  persistedRows: ${summary.persistedRows}`);
          console.log(`  skippedCircuit: ${summary.skippedCircuit}`);
          const classes = Object.keys(summary.failuresByClass ?? {});
          if (classes.length > 0) {
            console.log(`  failuresByClass: ${classes.join(',')}`);
          }
        }
      }
    );
  });

program
  .command('process')
  .description('Process pending content through extraction pipeline')
  .option('-d, --days <number>', 'Process content from last N days', '1')
  .option('-l, --limit <number>', 'Limit number of items to process', '100')
  .action(async (options) => {
    const pool = createDatabasePool(config.dbUrl);
    const runtime = createInferenceRuntime();
    const orchestrator = new AIIntelOrchestrator({
      ...config,
      pool,
      agent: runtime.agent,
      modelAttemptStore: runtime.store,
    });
    const contentStore = new ContentStore(pool);

    await withCleanup(
      [orchestrator, runtime.store, contentStore, { close: () => pool.end() }],
      async () => {
        await withAdvisoryLock(
          pool,
          'processSynthesize',
          async () => {
            const days = clampInt(options.days, 1, 1, 365);
            const limit = clampInt(options.limit, 100, 1, 1000);
            console.log(`Processing unprocessed content from last ${days} days...`);

            const content = await contentStore.getUnprocessed(days, limit);
            console.log(`Found ${content.length} unprocessed items to process`);

            if (content.length === 0) {
              console.log('No unprocessed content found.');
              return;
            }

            const startTime = Date.now();
            const result = await orchestrator.processBatch(
              content as unknown as BatchContentItem[]
            );
            const elapsed = Date.now() - startTime;

            console.log('\n📊 Processing Results:');
            console.log(`  📥 Processed: ${result.processed}`);
            console.log(`  ✓ Relevant: ${result.relevant}`);
            console.log(`  📝 Claims extracted: ${result.claimsExtracted}`);
            console.log(`  ⏱  Time: ${(elapsed / 1000).toFixed(1)}s`);
          },
          { wait: true }
        );
      }
    );
  });

program
  .command('synthesize')
  .description('Run synthesis and generate digest')
  .option('-d, --days <number>', 'Lookback days', '7')
  .option('-t, --topics <topics...>', 'Specific topics to synthesize')
  .option('--no-digest', 'Skip digest generation')
  .option('-o, --output <file>', 'Output digest to file')
  .action(async (options) => {
    const pool = createDatabasePool(config.dbUrl);
    const runtime = createInferenceRuntime();
    const orchestrator = new AIIntelOrchestrator({
      ...config,
      pool,
      agent: runtime.agent,
      modelAttemptStore: runtime.store,
    });

    await withCleanup(
      [orchestrator, runtime.store, { close: () => pool.end() }],
      async () => {
        await withAdvisoryLock(
          pool,
          'processSynthesize',
          async () => {
            const days = clampInt(options.days, 7, 1, 365);

            const synthOptions: SynthesisOptions = {
              lookbackDays: days,
              topics: (options.topics as Topic[] | undefined) || null,
              generateDigest: options.digest,
            };

            console.log(`Running synthesis (${days} day lookback)...`);
            const startTime = Date.now();

            const result = await orchestrator.runSynthesis(synthOptions);
            const elapsed = Date.now() - startTime;

            console.log('\n📊 Synthesis Results:');
            console.log(`  📈 Topics analyzed: ${result.syntheses.length}`);
            console.log(`  ⏱  Time: ${(elapsed / 1000).toFixed(1)}s`);

            console.log('\n🔥 Hype Assessment:');
            console.log(
              `  Overall field sentiment: ${(result.hypeAssessment.overallFieldSentiment * 100).toFixed(0)}% bullish`
            );

            if (result.hypeAssessment.overhypedTopics.length > 0) {
              console.log('\n  ⬆️  Overhyped:');
              result.hypeAssessment.overhypedTopics.forEach((t) => {
                console.log(
                  `    - ${t.topic} (${(t.score * 100).toFixed(0)}%): ${t.reasoning.slice(0, 60)}...`
                );
              });
            }

            if (result.hypeAssessment.underhypedTopics.length > 0) {
              console.log('\n  ⬇️  Underhyped:');
              result.hypeAssessment.underhypedTopics.forEach((t) => {
                console.log(
                  `    - ${t.topic} (${(Math.abs(t.score) * 100).toFixed(0)}%): ${t.reasoning.slice(0, 60)}...`
                );
              });
            }

            if (result.digest) {
              const digestContent = result.digest;
              if (options.output) {
                const fs = await import('node:fs/promises');
                await fs.writeFile(options.output, digestContent);
                console.log(`\n📄 Digest written to ${options.output}`);
              } else {
                console.log('\n' + '='.repeat(80));
                console.log(digestContent);
                console.log('='.repeat(80));
              }
            }
          },
          { wait: true }
        );
      }
    );
  });

program
  .command('query')
  .description('Query claims')
  .argument('[topic]', 'Topic to query')
  .option('-a, --author <name>', 'Filter by author')
  .option('-c, --category <cat>', 'Filter by author category')
  .option('-t, --type <type>', 'Filter by claim type')
  .option('-d, --days <number>', 'Lookback days', '30')
  .option('-l, --limit <number>', 'Max results', '20')
  .option('--json', 'Output as JSON')
  .action(async (topic, options) => {
    const claimStore = new ClaimStore(config.dbUrl);
    await withCleanup([claimStore], async () => {
      const days = clampInt(options.days, 30, 1, 365);
      const limit = clampInt(options.limit, 20, 1, 500);

      let claims;
      if (topic) {
        claims = await claimStore.getByTopic(topic, days);
      } else if (options.category) {
        claims = await claimStore.getByAuthorCategory(options.category, days);
      } else {
        claims = await claimStore.getRecent(days);
      }

      if (options.author) {
        claims = claims.filter((c) =>
          c.author?.toLowerCase().includes(options.author.toLowerCase())
        );
      }
      if (options.type) {
        claims = claims.filter((c) => c.claimType === options.type);
      }

      claims = claims.slice(0, limit);

      if (options.json) {
        console.log(JSON.stringify(claims, null, 2));
      } else {
        console.log(`\n📝 Found ${claims.length} claims:\n`);
        claims.forEach((c, i) => {
          const stanceEmoji =
            c.stance === 'bullish' ? '📈' : c.stance === 'bearish' ? '📉' : '➡️';
          console.log(`${i + 1}. [${c.topic}] ${stanceEmoji} ${c.author || 'Unknown'}`);
          console.log(
            `   "${c.claimText.slice(0, 100)}${c.claimText.length > 100 ? '...' : ''}"`
          );
          console.log(
            `   Type: ${c.claimType} | Confidence: ${(c.confidence * 100).toFixed(0)}% | Bullishness: ${(c.bullishness * 100).toFixed(0)}%`
          );
          console.log();
        });
      }
    });
  });

program
  .command('status')
  .description('Show system status')
  .action(async () => {
    const pool = createDatabasePool(config.dbUrl);
    const sourceStore = new SourceStore(pool);
    const contentStore = new ContentStore(pool);
    const claimStore = new ClaimStore(pool);
    const synthesisStore = new SynthesisStore(pool);
    const predictionTracker = new PredictionTracker(pool);

    await withCleanup(
      [
        sourceStore,
        contentStore,
        claimStore,
        synthesisStore,
        predictionTracker,
        { close: () => pool.end() },
      ],
      async () => {
        const [
          sources,
          dueForFetch,
          recentContent,
          recentClaims,
          latestSynthesis,
          predictionStats,
        ] = await Promise.all([
          sourceStore.getActive(),
          sourceStore.getDueForFetch(),
          contentStore.getRecent(7),
          claimStore.getRecent(7),
          synthesisStore.getLatest(),
          predictionTracker.getAccuracyStats(),
        ]);

        console.log('\n📊 AI Intelligence System Status\n');

        console.log('📡 Sources:');
        console.log(`  Active: ${sources.length}`);
        console.log(`  Due for fetch: ${dueForFetch.length}`);

        const byType = sources.reduce(
          (acc, s) => {
            acc[s.type] = (acc[s.type] || 0) + 1;
            return acc;
          },
          {} as Record<string, number>
        );
        Object.entries(byType).forEach(([type, count]) => {
          console.log(`    - ${type}: ${count}`);
        });

        console.log('\n📄 Content (last 7 days):');
        console.log(`  Total items: ${recentContent.length}`);

        console.log('\n📝 Claims (last 7 days):');
        console.log(`  Total claims: ${recentClaims.length}`);

        const byTopic = recentClaims.reduce(
          (acc, c) => {
            acc[c.topic] = (acc[c.topic] || 0) + 1;
            return acc;
          },
          {} as Record<string, number>
        );
        const topTopics = Object.entries(byTopic)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5);
        console.log('  Top topics:');
        topTopics.forEach(([topic, count]) => {
          console.log(`    - ${topic}: ${count}`);
        });

        console.log('\n🔮 Predictions:');
        console.log(`  Total tracked: ${predictionStats.total}`);
        console.log(`  Verified: ${predictionStats.verified}`);
        console.log(`  Falsified: ${predictionStats.falsified}`);
        console.log(`  Pending: ${predictionStats.pending}`);
        if (predictionStats.averageAccuracy > 0) {
          console.log(
            `  Average accuracy: ${(predictionStats.averageAccuracy * 100).toFixed(1)}%`
          );
        }

        console.log('\n📊 Last Synthesis:');
        if (latestSynthesis) {
          console.log(`  Generated: ${latestSynthesis.generatedAt}`);
          console.log(`  Lookback: ${latestSynthesis.lookbackDays} days`);
        } else {
          console.log('  No synthesis run yet');
        }
      }
    );
  });

program
  .command('predictions')
  .description('Manage prediction tracking')
  .option('-l, --list', 'List pending predictions')
  .option('-a, --author <name>', 'Filter by author')
  .option('-s, --stats', 'Show prediction statistics')
  .option('--verify <id>', 'Mark prediction as verified')
  .option('--falsify <id>', 'Mark prediction as falsified')
  .action(async (options) => {
    const tracker = new PredictionTracker(config.dbUrl);
    await withCleanup([tracker], async () => {
      if (options.stats) {
        const stats = options.author
          ? await tracker.getAccuracyStats(options.author)
          : await tracker.getAccuracyStats();

        console.log('\n🔮 Prediction Statistics:');
        console.log(`  Total: ${stats.total}`);
        console.log(`  ✓ Verified: ${stats.verified}`);
        console.log(`  ✗ Falsified: ${stats.falsified}`);
        console.log(`  ~ Partially verified: ${stats.partiallyVerified}`);
        console.log(`  ⏳ Pending: ${stats.pending}`);
        if (stats.averageAccuracy > 0) {
          console.log(`  📈 Average accuracy: ${(stats.averageAccuracy * 100).toFixed(1)}%`);
        }
        return;
      }

      if (options.verify) {
        await tracker.updateStatus(options.verify, 'verified', 1.0);
        console.log(`✓ Marked prediction ${options.verify} as verified`);
        return;
      }

      if (options.falsify) {
        await tracker.updateStatus(options.falsify, 'falsified', 0.0);
        console.log(`✗ Marked prediction ${options.falsify} as falsified`);
        return;
      }

      const predictions = options.author
        ? await tracker.getByAuthor(options.author)
        : await tracker.getPending();

      console.log(
        `\n🔮 ${options.author ? `Predictions by ${options.author}` : 'Pending Predictions'}:\n`
      );

      predictions.slice(0, 20).forEach((p, i) => {
        const statusEmoji =
          {
            verified: '✓',
            falsified: '✗',
            'partially-verified': '~',
            pending: '⏳',
            'too-early': '⏳',
            unfalsifiable: '?',
            ambiguous: '?',
          }[p.status || 'too-early'] || '⏳';

        console.log(`${i + 1}. ${statusEmoji} [${p.topic}] ${p.author}`);
        console.log(`   "${p.text.slice(0, 80)}${p.text.length > 80 ? '...' : ''}"`);
        console.log(
          `   Made: ${new Date(p.madeAt).toISOString().split('T')[0]} | Timeframe: ${p.timeframe} | Confidence: ${(p.confidence * 100).toFixed(0)}%`
        );
        console.log();
      });
    });
  });

program
  .command('digest')
  .description('Generate or retrieve digest')
  .option('-l, --latest', 'Show latest digest')
  .option('-g, --generate', 'Generate new digest')
  .option('-d, --days <number>', 'Lookback days for new digest', '7')
  .option('-o, --output <file>', 'Output to file')
  .action(async (options) => {
    const pool = createDatabasePool(config.dbUrl);
    const synthesisStore = new SynthesisStore(pool);
    const resources: Array<{ close: () => Promise<void> }> = [
      synthesisStore,
      { close: () => pool.end() },
    ];

    await withCleanup(resources, async () => {
      let digest: unknown;

      if (options.generate) {
        const runtime = createInferenceRuntime();
        const orchestrator = new AIIntelOrchestrator({
          ...config,
          pool,
          agent: runtime.agent,
          modelAttemptStore: runtime.store,
        });
        resources.push(orchestrator, runtime.store);

        const locked = await withAdvisoryLock(
          pool,
          'processSynthesize',
          async () => {
            console.log('Generating digest...');
            const result = await orchestrator.runSynthesis({
              lookbackDays: clampInt(options.days, 7, 1, 365),
              generateDigest: true,
            });
            return result.digest;
          },
          { wait: true }
        );
        digest = locked.value;
      } else {
        const latest = await synthesisStore.getLatest();
        digest = latest?.digest;
      }

      if (!digest) {
        console.log('No digest available. Run with --generate to create one.');
        return;
      }

      const digestContent =
        typeof digest === 'string'
          ? digest
          : typeof (digest as { markdown?: unknown }).markdown === 'string'
            ? (digest as { markdown: string }).markdown
            : String(digest);

      if (options.output) {
        const fs = await import('node:fs/promises');
        await fs.writeFile(options.output, digestContent);
        console.log(`Digest written to ${options.output}`);
      } else {
        console.log(digestContent);
      }
    });
  });

program
  .command('backfill-quotes')
  .description(
    'Recover exact original_quote spans for existing claims that lack them. Dry-run by default. Limit is unique content items (hard max 100); at most 20 missing-quote claims per content item.'
  )
  .requiredOption(
    '-l, --limit <number>',
    'Max unique content items to select (1..100). Required even for dry-run.'
  )
  .option(
    '--execute',
    'Perform provider-backed quote updates (default: dry-run, no provider/DB writes)'
  )
  .option(
    '--retry-failed',
    'Re-attempt claims whose latest stable receipt is no-match, rejected, or error (still skips successful updates)'
  )
  .action(async (options) => {
    const execute = Boolean(options.execute);
    const runtime = execute ? createInferenceRuntime() : null;
    try {
      const summary = await runQuoteBackfillCommand({
        connectionString: config.dbUrl,
        execute,
        limit: options.limit,
        retryFailed: Boolean(options.retryFailed),
        recoverer: runtime ? createRouterQuoteRecoverer(runtime.router) : undefined,
      });
      console.log(formatQuoteBackfillSummary(summary));
    } finally {
      if (runtime) {
        await runtime.store.close();
      }
    }
  });

// ===========================================================================
// RUN
// ===========================================================================

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

function safeErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : 'Command failed';
  if (/postgresql:\/\//i.test(message) || /DATABASE_URL/i.test(message)) {
    return 'Command failed';
  }
  return message;
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  await program.parseAsync(argv);
}

if (isMainModule()) {
  runCli().catch((err) => {
    console.error(safeErrorMessage(err));
    process.exitCode = 1;
  });
}
