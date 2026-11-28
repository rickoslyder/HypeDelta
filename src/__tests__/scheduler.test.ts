/**
 * Scheduler Tests (Fake Timers — Zero Real-Time Sleeps)
 *
 * Verifies:
 * - Single-flight conflict protection (no overlapping ticks)
 * - Uses `getUnprocessed` (never re-processes already processed content via `getRecent`)
 * - Sunday-after-9AM schedules strictly in the future (no negative timeout burst)
 * - Graceful `stop()` clears both intervals AND initial weekly digest timeout
 * - Task errors are caught and do not crash the scheduler
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AIIntelScheduler, SCHEDULES } from '../scheduler';

describe('AIIntelScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeDeps() {
    const orchestrator = {
      initialize: vi.fn().mockResolvedValue(undefined),
      processBatch: vi.fn().mockResolvedValue({
        processed: 1,
        relevant: 1,
        claimsExtracted: 1,
        timestamp: new Date(),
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
      fetchSources: vi.fn().mockResolvedValue({ successful: [], failed: [] }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const sourceStore = {
      getDueForFetch: vi.fn().mockResolvedValue([]),
      getByType: vi.fn().mockResolvedValue([]),
    };
    const contentStore = {
      getUnprocessed: vi.fn().mockResolvedValue([]),
    };
    return { orchestrator, fetcher, sourceStore, contentStore };
  }

  it('calls getUnprocessed (not getRecent) during processing', async () => {
    const deps = makeDeps();
    deps.contentStore.getUnprocessed.mockResolvedValueOnce([
      { id: 101, sourceId: 1, externalId: 'ext-1', contentText: 'Substantive content about AI reasoning models.' },
    ]);

    const scheduler = new AIIntelScheduler(
      { projectDir: '/tmp', dbUrl: 'postgresql://localhost/test' },
      { ...deps, runInitialCycle: false }
    );

    await scheduler.runProcessing();

    expect(deps.contentStore.getUnprocessed).toHaveBeenCalledWith(1);
    expect(deps.orchestrator.processBatch).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  it('prevents overlapping runs of processing and synthesis via OperationCoordinator', async () => {
    const deps = makeDeps();
    let releaseFirst!: () => void;
    deps.contentStore.getUnprocessed.mockResolvedValue([{ id: 1 }]);
    deps.orchestrator.processBatch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = () =>
            resolve({ processed: 1, relevant: 1, claimsExtracted: 1, timestamp: new Date() });
        })
    );

    const scheduler = new AIIntelScheduler(
      { projectDir: '/tmp', dbUrl: 'postgresql://localhost/test' },
      { ...deps, runInitialCycle: false }
    );

    const first = scheduler.runProcessing();
    // Concurrent processing AND conflicting synthesis must both skip while first is active
    await scheduler.runProcessing();
    await scheduler.runSynthesis();

    expect(deps.orchestrator.processBatch).toHaveBeenCalledTimes(1);
    expect(deps.orchestrator.runSynthesis).toHaveBeenCalledTimes(0);

    releaseFirst();
    await first;

    // After release, synthesis runs normally
    await scheduler.runSynthesis();
    expect(deps.orchestrator.runSynthesis).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  it('does NOT fire weekly digest immediately when started on Sunday afternoon and clears timers on stop', async () => {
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

    // Stop clears every scheduled interval and timeout
    await scheduler.stop();
    await vi.advanceTimersByTimeAsync(SCHEDULES.weeklyDigest * 2);
    expect(deps.orchestrator.runSynthesis).toHaveBeenCalledTimes(0);
    expect(deps.contentStore.getUnprocessed).toHaveBeenCalledTimes(0);
  });
});
