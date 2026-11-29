/**
 * Pure Functional Core for Pipeline, Scheduling, Text Chunking, Vector Math,
 * and Formatting Utilities.
 *
 * Zero I/O, zero database or framework dependencies.
 */

import {
  clampScore,
  normalizeAuthorCategory,
  normalizeClaimType,
  normalizeContentType,
  normalizeEvidenceQuality,
  normalizeStance,
  normalizeTimeframe,
  normalizeTopic,
  type AuthorCategory,
  type ClaimType,
  type ContentType,
  type EvidenceQuality,
  type Stance,
  type Timeframe,
  type Topic,
} from './enums';

// ============================================================================
// INTEGER & PARAM BOUNDARY HELPERS
// ============================================================================

export function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  const floored = Math.floor(parsed);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

export function safeDecodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

// ============================================================================
// CONTENT PRE-FILTERING & BATCH IDS
// ============================================================================

export interface ContentInputLike {
  id?: string | number;
  content?: string;
  content_text?: string;
}

export const MIN_CONTENT_LENGTH = 50;

export function extractContentText(item: ContentInputLike): string {
  return item.content || item.content_text || '';
}

export function isNoiseContent(item: ContentInputLike): boolean {
  const text = extractContentText(item);
  if (text.startsWith('RT @')) return true;
  if (text.length < MIN_CONTENT_LENGTH) return true;
  if (/^https?:\/\/\S+$/.test(text)) return true;
  return false;
}

export function preFilterContent<T extends ContentInputLike>(items: readonly T[]): {
  kept: T[];
  skipped: number;
} {
  const kept: T[] = [];
  for (const item of items) {
    if (!isNoiseContent(item)) {
      kept.push(item);
    }
  }
  return { kept, skipped: items.length - kept.length };
}

/**
 * Extract unique positive integer DB IDs from a raw content batch so ALL items
 * (including noise and filtered-out items) are marked processed atomically.
 */
export function extractBatchContentIds(items: readonly { id?: unknown }[]): number[] {
  const seen = new Set<number>();
  for (const item of items) {
    if (typeof item.id === 'number' && Number.isInteger(item.id) && item.id > 0) {
      seen.add(item.id);
    }
  }
  return Array.from(seen);
}

// ============================================================================
// LLM FILTER & CLAIM NORMALIZATION
// ============================================================================

export interface RawFilterAssessment {
  idx?: number;
  itemIndex?: number;
  relevance?: unknown;
  topic?: unknown;
  contentType?: unknown;
  authorCategory?: unknown;
  isSubstantive?: unknown;
  brief?: unknown;
}

export interface NormalizedFilterFields {
  relevance: number;
  topic: Topic;
  contentType: ContentType;
  authorCategory: AuthorCategory;
  isSubstantive: boolean;
  brief: string;
}

export const MIN_RELEVANCE_THRESHOLD = 0.3;

export function applyFilterAssessments<T>(
  batch: readonly T[],
  rawResult: unknown,
  minRelevance: number = MIN_RELEVANCE_THRESHOLD
): Array<T & NormalizedFilterFields> {
  const container =
    rawResult && typeof rawResult === 'object' ? (rawResult as { assessments?: unknown }) : {};
  const assessments = Array.isArray(container.assessments)
    ? (container.assessments as RawFilterAssessment[])
    : [];

  // Prefer explicit idx/itemIndex lookup if present, falling back to positional index
  const byIndex = new Map<number, RawFilterAssessment>();
  for (let i = 0; i < assessments.length; i++) {
    const a = assessments[i];
    if (!a || typeof a !== 'object') continue;
    const explicitIdx =
      typeof a.idx === 'number'
        ? a.idx
        : typeof a.itemIndex === 'number'
          ? a.itemIndex
          : i;
    if (!byIndex.has(explicitIdx)) {
      byIndex.set(explicitIdx, a);
    }
  }

  const output: Array<T & NormalizedFilterFields> = [];
  for (let idx = 0; idx < batch.length; idx++) {
    const assessment = byIndex.get(idx);
    if (!assessment) continue;
    const relevance = clampScore(assessment.relevance, -1);
    if (relevance < minRelevance) continue;

    output.push({
      ...batch[idx],
      relevance,
      topic: normalizeTopic(assessment.topic),
      contentType: normalizeContentType(assessment.contentType),
      authorCategory: normalizeAuthorCategory(assessment.authorCategory),
      isSubstantive: assessment.isSubstantive !== false,
      brief: typeof assessment.brief === 'string' ? assessment.brief : '',
    });
  }

  return output;
}

export interface NormalizedClaimRecord {
  id: string;
  contentId?: number;
  claimText: string;
  claimType: ClaimType;
  topic: Topic;
  stance: Stance;
  bullishness: number;
  confidence: number;
  timeframe: Timeframe;
  targetEntity?: string;
  evidenceProvided: EvidenceQuality;
  quoteworthiness: number;
  relatedTo: string[];
  originalQuote?: string;
  author?: string;
  authorCategory: AuthorCategory;
  sourceUrl?: string;
  extractedAt: Date;
}

export function normalizeClaimRecords(
  rawResult: unknown,
  generateId: () => string,
  now: Date = new Date()
): NormalizedClaimRecord[] {
  const obj =
    rawResult && typeof rawResult === 'object'
      ? (rawResult as { claims?: unknown; raw?: { claims?: unknown } })
      : {};
  const rawClaims = Array.isArray(obj.claims)
    ? obj.claims
    : Array.isArray(obj.raw?.claims)
      ? obj.raw.claims
      : [];

  const claims: NormalizedClaimRecord[] = [];
  for (const entry of rawClaims) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as Record<string, unknown>;
    const text =
      typeof raw.claimText === 'string'
        ? raw.claimText
        : typeof raw.text === 'string'
          ? raw.text
          : '';
    const contentId =
      typeof raw.contentId === 'number' && Number.isInteger(raw.contentId) && raw.contentId > 0
        ? raw.contentId
        : undefined;
    const relatedTo = Array.isArray(raw.relatedTo)
      ? raw.relatedTo.filter((r): r is string => typeof r === 'string')
      : [];

    claims.push({
      id: generateId(),
      contentId,
      claimText: text,
      claimType: normalizeClaimType(raw.claimType),
      topic: normalizeTopic(raw.topic),
      stance: normalizeStance(raw.stance),
      bullishness: clampScore(raw.bullishness, 0.5),
      confidence: clampScore(raw.confidence, 0.5),
      timeframe: normalizeTimeframe(raw.timeframe),
      targetEntity: typeof raw.targetEntity === 'string' ? raw.targetEntity : undefined,
      evidenceProvided: normalizeEvidenceQuality(raw.evidenceProvided),
      quoteworthiness: clampScore(raw.quoteworthiness, 0.3),
      relatedTo,
      originalQuote: typeof raw.originalQuote === 'string' ? raw.originalQuote : undefined,
      author: typeof raw.author === 'string' ? raw.author : undefined,
      authorCategory: normalizeAuthorCategory(raw.authorCategory),
      sourceUrl: typeof raw.sourceUrl === 'string' ? raw.sourceUrl : undefined,
      extractedAt: now,
    });
  }

  return claims;
}

/**
 * Resolve a claim's owning content_id strictly against IDs stored in the current batch.
 * Returns null if attribution cannot be verified (never guesses attribution).
 */
export function resolveClaimAttribution(
  claim: { contentId?: number; sourceUrl?: string },
  urlToContentId: ReadonlyMap<string, number>,
  externalIdToContentId: ReadonlyMap<string, number>,
  validContentIds: ReadonlySet<number>
): number | null {
  const candidate =
    (typeof claim.contentId === 'number' ? claim.contentId : undefined) ??
    (claim.sourceUrl
      ? (urlToContentId.get(claim.sourceUrl) ?? externalIdToContentId.get(claim.sourceUrl))
      : undefined);

  if (candidate === undefined || !validContentIds.has(candidate)) {
    return null;
  }
  return candidate;
}

// ============================================================================
// SAFE LLM JSON PARSING
// ============================================================================

export function parseJsonFromLlmOutput(output: string): unknown {
  if (!output) return { raw: '' };

  try {
    return JSON.parse(output);
  } catch {
    // Fall through to extraction patterns
  }

  const jsonMatch = output.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (jsonMatch) {
    try {
      return JSON.parse(jsonMatch[1].trim());
    } catch {
      // Fall through
    }
  }

  const objectMatch = output.match(/\{[\s\S]*\}/);
  if (objectMatch) {
    try {
      return JSON.parse(objectMatch[0]);
    } catch {
      // Fall through
    }
  }

  const arrayMatch = output.match(/\[[\s\S]*\]/);
  if (arrayMatch) {
    try {
      return JSON.parse(arrayMatch[0]);
    } catch {
      // Fall through
    }
  }

  return { raw: output };
}

// ============================================================================
// SCHEDULER TIMING (FIXES SUNDAY-AFTER-9AM NEGATIVE TIMEOUT BUG)
// ============================================================================

export interface NextScheduledRun {
  readonly nextRunAt: Date;
  readonly delayMs: number;
}

/**
 * Compute the next occurrence of `(targetDayOfWeek, targetHour:00:00.000)` strictly
 * in the future relative to `now`. Guarantees `delayMs > 0` even when invoked on
 * the target weekday after `targetHour` (or at the exact millisecond of `targetHour`).
 */
export function computeNextWeeklyRun(
  now: Date,
  targetDayOfWeek = 0, // 0 = Sunday
  targetHour = 9
): NextScheduledRun {
  const finiteDay = Number.isFinite(targetDayOfWeek) ? Math.floor(targetDayOfWeek) : 0;
  const safeDay = ((finiteDay % 7) + 7) % 7;
  const safeHour = clampInt(targetHour, 9, 0, 23);

  const daysAhead = (safeDay - now.getDay() + 7) % 7;
  const candidate = new Date(now.getTime());
  candidate.setDate(candidate.getDate() + daysAhead);
  candidate.setHours(safeHour, 0, 0, 0);

  if (candidate.getTime() <= now.getTime()) {
    candidate.setDate(candidate.getDate() + 7);
    candidate.setHours(safeHour, 0, 0, 0);
  }

  return {
    nextRunAt: candidate,
    delayMs: candidate.getTime() - now.getTime(),
  };
}

export function getIsoWeekNumber(date: Date): number {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

// ============================================================================
// SAFE VECTOR MATH & CHUNKING GUARDS
// ============================================================================

export function safeCosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) {
    throw new Error('Vectors must have same length');
  }
  if (a.length === 0) return 0;

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0 || !Number.isFinite(denom)) {
    return 0;
  }
  return dotProduct / denom;
}

export function normalizeChunkOptions(options: {
  maxChunkSize?: number;
  overlap?: number;
}): { maxChunkSize: number; overlap: number; step: number } {
  const maxChunkSize = Math.max(1, Math.floor(Number(options.maxChunkSize) || 500));
  const rawOverlap =
    options.overlap === undefined ? 50 : Math.max(0, Math.floor(Number(options.overlap) || 0));
  const overlap = Math.min(rawOverlap, maxChunkSize - 1);
  const step = Math.max(1, maxChunkSize - overlap);
  return { maxChunkSize, overlap, step };
}

// ============================================================================
// RELATIVE TIME FORMATTING (CONSOLIDATED ACROSS WEB PAGES)
// ============================================================================

export function formatRelativeTime(
  dateInput: Date | string,
  now: Date = new Date()
): string {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return 'Unknown';

  const diffMs = now.getTime() - date.getTime();
  if (diffMs < 0) return 'Just now';

  const diffSecs = Math.floor(diffMs / 1000);
  const diffMins = Math.floor(diffSecs / 60);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffDays > 30) {
    return date.toLocaleDateString();
  }
  if (diffDays > 0) {
    return `${diffDays} day${diffDays === 1 ? '' : 's'} ago`;
  }
  if (diffHours > 0) {
    return `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;
  }
  if (diffMins > 0) {
    return `${diffMins} minute${diffMins === 1 ? '' : 's'} ago`;
  }
  return 'Just now';
}
