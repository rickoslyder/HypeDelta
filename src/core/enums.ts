/**
 * Canonical Domain Enums, Classification Buckets, and Pure Normalizers
 *
 * Single source of truth shared across worker (`src/`) and web (`apps/web/`).
 * Zero I/O, zero framework dependencies.
 */

// ============================================================================
// CANONICAL ENUM TUPLES
// ============================================================================

export const SOURCE_TYPES = [
  'twitter',
  'substack',
  'youtube',
  'blog',
  'podcast',
  'lesswrong',
  'arxiv',
  'bluesky',
] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const AUTHOR_CATEGORIES = [
  'lab-researcher',
  'critic',
  'academic',
  'independent',
  'journalist',
  'unknown',
] as const;
export type AuthorCategory = (typeof AUTHOR_CATEGORIES)[number];

export const CONTENT_CATEGORIES = [
  'anthropic',
  'openai',
  'deepmind',
  'google',
  'meta',
  'xai',
  'mistral',
  'cohere',
  'huggingface',
  'ai2',
  'nvidia',
  'stability',
  'together',
  'reka',
  'critics',
  'safety',
  'academic',
  'independent',
] as const;
export type ContentCategory = (typeof CONTENT_CATEGORIES)[number];

export const TOPICS = [
  'scaling',
  'reasoning',
  'agents',
  'safety',
  'interpretability',
  'multimodal',
  'rlhf',
  'robotics',
  'benchmarks',
  'infrastructure',
  'policy',
  'general',
  'other',
] as const;
export type Topic = (typeof TOPICS)[number];

export const CONTENT_TYPES = [
  'prediction',
  'research-hint',
  'opinion',
  'factual',
  'critique',
  'meta',
  'noise',
] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

export const CLAIM_TYPES = [
  'fact',
  'prediction',
  'hint',
  'opinion',
  'critique',
  'question',
] as const;
export type ClaimType = (typeof CLAIM_TYPES)[number];

export const STANCES = ['bullish', 'bearish', 'neutral'] as const;
export type Stance = (typeof STANCES)[number];

export const TIMEFRAMES = [
  'near-term',
  'medium-term',
  'long-term',
  'unspecified',
] as const;
export type NonNullTimeframe = (typeof TIMEFRAMES)[number];
export type Timeframe = NonNullTimeframe | null;

export const EVIDENCE_QUALITIES = [
  'strong',
  'moderate',
  'weak',
  'appeal-to-authority',
] as const;
export type EvidenceQuality = (typeof EVIDENCE_QUALITIES)[number];

export const PREDICTION_STATUSES = [
  'verified',
  'falsified',
  'partially-verified',
  'too-early',
  'unfalsifiable',
  'ambiguous',
] as const;
export type PredictionStatus = (typeof PREDICTION_STATUSES)[number];

// ============================================================================
// AUTHOR BUCKETING (SINGLE SOURCE OF TRUTH FOR LAB VS CRITIC VS INDEPENDENT)
// ============================================================================

/**
 * All category strings (both `sources.category` and `extracted_claims.author_category`)
 * that represent frontier / commercial AI lab researchers.
 */
export const LAB_CATEGORIES = [
  'anthropic',
  'openai',
  'deepmind',
  'meta',
  'google',
  'xai',
  'mistral',
  'cohere',
  'huggingface',
  'ai2',
  'nvidia',
  'stability',
  'together',
  'reka',
  'lab-researcher',
] as const;

/**
 * All category strings representing AI critics, skeptics, and academic reviewers.
 */
export const CRITIC_CATEGORIES = ['critic', 'critics', 'academic'] as const;

export type AuthorBucket = 'lab' | 'critic' | 'independent';

const LAB_CATEGORY_SET: ReadonlySet<string> = new Set(LAB_CATEGORIES);
const CRITIC_CATEGORY_SET: ReadonlySet<string> = new Set(CRITIC_CATEGORIES);
const TOPIC_SET: ReadonlySet<string> = new Set(TOPICS);
const CLAIM_TYPE_SET: ReadonlySet<string> = new Set(CLAIM_TYPES);
const STANCE_SET: ReadonlySet<string> = new Set(STANCES);
const AUTHOR_CATEGORY_SET: ReadonlySet<string> = new Set(AUTHOR_CATEGORIES);
const CONTENT_TYPE_SET: ReadonlySet<string> = new Set(CONTENT_TYPES);
const EVIDENCE_QUALITY_SET: ReadonlySet<string> = new Set(EVIDENCE_QUALITIES);
const TIMEFRAME_SET: ReadonlySet<string> = new Set(TIMEFRAMES);
const PREDICTION_STATUS_SET: ReadonlySet<string> = new Set(PREDICTION_STATUSES);

export function classifyAuthorBucket(category: string | null | undefined): AuthorBucket {
  if (!category) return 'independent';
  const normalized = category.trim().toLowerCase();
  if (LAB_CATEGORY_SET.has(normalized)) return 'lab';
  if (CRITIC_CATEGORY_SET.has(normalized)) return 'critic';
  return 'independent';
}

// ============================================================================
// SENTIMENT & HYPE DELTA SCORING
// ============================================================================

export type SentimentBucket = 'bullish' | 'bearish' | 'neutral';
export type HypeCategory = 'overhyped' | 'underhyped' | 'aligned';

export const BULLISH_THRESHOLD = 0.6;
export const BEARISH_THRESHOLD = 0.4;
export const HYPE_DELTA_THRESHOLD = 0.2;

/**
 * Clamp a numeric score into [0, 1], replacing non-finite/nullish inputs with `fallback`.
 * Preserves explicit `0` (avoids falsy-zero bugs).
 */
export function clampScore(value: unknown, fallback = 0.5): number {
  if (value === null || value === undefined || value === '') return fallback;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  if (num < 0) return 0;
  if (num > 1) return 1;
  return num;
}

/**
 * Safely parse a bullishness score in [0, 1] without collapsing 0 to 0.5.
 */
export function safeBullishness(value: number | string | null | undefined): number {
  return clampScore(value, 0.5);
}

export function classifySentiment(bullishness: number | string | null | undefined): SentimentBucket {
  const score = safeBullishness(bullishness);
  if (score > BULLISH_THRESHOLD) return 'bullish';
  if (score < BEARISH_THRESHOLD) return 'bearish';
  return 'neutral';
}

export function classifyHypeDelta(delta: number): HypeCategory {
  if (!Number.isFinite(delta)) return 'aligned';
  if (delta > HYPE_DELTA_THRESHOLD) return 'overhyped';
  if (delta < -HYPE_DELTA_THRESHOLD) return 'underhyped';
  return 'aligned';
}

export function hypeDeltaLabel(delta: number): string {
  switch (classifyHypeDelta(delta)) {
    case 'overhyped':
      return 'Potentially overhyped';
    case 'underhyped':
      return 'Potentially underhyped';
    case 'aligned':
      return 'Relatively aligned';
  }
}

export interface ComputedHypeDelta {
  delta: number;
  labSentiment: number;
  criticSentiment: number;
  confidence: number;
  labSampleSize: number;
  criticSampleSize: number;
  category: HypeCategory;
  interpretation: string;
}

export function computeHypeDelta(
  labBullishness: readonly (number | null | undefined)[],
  criticBullishness: readonly (number | null | undefined)[]
): ComputedHypeDelta {
  const avg = (values: readonly (number | null | undefined)[]): number => {
    if (values.length === 0) return 0.5;
    let sum = 0;
    for (const v of values) {
      sum += safeBullishness(v);
    }
    return sum / values.length;
  };

  const labSentiment = avg(labBullishness);
  const criticSentiment = avg(criticBullishness);
  const delta = labSentiment - criticSentiment;
  const minSample = Math.min(labBullishness.length, criticBullishness.length);
  const confidence = Math.min(1, minSample / 10);

  return {
    delta,
    labSentiment,
    criticSentiment,
    confidence,
    labSampleSize: labBullishness.length,
    criticSampleSize: criticBullishness.length,
    category: classifyHypeDelta(delta),
    interpretation: hypeDeltaLabel(delta),
  };
}

export interface TopicClaimShare {
  topic: string;
  claimCount: number;
  percentage: number;
}

/**
 * Compute proportional claim distribution without division-by-zero NaN when total is 0.
 */
export function computeClaimDistribution(
  entries: readonly { topic: string; claimCount: number }[]
): TopicClaimShare[] {
  const sorted = [...entries]
    .map((e) => ({
      topic: e.topic,
      claimCount: Number.isFinite(e.claimCount) && e.claimCount > 0 ? Math.floor(e.claimCount) : 0,
    }))
    .sort((a, b) => b.claimCount - a.claimCount || a.topic.localeCompare(b.topic));

  const total = sorted.reduce((sum, entry) => sum + entry.claimCount, 0);
  return sorted.map((entry) => ({
    ...entry,
    percentage: total > 0 ? Math.round((100 * entry.claimCount) / total) : 0,
  }));
}

// ============================================================================
// ENUM NORMALIZERS (BOUNDARY-SAFE FOR LLM / DB / QUERY INPUTS)
// ============================================================================

export function normalizeTopic(value: unknown): Topic {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (TOPIC_SET.has(trimmed)) return trimmed as Topic;
  }
  return 'general';
}

export function normalizeClaimType(value: unknown): ClaimType {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (CLAIM_TYPE_SET.has(trimmed)) return trimmed as ClaimType;
  }
  return 'opinion';
}

export function normalizeStance(value: unknown): Stance {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (STANCE_SET.has(trimmed)) return trimmed as Stance;
  }
  return 'neutral';
}

export function normalizeAuthorCategory(value: unknown): AuthorCategory {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (AUTHOR_CATEGORY_SET.has(trimmed)) return trimmed as AuthorCategory;
    if (trimmed === 'critics') return 'critic';
    if (LAB_CATEGORY_SET.has(trimmed)) return 'lab-researcher';
  }
  return 'unknown';
}

export function normalizeContentType(value: unknown): ContentType {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (CONTENT_TYPE_SET.has(trimmed)) return trimmed as ContentType;
  }
  return 'opinion';
}

export function normalizeEvidenceQuality(value: unknown): EvidenceQuality {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (EVIDENCE_QUALITY_SET.has(trimmed)) return trimmed as EvidenceQuality;
  }
  return 'weak';
}

export function normalizeTimeframe(value: unknown): Timeframe {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (TIMEFRAME_SET.has(trimmed)) return trimmed as NonNullTimeframe;
  }
  return null;
}

export function normalizePredictionStatus(value: unknown): PredictionStatus | null {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (PREDICTION_STATUS_SET.has(trimmed)) return trimmed as PredictionStatus;
    if (trimmed === 'failed') return 'falsified';
    if (trimmed === 'pending') return 'too-early';
  }
  return null;
}
