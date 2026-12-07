/**
 * Core Invariants, Property & Chaos Tests
 *
 * Randomized property-style verification of pure functional core modules:
 * - Canonical enum normalization, author buckets, falsy-zero safety
 * - Prediction lifecycle transition matrix & outcome classification
 * - OperationCoordinator mutual exclusion, symmetry, and generation-fenced release
 * - Weekly scheduler timing across clock skew, Sunday-after-9AM, and year boundaries
 * - Filter assessment & claim normalization under hostile/malformed LLM outputs
 */

import { describe, it, expect } from 'vitest';
import {
  LAB_CATEGORIES,
  CRITIC_CATEGORIES,
  PREDICTION_LIFECYCLE_STATES,
  PREDICTION_TRANSITION_EVENTS,
  PREDICTION_TRANSITION_TABLE,
  OPERATION_IDS,
  OPERATION_CONFLICT_TABLE,
  OPERATION_SLOT_STATES,
  OPERATION_SLOT_EVENTS,
  OPERATION_SLOT_TRANSITIONS,
  OperationCoordinator,
  operationsConflict,
  transitionOperationSlot,
  canTransitionOperationSlot,
  classifyAuthorBucket,
  classifySentiment,
  safeBullishness,
  computeHypeDelta,
  computeClaimDistribution,
  clampScore,
  clampInt,
  normalizeTopic,
  normalizeClaimType,
  normalizeStance,
  normalizePredictionStatus,
  classifyPredictionOutcome,
  calculatePredictionStats,
  buildResearcherLeaderboard,
  transitionPredictionState,
  isResolvedLifecycleState,
  computeNextWeeklyRun,
  applyFilterAssessments,
  normalizeClaimRecords,
  extractBatchContentIds,
  parseJsonFromLlmOutput,
  formatRelativeTime,
  safeDecodePathSegment,
  safeCosineSimilarity,
  normalizeChunkOptions,
  type OperationId,
} from '../core';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Core enums, scoring & falsy-zero boundary invariants', () => {
  it('classifies every canonical lab and critic category consistently', () => {
    for (const cat of LAB_CATEGORIES) {
      expect(classifyAuthorBucket(cat)).toBe('lab');
      expect(classifyAuthorBucket(`  ${cat.toUpperCase()}  `)).toBe('lab');
    }
    for (const cat of CRITIC_CATEGORIES) {
      expect(classifyAuthorBucket(cat)).toBe('critic');
      expect(classifyAuthorBucket(cat.toUpperCase())).toBe('critic');
    }
    expect(classifyAuthorBucket('independent')).toBe('independent');
    expect(classifyAuthorBucket(null)).toBe('independent');
    expect(classifyAuthorBucket(undefined)).toBe('independent');
    expect(classifyAuthorBucket('unknown-future-enum')).toBe('independent');
  });

  it('preserves explicit 0 bullishness without falsy fallback to 0.5', () => {
    expect(safeBullishness(0)).toBe(0);
    expect(safeBullishness('0')).toBe(0);
    expect(classifySentiment(0)).toBe('bearish');
    expect(classifySentiment(0.4)).toBe('neutral');
    expect(classifySentiment(0.6)).toBe('neutral');
    expect(classifySentiment(0.61)).toBe('bullish');
    expect(safeBullishness(null)).toBe(0.5);
    expect(safeBullishness(undefined)).toBe(0.5);
    expect(safeBullishness(Number.NaN)).toBe(0.5);
    expect(safeBullishness(Number.POSITIVE_INFINITY)).toBe(0.5);
    expect(clampScore(-5, 0.5)).toBe(0);
    expect(clampScore(99, 0.5)).toBe(1);
  });

  it('property: hype delta stays strictly in [-1, 1] and never NaN over 500 random samples', () => {
    const rng = mulberry32(42);
    for (let trial = 0; trial < 500; trial++) {
      const nLab = Math.floor(rng() * 12);
      const nCritic = Math.floor(rng() * 12);
      const lab = Array.from({ length: nLab }, () =>
        rng() < 0.1 ? null : rng() < 0.1 ? Number.NaN : rng() * 1.4 - 0.2
      );
      const critic = Array.from({ length: nCritic }, () =>
        rng() < 0.1 ? undefined : rng() * 1.4 - 0.2
      );
      const res = computeHypeDelta(lab, critic);
      expect(Number.isFinite(res.delta)).toBe(true);
      expect(res.delta).toBeGreaterThanOrEqual(-1);
      expect(res.delta).toBeLessThanOrEqual(1);
      expect(res.labSentiment).toBeGreaterThanOrEqual(0);
      expect(res.labSentiment).toBeLessThanOrEqual(1);
      expect(res.criticSentiment).toBeGreaterThanOrEqual(0);
      expect(res.criticSentiment).toBeLessThanOrEqual(1);
      expect(res.confidence).toBeGreaterThanOrEqual(0);
      expect(res.confidence).toBeLessThanOrEqual(1);
    }
  });

  it('property: claim distribution never yields NaN even on empty/zero/negative counts', () => {
    expect(computeClaimDistribution([])).toEqual([]);
    expect(computeClaimDistribution([{ topic: 'agents', claimCount: 0 }])).toEqual([
      { topic: 'agents', claimCount: 0, percentage: 0 },
    ]);
    expect(
      computeClaimDistribution([
        { topic: 'a', claimCount: -10 },
        { topic: 'b', claimCount: Number.NaN },
      ])
    ).toEqual([
      { topic: 'a', claimCount: 0, percentage: 0 },
      { topic: 'b', claimCount: 0, percentage: 0 },
    ]);
  });

  it('handles hostile enum/int/path boundary inputs safely', () => {
    expect(normalizeTopic(null)).toBe('general');
    expect(normalizeTopic('REASONING')).toBe('reasoning');
    expect(normalizeTopic('not-a-topic')).toBe('general');
    expect(normalizeClaimType(123)).toBe('opinion');
    expect(normalizeStance('BEARISH')).toBe('bearish');
    expect(normalizePredictionStatus('failed')).toBe('falsified');
    expect(normalizePredictionStatus('pending')).toBe('too-early');
    expect(normalizePredictionStatus('unknown')).toBeNull();
    expect(clampInt('abc', 30, 1, 365)).toBe(30);
    expect(clampInt(-50, 30, 1, 365)).toBe(1);
    expect(clampInt(9999, 30, 1, 365)).toBe(365);
    expect(safeDecodePathSegment('%E0%A4%A')).toBeNull();
    expect(safeDecodePathSegment('ai%20safety')).toBe('ai safety');
  });
});

describe('Prediction lifecycle state machine & accuracy invariants', () => {
  it('transition table is total and protects resolved verdicts until reopened', () => {
    expect(PREDICTION_TRANSITION_TABLE).toHaveLength(
      PREDICTION_LIFECYCLE_STATES.length * PREDICTION_TRANSITION_EVENTS.length
    );

    for (const state of PREDICTION_LIFECYCLE_STATES) {
      for (const event of PREDICTION_TRANSITION_EVENTS) {
        const rule = transitionPredictionState(state, event);
        if (isResolvedLifecycleState(state) && event !== 'reopen') {
          expect(rule.allowed).toBe(false);
          expect(rule.next).toBe(state);
        }
        if (isResolvedLifecycleState(state) && event === 'reopen') {
          expect(rule.allowed).toBe(true);
          expect(rule.next).toBe('unreviewed');
          expect(rule.resolved).toBe(false);
        }
      }
    }
  });

  it('fixes falsy-zero accuracy and falsified status bucketing bugs', () => {
    expect(classifyPredictionOutcome('verified', 0)).toBe('incorrect');
    expect(classifyPredictionOutcome('verified', 0.29)).toBe('incorrect');
    expect(classifyPredictionOutcome('verified', 0.5)).toBe('partial');
    expect(classifyPredictionOutcome('verified', 0.7)).toBe('correct');
    expect(classifyPredictionOutcome('falsified', 0)).toBe('incorrect');
    expect(classifyPredictionOutcome('falsified', null)).toBe('incorrect');
    expect(classifyPredictionOutcome('too-early', null)).toBe('pending');
    expect(classifyPredictionOutcome(null, null)).toBe('pending');
    expect(classifyPredictionOutcome('partially-verified', 0.5)).toBe('partial');
    expect(classifyPredictionOutcome('unfalsifiable', null)).toBe('inconclusive');
    expect(classifyPredictionOutcome('ambiguous', null)).toBe('inconclusive');

    const stats = calculatePredictionStats([
      { status: null, accuracy_score: null, author: 'alice' },
      { status: 'too-early', accuracy_score: null, author: 'alice' },
      { status: 'verified', accuracy_score: 0.9, author: 'alice' },
      { status: 'verified', accuracy_score: 0, author: 'alice' },
      { status: 'falsified', accuracy_score: 0, author: 'bob' },
      { status: 'falsified', accuracy_score: null, author: 'bob' },
      { status: 'unfalsifiable', accuracy_score: null, author: 'carol' },
    ]);

    expect(stats.total).toBe(7);
    expect(stats.pending).toBe(2);
    expect(stats.correct).toBe(1);
    expect(stats.incorrect).toBe(3);
    expect(stats.inconclusive).toBe(1);
    expect(stats.accuracyRate).toBeCloseTo(1 / 4, 6);

    const board = buildResearcherLeaderboard([
      { status: 'verified', accuracy_score: 0.9, author: 'alice' },
      { status: 'verified', accuracy_score: 0, author: 'alice' },
      { status: 'falsified', accuracy_score: 0, author: 'bob' },
      { status: 'falsified', accuracy_score: null, author: 'bob' },
    ]);
    expect(board).toEqual([
      { author: 'alice', correct: 1, total: 2, accuracy: 0.5 },
      { author: 'bob', correct: 0, total: 2, accuracy: 0 },
    ]);
  });
});

describe('OperationCoordinator mutual exclusion & generation fencing (property chaos)', () => {
  it('conflict table is reflexive, symmetric, and pipeline-exclusive', () => {
    expect(OPERATION_CONFLICT_TABLE).toHaveLength(OPERATION_IDS.length * OPERATION_IDS.length);
    for (const a of OPERATION_IDS) {
      expect(operationsConflict(a, a)).toBe(true);
      expect(operationsConflict('pipeline', a)).toBe(true);
      expect(operationsConflict(a, 'pipeline')).toBe(true);
      for (const b of OPERATION_IDS) {
        expect(operationsConflict(a, b)).toBe(operationsConflict(b, a));
      }
    }
  });

  it('drives OperationCoordinator slot transitions directly from OPERATION_SLOT_TRANSITIONS', () => {
    expect(OPERATION_SLOT_TRANSITIONS).toHaveLength(
      OPERATION_SLOT_STATES.length * OPERATION_SLOT_EVENTS.length
    );

    for (const rule of OPERATION_SLOT_TRANSITIONS) {
      expect(transitionOperationSlot(rule.from, rule.event)).toEqual(rule);
      expect(canTransitionOperationSlot(rule.from, rule.event)).toBe(rule.allowed);
    }

    const coord = new OperationCoordinator();
    expect(coord.markTerminating('fetch', 1)).toBe(false); // idle + timeout disallowed
    expect(coord.release('fetch', 1)).toBe(false); // idle + release disallowed

    const acq = coord.tryAcquire('fetch', 100);
    expect(acq.acquired).toBe(true);
    if (!acq.acquired) return;
    expect(coord.getLease('fetch')?.state).toBe('running');
    expect(coord.markTerminating('fetch', acq.lease.token)).toBe(true);
    expect(coord.getLease('fetch')?.state).toBe('terminating');
    // Second timeout while already terminating is disallowed
    expect(coord.markTerminating('fetch', acq.lease.token)).toBe(false);
    // Re-acquiring while terminating is disallowed
    expect(coord.tryAcquire('fetch', 200).acquired).toBe(false);
    // Release transitions terminating -> idle
    expect(coord.release('fetch', acq.lease.token)).toBe(true);
    expect(coord.isRunning('fetch')).toBe(false);
  });

  it('property: 2,000 random acquire/timeout/stale-release interleavings never violate mutual exclusion', () => {
    const rng = mulberry32(1337);
    const coord = new OperationCoordinator();
    const knownTokens: Array<{ op: OperationId; token: number }> = [];

    for (let step = 0; step < 2000; step++) {
      const op = OPERATION_IDS[Math.floor(rng() * OPERATION_IDS.length)];
      const roll = rng();

      if (roll < 0.45) {
        const res = coord.tryAcquire(op, step);
        if (res.acquired) {
          knownTokens.push({ op, token: res.lease.token });
        }
      } else if (roll < 0.7) {
        // Attempt timeout with a possibly stale token
        const pick = knownTokens[Math.floor(rng() * knownTokens.length)];
        if (pick) coord.markTerminating(pick.op, pick.token);
      } else {
        // Attempt release with a possibly stale token (simulating late child close)
        const pick = knownTokens[Math.floor(rng() * knownTokens.length)];
        if (pick) coord.release(pick.op, pick.token);
      }

      // INVARIANT: No two active leases ever conflict with each other
      const active = coord.getRunningOperations();
      for (let i = 0; i < active.length; i++) {
        for (let j = i + 1; j < active.length; j++) {
          expect(operationsConflict(active[i], active[j])).toBe(false);
        }
      }
    }
  });
});

describe('Scheduler weekly timing & clock skew invariants', () => {
  it('always schedules strictly in the future, including Sunday after 9:00 AM', () => {
    // Sunday at 09:00:00.000 -> next Sunday (+7d)
    const exactSunday = new Date(2026, 10, 29, 9, 0, 0, 0);
    expect(exactSunday.getDay()).toBe(0);
    const r1 = computeNextWeeklyRun(exactSunday, 0, 9);
    expect(r1.delayMs).toBeGreaterThan(0);
    expect(r1.nextRunAt.getDay()).toBe(0);
    expect(r1.nextRunAt.getHours()).toBe(9);
    expect(r1.nextRunAt.getTime()).toBeGreaterThan(exactSunday.getTime());

    // Sunday at 15:30 -> next Sunday (+6d 17.5h), NEVER negative!
    const sundayAfternoon = new Date(2026, 10, 29, 15, 30, 0, 0);
    const r2 = computeNextWeeklyRun(sundayAfternoon, 0, 9);
    expect(r2.delayMs).toBeGreaterThan(0);
    expect(r2.delayMs).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000);
    expect(r2.nextRunAt.getDay()).toBe(0);

    // Property across every day & hour of a full year
    const base = new Date(2026, 0, 1, 0, 0, 0, 0);
    for (let dayOffset = 0; dayOffset < 366; dayOffset++) {
      for (const hour of [0, 8, 9, 10, 23]) {
        const probe = new Date(base.getTime());
        probe.setDate(base.getDate() + dayOffset);
        probe.setHours(hour, 15, 0, 0);
        const res = computeNextWeeklyRun(probe, 0, 9);
        expect(res.delayMs).toBeGreaterThan(0);
        expect(res.delayMs).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000 + 3600 * 1000);
        expect(res.nextRunAt.getDay()).toBe(0);
        expect(res.nextRunAt.getHours()).toBe(9);
      }
    }
  });

  it('handles non-finite or out-of-range targetDayOfWeek safely in computeNextWeeklyRun', () => {
    const wed = new Date(2026, 10, 25, 12, 0, 0, 0);
    for (const badDay of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 14]) {
      const res = computeNextWeeklyRun(wed, badDay, 9);
      expect(Number.isFinite(res.delayMs)).toBe(true);
      expect(res.delayMs).toBeGreaterThan(0);
      expect(Number.isNaN(res.nextRunAt.getTime())).toBe(false);
    }
    expect(computeNextWeeklyRun(wed, Number.NaN, 9).nextRunAt.getDay()).toBe(0);
  });

  it('handles future clock skew in formatRelativeTime safely', () => {
    const now = new Date('2026-11-28T12:00:00Z');
    expect(formatRelativeTime('2026-11-28T12:05:00Z', now)).toBe('Just now');
    expect(formatRelativeTime('not-a-date', now)).toBe('Unknown');
    expect(formatRelativeTime('2026-11-28T10:00:00Z', now)).toBe('2 hours ago');
  });
});

describe('Pipeline pure normalization under messy LLM & vector boundaries', () => {
  it('handles out-of-order/sparse/malformed filter assessments and claim records', () => {
    const batch = [{ id: 10 }, { id: 20 }, { id: 30 }];
    const filtered = applyFilterAssessments(batch, {
      assessments: [
        { idx: 2, relevance: 0.9, topic: 'AGENTS', authorCategory: 'anthropic' },
        { idx: 0, relevance: 0.1, topic: 'noise' },
        null,
        { idx: 1, relevance: Number.NaN, topic: 'reasoning' },
      ],
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].id).toBe(30);
    expect(filtered[0].topic).toBe('agents');
    expect(filtered[0].authorCategory).toBe('lab-researcher');

    const claims = normalizeClaimRecords(
      {
        claims: [
          null,
          {
            contentId: 30,
            text: 'Fallback text field',
            claimType: 'UNKNOWN_ENUM',
            topic: 'INVALID',
            stance: 'SUPER_BULLISH',
            bullishness: 9.5,
            confidence: -3,
            relatedTo: ['ok', 42, null],
            author: 'Dario',
          },
        ],
      },
      () => 'id-1',
      new Date('2026-01-01T00:00:00Z')
    );
    expect(claims).toHaveLength(1);
    expect(claims[0].claimText).toBe('Fallback text field');
    expect(claims[0].claimType).toBe('opinion');
    expect(claims[0].topic).toBe('general');
    expect(claims[0].stance).toBe('neutral');
    expect(claims[0].bullishness).toBe(1);
    expect(claims[0].confidence).toBe(0);
    expect(claims[0].relatedTo).toEqual(['ok']);
    expect(claims[0].author).toBe('Dario');
  });

  it('deduplicates positive integer batch IDs and handles hostile JSON/chunk/vector inputs', () => {
    expect(extractBatchContentIds([{ id: 1 }, { id: 1 }, { id: 'str' }, { id: -5 }, { id: 0 }, { id: 2.5 }, { id: 3 }])).toEqual([1, 3]);
    expect(parseJsonFromLlmOutput('')).toEqual({ raw: '' });
    expect(parseJsonFromLlmOutput('```json\n{broken}\n```')).toEqual({ raw: '```json\n{broken}\n```' });
    expect(safeCosineSimilarity([], [])).toBe(0);
    expect(normalizeChunkOptions({ maxChunkSize: -10, overlap: 999 })).toEqual({
      maxChunkSize: 1,
      overlap: 0,
      step: 1,
    });
  });
});
