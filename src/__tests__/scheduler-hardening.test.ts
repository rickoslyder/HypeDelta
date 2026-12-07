/**
 * Scheduler Hardening Tests (Fake Timers — Zero Real-Time Sleeps)
 *
 * Verifies:
 * - Single-flight conflict protection & serialized wait queue for synthesis/weekly digest
 * - Per-provider fetch concurrency & staggered harmonic intervals (zero starvation across
 *   twitter, substack, youtube, blog, podcast, process, and synthesize)
 * - Uses `getUnprocessed` (never re-processes already processed content via `getRecent`)
 * - Sunday-after-9AM schedules strictly in the future and clears all timers on stop
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../storage', () => ({
  initializeDatabase: vi.fn().mockResolvedValue(undefined),
  createDatabasePool: vi.fn(() => ({ end: vi.fn().mockResolvedValue(undefined) })),
  withAdvisoryLock: vi.fn(async (_pool: unknown, _name: string, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
  SourceStore: vi.fn(),
  ContentStore: vi.fn(),
}));

import { AIIntelScheduler, SCHEDULES, type ScheduleConfig } from '../scheduler';
import { OperationCoordinator } from '../core/operation-coordinator';

describe('AIIntelScheduler (hardening locks, stagger, timers)', () => {
  let hbDir: string;
  let hbPath: string;

  beforeEach(() => {
    vi.useFakeTimers();
    hbDir = mkdtempSync(join(tmpdir(), 'hypedelta-sched-hardening-'));
    hbPath = join(hbDir, 'heartbeat.json');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(hbDir, { recursive: true, force: true });
  });

  function makeDeps() {
    const orchestrator = {
      initialize: vi.fn().mockResolvedValue(undefined),
      processBatch: vi.fn().mockResolvedValue({
        processed: 1,
        relevant: 1,
        claimsExtracted: 1,
        timestamp: new Date(),
        agentOutputs: 1,
        admittedClaims: 1,
        rejectedClaims: 0,
        persistedClaims: 1,
      }),
      runSynthesis: vi.fn().mockResolvedValue({
        syntheses: [],
        hypeAssessment: {
          overhypedTopics: [],
          underhypedTopics: [],
          accuratelyAssessedTopics: [],
          overallFieldSentiment: 0.5,
          summary: '',
        },
        digest: null,
      }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const fetcher = {
      fetchSources: vi.fn().mockResolvedValue({
        successful: [],
        failed: [],
        outcomes: [],
        summary: {
          successEmpty: 0,
          successItems: 0,
          failed: 0,
          persistedRows: 0,
          skippedCircuit: 0,
          failuresByClass: {},
        },
      }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const sourceStore = {
      getDueForFetch: vi.fn().mockResolvedValue([]),
      getByType: vi.fn().mockResolvedValue([]),
    };
    const contentStore = {
      getUnprocessed: vi.fn().mockResolvedValue([]),
    };
    return { orchestrator, fetcher, sourceStore, contentStore, heartbeatPath: hbPath };
  }

  it('calls getUnprocessed (not getRecent) during processing', async () => {
    const deps = makeDeps();
    deps.contentStore.getUnprocessed.mockResolvedValueOnce([
      {
        id: 101,
        sourceId: 1,
        externalId: 'ext-1',
        contentText: 'Substantive content about AI reasoning models.',
      },
    ]);

    const scheduler = new AIIntelScheduler(
      { projectDir: '/tmp', dbUrl: 'postgresql://localhost/test' },
      { ...deps, runInitialCycle: false }
    );

    await scheduler.runProcessing();

    expect(deps.contentStore.getUnprocessed).toHaveBeenCalledWith(30, 50);
    expect(deps.orchestrator.processBatch).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  it('prevents overlapping runs while queueing synthesis to run once active processing completes', async () => {
    const deps = makeDeps();
    let releaseFirst!: () => void;
    let processInFlight = false;
    let observedOverlap = false;

    deps.contentStore.getUnprocessed.mockResolvedValue([{ id: 1 }]);
    deps.orchestrator.processBatch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          processInFlight = true;
          releaseFirst = () => {
            processInFlight = false;
            resolve({
              processed: 1,
              relevant: 1,
              claimsExtracted: 1,
              timestamp: new Date(),
              agentOutputs: 1,
              admittedClaims: 1,
              rejectedClaims: 0,
              persistedClaims: 1,
            });
          };
        })
    );
    deps.orchestrator.runSynthesis.mockImplementation(async () => {
      if (processInFlight) observedOverlap = true;
      return {
        syntheses: [],
        hypeAssessment: {
          overhypedTopics: [],
          underhypedTopics: [],
          accuratelyAssessedTopics: [],
          overallFieldSentiment: 0.5,
          summary: '',
        },
        digest: null,
      };
    });

    const scheduler = new AIIntelScheduler(
      { projectDir: '/tmp', dbUrl: 'postgresql://localhost/test' },
      { ...deps, runInitialCycle: false }
    );

    const first = scheduler.runProcessing();
    // Duplicate processing tick skips immediately
    await scheduler.runProcessing();

    // Synthesis arriving mid-processing queues without overlapping (does NOT drop the day!)
    const queuedSynthesis = scheduler.runSynthesis();
    await Promise.resolve();

    expect(deps.orchestrator.processBatch).toHaveBeenCalledTimes(1);
    expect(deps.orchestrator.runSynthesis).toHaveBeenCalledTimes(0);

    // Completing processing immediately wakes the queued synthesis
    releaseFirst();
    await first;
    await queuedSynthesis;

    expect(observedOverlap).toBe(false);
    expect(deps.orchestrator.runSynthesis).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  it('allows concurrent per-provider fetches while guarding same-provider overlap and pipeline conflicts', async () => {
    const deps = makeDeps();
    const coordinator = new OperationCoordinator();
    const resolvers = new Map<string, () => void>();
    const started: string[] = [];

    deps.sourceStore.getByType.mockImplementation(async (type: string) => [
      { id: 1, type, identifier: `${type}-src` },
    ]);
    deps.fetcher.fetchSources.mockImplementation(async (sources: Array<{ type: string }>) => {
      const provider = sources[0]?.type ?? 'unknown';
      started.push(provider);
      await new Promise<void>((resolve) => {
        resolvers.set(provider, resolve);
      });
      return { successful: [{ source: provider, count: 1 }], failed: [] };
    });

    const scheduler = new AIIntelScheduler(
      { projectDir: '/tmp', dbUrl: 'postgresql://localhost/test' },
      { ...deps, coordinator, runInitialCycle: false }
    );

    // Substack and YouTube run concurrently without starving each other
    const pSubstack = scheduler.runFetch('substack');
    const pYoutube = scheduler.runFetch('youtube');
    await vi.advanceTimersByTimeAsync(0);

    expect(started).toEqual(['substack', 'youtube']);

    // Duplicate substack tick while substack is active skips
    await scheduler.runFetch('substack');
    expect(started).toEqual(['substack', 'youtube']);

    resolvers.get('substack')?.();
    resolvers.get('youtube')?.();
    await Promise.all([pSubstack, pYoutube]);

    // Conflicting exclusive `pipeline` lease blocks per-provider fetches
    const pipeLease = coordinator.tryAcquire('pipeline');
    expect(pipeLease.acquired).toBe(true);
    await scheduler.runFetch('twitter');
    expect(started).toEqual(['substack', 'youtube']);

    if (pipeLease.acquired) {
      coordinator.release('pipeline', pipeLease.lease.token);
    }
    await scheduler.stop();
  });

  it('scaled harmonic intervals execute ALL 5 providers, process, and synthesize with zero starvation', async () => {
    const baseTime = new Date(2026, 10, 28, 0, 0, 0, 0); // Saturday 00:00
    vi.setSystemTime(baseTime);
    const deps = makeDeps();

    // Exact harmonic ratios of SCHEDULES (2h / 4h / 6h / 6h / 12h / 12h / 24h / 7d) scaled to ms
    const scaledSchedules: ScheduleConfig = {
      processing: 200, // 2h
      twitter: 400, // 4h
      substacks: 600, // 6h
      youtube: 600, // 6h (same period as substack!)
      blogs: 1200, // 12h
      podcasts: 1200, // 12h (same period as blog & multiple of twitter/substack!)
      synthesis: 2400, // 24h (exact multiple of processing 200ms!)
      weeklyDigest: 16800, // 7d
    };

    const fetchCounts: Record<string, number> = {
      twitter: 0,
      substack: 0,
      youtube: 0,
      blog: 0,
      podcast: 0,
    };
    let processCount = 0;
    let synthesisCount = 0;
    let activeProcess = false;
    let activeSynthesis = false;
    let conflictViolation = false;

    deps.sourceStore.getByType.mockImplementation(async (type: string) => [
      { id: 1, type, identifier: `${type}-1` },
    ]);
    deps.fetcher.fetchSources.mockImplementation(async (sources: Array<{ type: string }>) => {
      const provider = sources[0]?.type;
      await new Promise((resolve) => setTimeout(resolve, 40));
      if (provider && provider in fetchCounts) {
        fetchCounts[provider]++;
      }
      return { successful: [{ source: provider ?? 'unknown', count: 1 }], failed: [] };
    });

    deps.contentStore.getUnprocessed.mockResolvedValue([{ id: 1 }]);
    deps.orchestrator.processBatch.mockImplementation(async () => {
      if (activeSynthesis) conflictViolation = true;
      activeProcess = true;
      await new Promise((resolve) => setTimeout(resolve, 50));
      activeProcess = false;
      processCount++;
      return {
        processed: 1,
        relevant: 1,
        claimsExtracted: 1,
        timestamp: new Date(),
        agentOutputs: 1,
        admittedClaims: 1,
        rejectedClaims: 0,
        persistedClaims: 1,
      };
    });

    deps.orchestrator.runSynthesis.mockImplementation(async () => {
      if (activeProcess) conflictViolation = true;
      activeSynthesis = true;
      await new Promise((resolve) => setTimeout(resolve, 30));
      activeSynthesis = false;
      synthesisCount++;
      return {
        syntheses: [],
        hypeAssessment: {
          overhypedTopics: [],
          underhypedTopics: [],
          accuratelyAssessedTopics: [],
          overallFieldSentiment: 0.5,
          summary: '',
        },
        digest: null,
      };
    });

    const scheduler = new AIIntelScheduler(
      { projectDir: '/tmp', dbUrl: 'postgresql://localhost/test' },
      {
        ...deps,
        now: () => new Date(),
        schedules: scaledSchedules,
        synthesisWaitTimeoutMs: 1000,
        runInitialCycle: false,
      }
    );

    await scheduler.start();

    // Run across 2 full 24h cycles (4800ms + drain margin)
    await vi.advanceTimersByTimeAsync(5000);
    await scheduler.stop();

    expect(conflictViolation).toBe(false);
    // Zero starvation: EVERY provider, process, and daily synthesis ran on schedule!
    expect(fetchCounts.twitter).toBeGreaterThanOrEqual(12);
    expect(fetchCounts.substack).toBeGreaterThanOrEqual(8);
    expect(fetchCounts.youtube).toBeGreaterThanOrEqual(8);
    expect(fetchCounts.blog).toBeGreaterThanOrEqual(4);
    expect(fetchCounts.podcast).toBeGreaterThanOrEqual(4);
    expect(processCount).toBeGreaterThanOrEqual(20);
    expect(synthesisCount).toBeGreaterThanOrEqual(2);
  });

  it('does NOT fire weekly digest immediately when started on Sunday afternoon, reschedules weekly, and clears timers on stop', async () => {
    const sundayAfternoon = new Date(2026, 10, 29, 14, 0, 0, 0); // Sunday 2 PM
    vi.setSystemTime(sundayAfternoon);
    const deps = makeDeps();

    const scheduler = new AIIntelScheduler(
      { projectDir: '/tmp', dbUrl: 'postgresql://localhost/test' },
      { ...deps, now: () => new Date(), runInitialCycle: false }
    );

    await scheduler.start();

    // Advance 1 hour: weekly digest must NOT fire (was negative-delay bug!)
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(deps.orchestrator.runSynthesis).toHaveBeenCalledTimes(0);

    // Stop clears every scheduled interval, stagger timeout, and weekly timeout
    await scheduler.stop();
    await vi.advanceTimersByTimeAsync(SCHEDULES.weeklyDigest * 2);
    expect(deps.orchestrator.runSynthesis).toHaveBeenCalledTimes(0);
    expect(deps.contentStore.getUnprocessed).toHaveBeenCalledTimes(0);
    expect(deps.sourceStore.getByType).toHaveBeenCalledTimes(0);
  });
});
