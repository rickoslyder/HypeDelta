/**
 * Canonical Prediction Lifecycle State Machine & Outcome Classifier
 *
 * Single source of truth for prediction status transitions and accuracy bucketing.
 * The finite transition table `PREDICTION_TRANSITION_TABLE` is exported directly
 * to Lean 4 (`formal/lean/HypeDelta/GeneratedTables.lean`) for machine-checked proofs.
 */

import { normalizePredictionStatus, type PredictionStatus } from './enums';

// ============================================================================
// FINITE LIFECYCLE DOMAIN (EXPORTED TO LEAN 4)
// ============================================================================

export const PREDICTION_LIFECYCLE_STATES = [
  'unreviewed',
  'too-early',
  'verified',
  'falsified',
  'partially-verified',
  'unfalsifiable',
  'ambiguous',
] as const;
export type PredictionLifecycleState = (typeof PREDICTION_LIFECYCLE_STATES)[number];

export const PREDICTION_TRANSITION_EVENTS = [
  'mark_verified',
  'mark_falsified',
  'mark_partial',
  'mark_too_early',
  'mark_unfalsifiable',
  'mark_ambiguous',
  'reopen',
] as const;
export type PredictionTransitionEvent = (typeof PREDICTION_TRANSITION_EVENTS)[number];

export type PredictionOutcomeBucket =
  | 'pending'
  | 'correct'
  | 'incorrect'
  | 'partial'
  | 'inconclusive';

export interface PredictionTransitionRule {
  readonly from: PredictionLifecycleState;
  readonly event: PredictionTransitionEvent;
  readonly allowed: boolean;
  readonly next: PredictionLifecycleState;
  readonly resolved: boolean;
}

const RESOLVED_STATES: ReadonlySet<PredictionLifecycleState> = new Set([
  'verified',
  'falsified',
  'partially-verified',
  'unfalsifiable',
  'ambiguous',
]);

const EVENT_TARGET: Record<PredictionTransitionEvent, PredictionLifecycleState> = {
  mark_verified: 'verified',
  mark_falsified: 'falsified',
  mark_partial: 'partially-verified',
  mark_too_early: 'too-early',
  mark_unfalsifiable: 'unfalsifiable',
  mark_ambiguous: 'ambiguous',
  reopen: 'unreviewed',
};

export function isResolvedLifecycleState(state: PredictionLifecycleState): boolean {
  return RESOLVED_STATES.has(state);
}

/**
 * Total, deterministic transition table over all (state, event) pairs (7 x 7 = 49 rows).
 *
 * Invariants (machine-checked in Lean 4):
 * - Pending states (`unreviewed`, `too-early`) can transition to any assessment verdict.
 * - Resolved verdicts (`verified`, `falsified`, `partially-verified`, `unfalsifiable`,
 *   `ambiguous`) cannot silently overwrite into another verdict without an explicit `reopen`.
 * - `reopen` from any resolved state returns to `unreviewed` (resolved = false).
 * - Disallowed transitions preserve `from` state unchanged.
 */
export const PREDICTION_TRANSITION_TABLE: readonly PredictionTransitionRule[] =
  PREDICTION_LIFECYCLE_STATES.flatMap((from) =>
    PREDICTION_TRANSITION_EVENTS.map((event): PredictionTransitionRule => {
      const isPending = !RESOLVED_STATES.has(from);
      if (event === 'reopen') {
        const allowed = RESOLVED_STATES.has(from) || from === 'too-early';
        const next: PredictionLifecycleState = allowed ? 'unreviewed' : from;
        return { from, event, allowed, next, resolved: RESOLVED_STATES.has(next) };
      }
      if (isPending) {
        const next = EVENT_TARGET[event];
        return { from, event, allowed: true, next, resolved: RESOLVED_STATES.has(next) };
      }
      return { from, event, allowed: false, next: from, resolved: RESOLVED_STATES.has(from) };
    })
  );

const TRANSITION_INDEX = new Map<string, PredictionTransitionRule>(
  PREDICTION_TRANSITION_TABLE.map((rule) => [`${rule.from}::${rule.event}`, rule])
);

export function toLifecycleState(status: string | null | undefined): PredictionLifecycleState {
  const normalized = normalizePredictionStatus(status);
  return normalized ?? 'unreviewed';
}

export function transitionPredictionState(
  currentStatus: string | null | undefined,
  event: PredictionTransitionEvent
): PredictionTransitionRule {
  const from = toLifecycleState(currentStatus);
  const rule = TRANSITION_INDEX.get(`${from}::${event}`);
  if (!rule) {
    throw new Error(`Missing transition rule for (${from}, ${event})`);
  }
  return rule;
}

export function statusToTransitionEvent(status: PredictionStatus): PredictionTransitionEvent {
  switch (status) {
    case 'verified':
      return 'mark_verified';
    case 'falsified':
      return 'mark_falsified';
    case 'partially-verified':
      return 'mark_partial';
    case 'too-early':
      return 'mark_too_early';
    case 'unfalsifiable':
      return 'mark_unfalsifiable';
    case 'ambiguous':
      return 'mark_ambiguous';
  }
}

// ============================================================================
// OUTCOME BUCKETING & STATS (FIXES FALSY-ZERO & ENUM-DRIFT BUGS)
// ============================================================================

export const CORRECT_ACCURACY_THRESHOLD = 0.7;
export const INCORRECT_ACCURACY_THRESHOLD = 0.3;

export function classifyPredictionOutcome(
  status: string | null | undefined,
  accuracyScore: number | null | undefined
): PredictionOutcomeBucket {
  const state = toLifecycleState(status);
  const hasScore = typeof accuracyScore === 'number' && Number.isFinite(accuracyScore);

  switch (state) {
    case 'unreviewed':
    case 'too-early':
      return 'pending';
    case 'falsified':
      return 'incorrect';
    case 'partially-verified':
      return 'partial';
    case 'unfalsifiable':
    case 'ambiguous':
      return 'inconclusive';
    case 'verified':
      if (!hasScore) return 'correct';
      if (accuracyScore >= CORRECT_ACCURACY_THRESHOLD) return 'correct';
      if (accuracyScore < INCORRECT_ACCURACY_THRESHOLD) return 'incorrect';
      return 'partial';
  }
}

export interface PredictionRecordLike {
  status: string | null | undefined;
  accuracy_score?: number | null;
  accuracyScore?: number | null;
  author?: string | null;
}

export interface PredictionSummaryStats {
  total: number;
  pending: number;
  resolved: number;
  correct: number;
  incorrect: number;
  partial: number;
  inconclusive: number;
  accuracyRate: number | null;
}

function getAccuracyScore(p: PredictionRecordLike): number | null {
  const val = p.accuracy_score !== undefined ? p.accuracy_score : p.accuracyScore;
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

export function calculatePredictionStats(
  predictions: readonly PredictionRecordLike[]
): PredictionSummaryStats {
  let pending = 0;
  let correct = 0;
  let incorrect = 0;
  let partial = 0;
  let inconclusive = 0;

  for (const p of predictions) {
    const bucket = classifyPredictionOutcome(p.status, getAccuracyScore(p));
    switch (bucket) {
      case 'pending':
        pending++;
        break;
      case 'correct':
        correct++;
        break;
      case 'incorrect':
        incorrect++;
        break;
      case 'partial':
        partial++;
        break;
      case 'inconclusive':
        inconclusive++;
        break;
    }
  }

  const scorable = correct + incorrect + partial;
  const resolved = scorable + inconclusive;

  return {
    total: predictions.length,
    pending,
    resolved,
    correct,
    incorrect,
    partial,
    inconclusive,
    accuracyRate: scorable > 0 ? correct / scorable : null,
  };
}

export interface ResearcherAccuracyEntry {
  author: string;
  correct: number;
  total: number;
  accuracy: number;
}

export function buildResearcherLeaderboard(
  predictions: readonly PredictionRecordLike[],
  minScorable = 2
): ResearcherAccuracyEntry[] {
  const byAuthor = new Map<string, { correct: number; total: number }>();

  for (const p of predictions) {
    if (!p.author) continue;
    const bucket = classifyPredictionOutcome(p.status, getAccuracyScore(p));
    if (bucket !== 'correct' && bucket !== 'incorrect' && bucket !== 'partial') {
      continue;
    }
    const entry = byAuthor.get(p.author) ?? { correct: 0, total: 0 };
    entry.total++;
    if (bucket === 'correct') {
      entry.correct++;
    }
    byAuthor.set(p.author, entry);
  }

  return Array.from(byAuthor.entries())
    .map(([author, stats]) => ({
      author,
      correct: stats.correct,
      total: stats.total,
      accuracy: stats.total > 0 ? stats.correct / stats.total : 0,
    }))
    .filter((entry) => entry.total >= minScorable)
    .sort((a, b) => b.accuracy - a.accuracy || b.total - a.total || a.author.localeCompare(b.author));
}
