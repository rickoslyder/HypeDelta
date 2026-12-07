/**
 * Type Definitions for AI Intelligence Extraction System
 *
 * Canonical enum unions are defined once in `./core/enums` (and `./topic-taxonomy`
 * for `CanonicalTopic`) and re-exported here.
 * Allowed author roles (`AuthorCategory`):
 *   lab-researcher | critic | academic | independent | journalist | unknown
 */

import type {
  SourceType,
  AuthorCategory,
  ContentCategory,
  ContentType,
  ClaimType,
  Stance,
  Timeframe,
  EvidenceQuality,
  PredictionStatus as CorePredictionStatus,
} from './core/enums';
import type { CanonicalTopic } from './topic-taxonomy';
import type { TopicSynthesis } from './topic-synthesis';

export type Topic = CanonicalTopic;

export type {
  SourceType,
  AuthorCategory,
  ContentCategory,
  ContentType,
  ClaimType,
  Stance,
  Timeframe,
  EvidenceQuality,
  TopicSynthesis,
};

export type PredictionStatus = CorePredictionStatus | 'pending';

export {
  SOURCE_TYPES,
  AUTHOR_CATEGORIES,
  CONTENT_CATEGORIES,
  TOPICS,
  CONTENT_TYPES,
  CLAIM_TYPES,
  STANCES,
  TIMEFRAMES,
  EVIDENCE_QUALITIES,
  PREDICTION_STATUSES,
  LAB_CATEGORIES,
  CRITIC_CATEGORIES,
} from './core/enums';

// ============================================================================
// CONTENT TYPES
// ============================================================================

export interface RawContent {
  id?: string | number;
  sourceId?: number;  // Database source ID (from sources table)
  source: string;
  sourceType: SourceType;
  author: string;
  content: string;
  title?: string;
  url?: string;
  publishedAt: Date;
  metadata?: Record<string, unknown>;
}

export interface FilteredContent extends RawContent {
  relevance: number;
  topic: Topic;
  contentType: ContentType;
  isSubstantive: boolean;
  authorCategory: AuthorCategory;
  brief?: string;
}

// ============================================================================
// CLAIM TYPES
// ============================================================================

export interface ExtractedClaim {
  id?: string;
  contentId?: number;  // Reference to content table (aligned with storage.ts)
  claimText: string;
  claimType: ClaimType;
  topic: Topic;
  rawTopic?: string | null;
  stance: Stance;
  bullishness: number;        // 0.0 (max bearish) to 1.0 (max bullish)
  confidence: number;          // 0.0 to 1.0 - how confident the author seems
  timeframe: Timeframe;
  targetEntity?: string;
  evidenceProvided?: EvidenceQuality;
  quoteworthiness?: number;    // 0.0 to 1.0
  relatedTo?: string[];        // entities, papers, models mentioned
  originalQuote?: string;
  author?: string;
  authorCategory?: AuthorCategory;
  sourceUrl?: string;
  extractedAt?: Date;
}

export interface EnrichedClaim extends ExtractedClaim {
  embedding?: number[];
  relatedClaims?: string[];
  potentialContradictions?: string[];
}

// ============================================================================
// SYNTHESIS TYPES
// ============================================================================

export interface HypeDelta {
  delta: number;              // -1 to +1: positive = overhyped
  labSentiment: number;       // 0 to 1
  criticSentiment: number;    // 0 to 1
  confidence: number;         // based on sample size
  labSampleSize?: number;
  criticSampleSize?: number;
  interpretation?: string;
}

export interface Disagreement {
  point: string;
  labPosition: string;
  criticPosition: string;
}

export interface TopicHypeScore {
  topic: Topic;
  score: number;              // -1 (underhyped) to +1 (overhyped)
  reasoning: string;
  keyEvidence: string[];
}

export interface HypeAssessment {
  overhypedTopics: TopicHypeScore[];
  underhypedTopics: TopicHypeScore[];
  accuratelyAssessedTopics: TopicHypeScore[];
  overallFieldSentiment: number;
  summary: string;
}

export interface TopicConsensus {
  topic: Topic;
  labView: string;
  criticView: string;
  agreementLevel: number;     // 0 to 1
}

// ============================================================================
// PREDICTION TYPES
// ============================================================================

export interface Prediction {
  id?: string;
  claimId?: string;
  text: string;
  author: string;
  confidence: number;
  timeframe: Timeframe;
  topic: Topic;
  rawTopic?: string | null;
  madeAt: Date;
  targetDate?: Date;          // derived from timeframe
  verifiedAt?: Date;
  status?: PredictionStatus;
  accuracyScore?: number;
  evidence?: string;
  source?: string;
}

// ============================================================================
// DIGEST TYPES
// ============================================================================

export interface DigestSection {
  title: string;
  content: string;
}

export interface WeeklyDigest {
  generatedAt: Date;
  markdown: string;
  sections: DigestSection[];
  metadata?: {
    claimsProcessed: number;
    topicsAnalyzed: number;
    lookbackDays: number;
  };
}

// ============================================================================
// SYNTHESIS RESULT TYPES
// ============================================================================

export interface SynthesisOptions {
  lookbackDays?: number;
  topics?: Topic[] | null;
  generateDigest?: boolean;
  includeAllSources?: boolean;
  minClaimsPerTopic?: number;
}

export interface SynthesisResult {
  syntheses: TopicSynthesis[];
  hypeAssessment: HypeAssessment;
  digest: string | null;  // Markdown string from digest generation
  metadata?: {
    generatedAt: Date;
    processingTimeMs: number;
    claimsAnalyzed: number;
  };
}

// ============================================================================
// PROCESSING TYPES
// ============================================================================

export interface ProcessingResult {
  processed: number;
  relevant: number;
  /** Persisted claim count (compatibility alias of persistedClaims). */
  claimsExtracted: number;
  timestamp: Date;
  errors?: string[];
  agentOutputs: number;
  admittedClaims: number;
  rejectedClaims: number;
  persistedClaims: number;
}

export interface BatchResult<T> {
  successful: T[];
  failed: { item: unknown; error: string }[];
}

// ============================================================================
// API/OUTPUT TYPES
// ============================================================================

export interface ResearcherProfile {
  name: string;
  handle?: string;
  affiliation: string;
  category: AuthorCategory;
  topics: Topic[];
  recentClaims: ExtractedClaim[];
  predictionAccuracy?: number;
  activityLevel: 'high' | 'medium' | 'low';
}

export interface TopicDashboard {
  topic: Topic;
  summary: string;
  recentClaims: ExtractedClaim[];
  labVsCtriticSplit: HypeDelta;
  trendDirection: 'heating-up' | 'cooling-down' | 'stable';
  keyPlayers: string[];
  relatedTopics: Topic[];
}

export interface ClaimQuery {
  topic?: Topic;
  authorCategory?: AuthorCategory;
  author?: string;
  claimType?: ClaimType;
  stance?: Stance;
  minConfidence?: number;
  minBullishness?: number;
  maxBullishness?: number;
  days?: number;
  limit?: number;
  offset?: number;
}

// ============================================================================
// CONFIGURATION TYPES
// ============================================================================

export interface OrchestratorConfig {
  projectDir: string;
  dbUrl: string;
  embeddingProvider?: 'ollama' | 'openai' | 'voyage';
  useSkills?: boolean;
  glmFallback?: boolean;
}

export interface FetcherConfig {
  sources: SourceConfig[];
  rateLimitMs?: number;
  maxRetries?: number;
  timeout?: number;
}

export interface SourceConfig {
  type: SourceType;
  identifier: string;
  authorName?: string;
  category?: ContentCategory;
  tags?: string[];
  fetchFrequencyHours?: number;
  customParser?: string;
}

export interface Source {
  id?: number;
  type: SourceType;
  identifier: string;
  authorName?: string;
  category?: ContentCategory;
  tags?: string[];
  lastFetched?: Date;
  fetchFrequencyHours?: number;
  isActive?: boolean;
}
