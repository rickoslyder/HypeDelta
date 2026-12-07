import { randomUUID } from 'node:crypto';
/**
 * AI Intelligence Extraction & Synthesis Layer
 *
 * Pipeline:
 * 1. INGEST: Raw content from fetchers → preprocessing
 * 2. FILTER: StageModelRouter (deepseek-v4-flash)
 * 3. EXTRACT: StageModelRouter (deepseek-v4-flash)
 * 4. ENRICH: Add embeddings, cross-references, topic tags
 * 5. SYNTHESIZE / HYPE: StageModelRouter (kimi-k3)
 * 6. OUTPUT: digest via StageModelRouter (kimi-k3 markdown)
 */

import {
  ContentStore,
  ClaimStore,
  SynthesisStore,
  createDatabasePool,
  type EnrichedClaim,
  type PoolType,
} from './storage';
import { EmbeddingService } from './embeddings';
import { normalizeAuthorRole } from './author-side';
import { normalizeExternalId } from './external-id';
import {
  CANONICAL_TOPICS,
  normalizeTopic,
  topicPreservation,
  uniqueCanonicalTopics,
} from './topic-taxonomy';
import {
  clampScore,
  normalizeClaimType,
  normalizeContentType,
  normalizeEvidenceQuality,
  normalizeStance,
  normalizeTimeframe,
} from './core/enums';
import {
  extractBatchContentIds,
  extractContentText,
  MIN_RELEVANCE_THRESHOLD,
  preFilterContent,
  type RawFilterAssessment,
} from './core/pipeline-core';
import type {
  RawContent,
  FilteredContent,
  ExtractedClaim,
} from './types';
import {
  type TopicSynthesis,
  normalizeDigestMarkdown,
  toCanonicalTopicSynthesis,
} from './topic-synthesis';
import { ModelRoutingError } from './model-routing';
import {
  HypeAssessmentSchema,
  type PipelineAgent,
} from './pipeline-model-agent';

// ============================================================================
// CONFIGURATION
// ============================================================================

export interface OrchestratorConfig {
  projectDir: string;
  dbUrl: string;
  pool?: PoolType;
  embeddingProvider?: 'ollama' | 'openai' | 'voyage';
  useSkills?: boolean;
  agent?: PipelineAgent;
  modelAttemptStore?: { close: () => Promise<void> };
}

export interface ProcessingResult {
  processed: number;
  relevant: number;
  /** Persisted claim count (compatibility alias of persistedClaims). */
  claimsExtracted: number;
  timestamp: Date;
  agentOutputs: number;
  admittedClaims: number;
  rejectedClaims: number;
  persistedClaims: number;
}

export interface SynthesisOptions {
  lookbackDays?: number;
  topics?: string[] | null;
  generateDigest?: boolean;
}

export interface SynthesisResult {
  syntheses: TopicSynthesis[];
  hypeAssessment: HypeAssessment;
  digest: string | null;
}

interface HypeAssessment {
  overhypedTopics: TopicHypeScore[];
  underhypedTopics: TopicHypeScore[];
  accuratelyAssessedTopics: TopicHypeScore[];
  overallFieldSentiment: number;
  summary: string;
}

interface TopicHypeScore {
  topic: string;
  score: number;
  reasoning: string;
  keyEvidence: string[];
}

/**
 * Accepts both camelCase `RawContent` (from fetchers) and snake_case DB rows
 * (from `ContentStore.getUnprocessed` / `ContentStore.getRecent`).
 */
export type BatchContentItem = RawContent & {
  content_text?: string;
  contentText?: string;
  source_id?: number;
  external_id?: string;
  source_url?: string;
  source_identifier?: string;
  sourceIdentifier?: string;
  identifier?: string;
  author_name?: string;
  authorName?: string;
  author_category?: string;
  published_at?: Date | string;
};

type EnrichedPipelineClaim = ExtractedClaim & {
  embedding?: number[];
  relatedClaims?: string[];
  potentialContradictions?: string[];
};

interface RawExtractedClaimLike {
  contentId?: unknown;
  claimText?: unknown;
  text?: unknown;
  claimType?: unknown;
  topic?: unknown;
  stance?: unknown;
  bullishness?: unknown;
  confidence?: unknown;
  timeframe?: unknown;
  targetEntity?: unknown;
  evidenceProvided?: unknown;
  quoteworthiness?: unknown;
  relatedTo?: unknown;
  authorCategory?: unknown;
  sourceUrl?: unknown;
  originalQuote?: unknown;
}

type FilteredDbItem = FilteredContent & {
  source_id?: number;
  external_id?: string;
  content_text?: string;
  contentText?: string;
  source_url?: string;
  source_identifier?: string;
  sourceIdentifier?: string;
  identifier?: string;
  author_name?: string;
  authorName?: string;
  author_category?: string;
  published_at?: Date | string;
};

interface ContentProvenance {
  url?: string | null;
  sourceIdentifier?: string | null;
  authorName?: string | null;
  author?: string | null;
  authorCategory?: string | null;
  contentText?: string;
}

function nonBlank(v: unknown): string | undefined {
  if (v == null) return undefined;
  const s = String(v).trim();
  return s === '' ? undefined : s;
}

function sourceTextOf(item: FilteredDbItem): string {
  const v = item.content ?? item.content_text ?? item.contentText ?? '';
  return typeof v === 'string' ? v : String(v ?? '');
}

// ============================================================================
// MAIN ORCHESTRATOR
// ============================================================================

export class AIIntelOrchestrator {
  private agent: PipelineAgent | null;
  private readonly pool: PoolType;
  private readonly ownsPool: boolean;
  private closing: Promise<void> | null = null;
  public contentStore: ContentStore;
  public claimStore: ClaimStore;
  public synthesisStore: SynthesisStore;
  private embeddings: EmbeddingService;
  private useSkills: boolean;
  private modelAttemptStore?: { close: () => Promise<void> };

  constructor(config: OrchestratorConfig) {
    this.agent = config.agent ?? null;

    if (config.pool) {
      this.pool = config.pool;
      this.ownsPool = false;
    } else {
      this.pool = createDatabasePool(config.dbUrl);
      this.ownsPool = true;
    }

    this.contentStore = new ContentStore(this.pool);
    this.claimStore = new ClaimStore(this.pool);
    this.synthesisStore = new SynthesisStore(this.pool);
    this.embeddings = new EmbeddingService(config.embeddingProvider || 'ollama');

    this.useSkills = config.useSkills !== false;
    this.modelAttemptStore = config.modelAttemptStore;
  }

  /**
   * Release owned DB pools. CLI one-shots must call this; the long-lived
   * scheduler must not, except on explicit shutdown.
   */
  async close(): Promise<void> {
    if (!this.closing) {
      this.closing = Promise.all([
        this.contentStore.close(),
        this.claimStore.close(),
        this.synthesisStore.close(),
        this.modelAttemptStore?.close(),
        this.ownsPool ? this.pool.end() : Promise.resolve(),
      ]).then(() => undefined);
    }
    await this.closing;
  }

  /**
   * Main processing pipeline.
   * All content upserts, claim+embedding persistence, and processed_at marks
   * (including noise/filtered-out rows) commit atomically in one transaction.
   */
  async processBatch(rawContent: BatchContentItem[]): Promise<ProcessingResult> {
    console.log(`Processing batch of ${rawContent.length} items`);

    // Collect ALL input DB content IDs so filtered-out/noise items are
    // marked processed in the same transaction as claim writes (retry-safe).
    const allContentIds = extractBatchContentIds(rawContent);

    const filtered = await this.filterStage(rawContent);
    console.log(`Filtered to ${filtered.length} relevant items`);

    const extracted = await this.extractStage(filtered);
    const claims = extracted.claims;
    console.log(`Extracted ${claims.length} claims`);

    const enriched = await this.enrichStage(claims);

    const storedCount = await this.storeResults(filtered, enriched, allContentIds);

    return {
      processed: rawContent.length,
      relevant: filtered.length,
      claimsExtracted: storedCount,
      timestamp: new Date(),
      agentOutputs: extracted.agentOutputs,
      admittedClaims: extracted.admittedClaims,
      rejectedClaims: extracted.agentOutputs - storedCount,
      persistedClaims: storedCount,
    };
  }

  /**
   * Synthesis pipeline (runs separately, e.g. weekly)
   */
  async runSynthesis(options: SynthesisOptions = {}): Promise<SynthesisResult> {
    const {
      lookbackDays = 7,
      topics = null,
      generateDigest = true,
    } = options;

    const recentClaims = await this.claimStore.getRecent(lookbackDays);
    const byTopic = this.groupByTopic(recentClaims);
    const requested = topics == null ? null : uniqueCanonicalTopics(topics);

    const syntheses: TopicSynthesis[] = [];

    for (const topic of CANONICAL_TOPICS) {
      const claims = byTopic[topic] ?? [];
      if (claims.length === 0) continue;
      if (requested && !requested.includes(topic)) continue;
      const synthesis = await this.synthesizeTopic(topic, claims);
      syntheses.push(synthesis);
    }

    const hypeAssessment = await this.generateHypeAssessment(syntheses);

    let digest: string | null = null;
    if (generateDigest) {
      if (!this.agent) {
        throw new Error('Pipeline agent is required for digest');
      }
      digest = await this.agent.generateDigest(syntheses, hypeAssessment);
      const normalized = normalizeDigestMarkdown(digest);
      if (normalized.unsupported) {
        throw new Error('digest must be nonblank markdown');
      }
      digest = normalized.markdown;
    }

    await this.synthesisStore.save({
      generatedAt: new Date(),
      lookbackDays,
      syntheses,
      hypeAssessment,
      digest,
    });

    return { syntheses, hypeAssessment, digest };
  }

  // ============================================================================
  // STAGE 1: FILTER
  // ============================================================================

  private async filterStage(content: BatchContentItem[]): Promise<FilteredContent[]> {
    // Pre-filter obvious noise before LLM processing
    const { kept: preFiltered, skipped } = preFilterContent(content);

    if (skipped > 0) {
      console.log(`  Pre-filtered ${skipped} noise items (RTs, short, link-only)`);
    }

    if (this.agent) {
      // Process in batches of 20 (provider prompt limit)
      const BATCH_SIZE = 20;
      const allFiltered: FilteredContent[] = [];

      for (let i = 0; i < preFiltered.length; i += BATCH_SIZE) {
        const batch = preFiltered.slice(i, i + BATCH_SIZE);
        console.log(
          `  Filtering batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(preFiltered.length / BATCH_SIZE)} (${batch.length} items)`
        );

        const result = await this.agent.filterContent(batch);
        const filtered = this.applyFilterResults(batch, result);
        allFiltered.push(...filtered);
      }

      return allFiltered;
    } else if (this.useSkills) {
      throw new Error('Pipeline agent is required');
    } else {
      return preFiltered.map((c) => ({
        ...c,
        relevance: 1.0,
        topic: 'general' as const,
        contentType: 'opinion' as const,
        authorCategory: normalizeAuthorRole('unknown'),
        isSubstantive: true,
        brief: '',
      }));
    }
  }

  private applyFilterResults(content: BatchContentItem[], result: unknown): FilteredContent[] {
    const container =
      result && typeof result === 'object' ? (result as { assessments?: unknown }) : {};
    const assessments = Array.isArray(container.assessments)
      ? (container.assessments as RawFilterAssessment[])
      : [];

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

    const output: FilteredContent[] = [];
    for (let idx = 0; idx < content.length; idx++) {
      const assessment = byIndex.get(idx);
      if (!assessment) continue;
      const relevance = clampScore(assessment.relevance, -1);
      if (relevance < MIN_RELEVANCE_THRESHOLD) continue;

      output.push({
        ...content[idx],
        relevance,
        topic: normalizeTopic(assessment.topic),
        contentType: normalizeContentType(assessment.contentType),
        authorCategory: normalizeAuthorRole(assessment.authorCategory),
        isSubstantive: assessment.isSubstantive !== false,
        brief: typeof assessment.brief === 'string' ? assessment.brief : '',
      });
    }

    return output;
  }

  // ============================================================================
  // STAGE 2: EXTRACT
  // ============================================================================

  private async extractStage(content: FilteredContent[]): Promise<{
    claims: EnrichedPipelineClaim[];
    agentOutputs: number;
    admittedClaims: number;
  }> {
    if (this.agent) {
      // Process in batches of 10 (provider prompt limit for deeper extraction)
      const BATCH_SIZE = 10;
      const allClaims: EnrichedPipelineClaim[] = [];
      let agentOutputs = 0;

      for (let i = 0; i < content.length; i += BATCH_SIZE) {
        const batch = content.slice(i, i + BATCH_SIZE);
        console.log(
          `  Extracting batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(content.length / BATCH_SIZE)} (${batch.length} items)`
        );

        const result = await this.agent.extractClaims(batch);
        const rawClaims = Array.isArray(result?.claims) ? result.claims : [];
        agentOutputs +=
          typeof result?.agentOutputs === 'number' ? result.agentOutputs : rawClaims.length;
        const claims = this.normalizeClaimResults(result);
        allClaims.push(...claims);
      }

      return {
        claims: allClaims,
        agentOutputs,
        admittedClaims: allClaims.length,
      };
    }

    if (this.useSkills) {
      throw new Error('Pipeline agent is required');
    }

    const claims = this.extractDirect(content);
    return { claims, agentOutputs: 0, admittedClaims: claims.length };
  }

  private extractDirect(content: FilteredContent[]): EnrichedPipelineClaim[] {
    if (content.length === 0) return [];
    throw new Error('Claim extraction is disabled; refusing to fabricate claims');
  }

  private normalizeClaimResults(result: unknown): EnrichedPipelineClaim[] {
    const claims: EnrichedPipelineClaim[] = [];
    const claimsArray: RawExtractedClaimLike[] = Array.isArray(result)
      ? (result as RawExtractedClaimLike[])
      : result && typeof result === 'object' && Array.isArray((result as { claims?: unknown }).claims)
        ? ((result as { claims: RawExtractedClaimLike[] }).claims)
        : [];

    for (const claim of claimsArray) {
      if (!claim || typeof claim !== 'object') continue;
      const preserved = topicPreservation(claim.topic);
      const claimText =
        typeof claim.claimText === 'string'
          ? claim.claimText
          : typeof claim.text === 'string'
            ? claim.text
            : '';
      claims.push({
        id: randomUUID(),
        contentId:
          typeof claim.contentId === 'number' && Number.isFinite(claim.contentId)
            ? claim.contentId
            : undefined,
        claimText,
        claimType: normalizeClaimType(claim.claimType),
        topic: preserved.topic,
        rawTopic: preserved.rawTopic,
        stance: normalizeStance(claim.stance),
        bullishness: clampScore(claim.bullishness, 0.5),
        confidence: clampScore(claim.confidence, 0.5),
        timeframe: normalizeTimeframe(claim.timeframe),
        targetEntity: typeof claim.targetEntity === 'string' ? claim.targetEntity : undefined,
        evidenceProvided: normalizeEvidenceQuality(claim.evidenceProvided),
        quoteworthiness: clampScore(claim.quoteworthiness, 0.3),
        relatedTo: Array.isArray(claim.relatedTo)
          ? claim.relatedTo.filter((r): r is string => typeof r === 'string')
          : [],
        authorCategory: normalizeAuthorRole(claim.authorCategory),
        sourceUrl: typeof claim.sourceUrl === 'string' ? claim.sourceUrl : undefined,
        extractedAt: new Date(),
        originalQuote: typeof claim.originalQuote === 'string' ? claim.originalQuote : undefined,
      });
    }

    return claims;
  }

  // ============================================================================
  // STAGE 3: ENRICH
  // ============================================================================

  private async enrichStage(claims: EnrichedPipelineClaim[]): Promise<EnrichedPipelineClaim[]> {
    // Embed in bounded-concurrency chunks rather than one-at-a-time. Per-claim
    // failures are tolerated (the claim is simply stored without an embedding).
    const CONCURRENCY = 5;
    for (let i = 0; i < claims.length; i += CONCURRENCY) {
      const batch = claims.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async (claim) => {
          try {
            claim.embedding = await this.embeddings.embed(claim.claimText);
          } catch (e) {
            console.warn(`Failed to embed claim: ${e}`);
          }
        })
      );
    }
    return claims;
  }

  // ============================================================================
  // STAGE 4: STORE
  // ============================================================================

  private async storeResults(
    filtered: FilteredContent[],
    claims: EnrichedPipelineClaim[],
    allInputContentIds: number[] = []
  ): Promise<number> {
    if (filtered.length === 0 && claims.length === 0 && allInputContentIds.length === 0) {
      return 0;
    }

    // Content, claims (with embeddings), and processed_at marks for ALL batch
    // items commit together in a single transaction so a mid-batch failure can't
    // leave content marked processed without its claims or leave noise unmarked.
    const client = await this.contentStore.connect();
    let releaseErr: Error | undefined;
    try {
      await client.query('BEGIN');

      // Map from content external IDs to database IDs for this transaction.
      const contentIdMap = new Map<string, number>();
      const processedIdSet = new Set<number>(allInputContentIds);
      // Authoritative provenance for each content id resolved in this txn.
      // Claims may only inherit URL/author from entries here — never invent.
      const contentProvenance = new Map<number, ContentProvenance>();

      const recordProvenance = (contentId: number, item: FilteredDbItem) => {
        const url = nonBlank(item.url) ?? nonBlank(item.source_url);
        const sourceIdentifier =
          nonBlank(item.source_identifier) ??
          nonBlank(item.sourceIdentifier) ??
          nonBlank(item.identifier);
        const authorName = nonBlank(item.author_name) ?? nonBlank(item.authorName);
        const author = nonBlank(item.author);
        const authorCategory = nonBlank(item.authorCategory) ?? nonBlank(item.author_category);
        contentProvenance.set(contentId, {
          url,
          sourceIdentifier,
          authorName,
          author,
          authorCategory,
          contentText: sourceTextOf(item),
        });
      };

      // First, store all content and collect their database IDs
      for (const item of filtered) {
        const dbItem = item as FilteredDbItem;

        const publishedAt =
          item.publishedAt instanceof Date
            ? item.publishedAt
            : dbItem.published_at
              ? new Date(dbItem.published_at)
              : new Date();

        // If content already has a database ID, use it directly (from getRecent/getUnprocessed)
        if (typeof item.id === 'number' && item.id > 0) {
          const externalId = normalizeExternalId(
            String(dbItem.external_id ?? '').trim() || `${item.source}_${publishedAt.getTime()}`
          );
          contentIdMap.set(externalId, item.id);
          recordProvenance(item.id, {
            ...dbItem,
            url: item.url ?? dbItem.url,
            author: item.author ?? dbItem.author,
          });
          processedIdSet.add(item.id);
          continue;
        }

        // Handle both snake_case (from DB) and camelCase (from fetcher) sourceId
        const sourceId = item.sourceId || dbItem.source_id || 0;
        if (sourceId === 0) {
          console.warn(`Skipping content with no sourceId: ${item.url || item.title}`);
          continue;
        }

        const externalId = normalizeExternalId(
          (typeof item.id === 'string' ? item.id : '').trim() ||
            `${item.source}_${publishedAt.getTime()}`
        );
        const contentId = await this.contentStore.upsert(
          {
            sourceId,
            externalId,
            url: item.url,
            title: item.title,
            contentText: extractContentText(dbItem),
            contentType: item.sourceType,
            author: item.author,
            publishedAt,
            metadata: item.metadata,
          },
          client
        );
        contentIdMap.set(externalId, contentId);
        recordProvenance(contentId, {
          ...dbItem,
          url: item.url,
          author: item.author,
          // Fresh inserts: source identity is the content author handle when
          // the join row is not present; never synthesize a URL.
          source_identifier:
            dbItem.source_identifier || dbItem.sourceIdentifier || dbItem.identifier || item.author,
          author_name: dbItem.author_name || dbItem.authorName,
        });
        processedIdSet.add(contentId);
      }

      // The set of content IDs actually stored in this batch. A claim may only
      // be attributed to one of these.
      const validContentIds = new Set(contentIdMap.values());

      let storedCount = 0;

      // Now store claims with proper contentId references AND embeddings
      for (const claim of claims) {
        // Resolve only from the server-selected numeric contentId. Model
        // sourceUrl must not reparent evidence onto another batch item.
        const contentId = typeof claim.contentId === 'number' ? claim.contentId : undefined;

        // Only accept a reference we actually stored. Never guess an attribution:
        // for a provenance-driven system, a claim linked to the wrong source is
        // far worse than a dropped claim.
        if (!contentId || !validContentIds.has(contentId)) {
          console.warn('Dropping claim: unresolved content record');
          continue;
        }

        const prov = contentProvenance.get(contentId);
        const originalQuote =
          typeof claim.originalQuote === 'string' ? claim.originalQuote.trim() : '';
        if (!originalQuote) {
          console.warn('Dropping claim: missing originalQuote');
          continue;
        }
        // Validate against the exact resolved batch item, never arbitrary sourceUrl.
        const sourceText = prov?.contentText ?? '';
        if (!sourceText.includes(originalQuote)) {
          console.warn('Dropping claim: originalQuote not found in source');
          continue;
        }

        // Derive source identity only from resolved selected-content provenance.
        // Model-supplied sourceUrl/author/authorCategory cannot reparent evidence.
        const sourceUrl = nonBlank(prov?.url);
        const author =
          nonBlank(prov?.sourceIdentifier) ??
          nonBlank(prov?.authorName) ??
          nonBlank(prov?.author);
        const authorCategory = nonBlank(prov?.authorCategory) ?? claim.authorCategory;

        const record: EnrichedClaim = {
          id: claim.id,
          contentId,
          claimText: claim.claimText,
          claimType: claim.claimType,
          topic: claim.topic,
          rawTopic: claim.rawTopic,
          stance: claim.stance,
          bullishness: claim.bullishness,
          confidence: claim.confidence,
          timeframe: claim.timeframe ?? undefined,
          targetEntity: claim.targetEntity,
          evidenceProvided: claim.evidenceProvided,
          quoteworthiness: claim.quoteworthiness,
          relatedTo: claim.relatedTo,
          originalQuote,
          author,
          authorCategory,
          sourceUrl,
          extractedAt: claim.extractedAt,
          embedding: claim.embedding,
          relatedClaims: claim.relatedClaims,
          potentialContradictions: claim.potentialContradictions,
        };
        await this.claimStore.upsert(record, client);
        storedCount += 1;
      }

      // Mark ALL input content IDs (including filtered-out noise) only after
      // claim writes succeed — still inside the same transaction.
      const processedIds = [...processedIdSet];
      if (processedIds.length > 0) {
        await this.contentStore.markProcessed(processedIds, client);
      }

      await client.query('COMMIT');
      return storedCount;
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        releaseErr = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
        console.error('Failed to rollback transaction; destroying PG client:', releaseErr);
      }
      throw e;
    } finally {
      client.release(releaseErr);
    }
  }

  // ============================================================================
  // SYNTHESIS
  // ============================================================================

  private groupByTopic<T extends { topic?: string }>(claims: T[]): Record<string, T[]> {
    const groups: Record<string, T[]> = {};
    for (const claim of claims) {
      const topic = normalizeTopic(claim.topic);
      if (!groups[topic]) groups[topic] = [];
      groups[topic].push(claim);
    }
    return groups;
  }

  private async synthesizeTopic(topic: string, claims: unknown[]): Promise<TopicSynthesis> {
    if (!this.agent) {
      throw new Error('Pipeline agent is required for synthesis');
    }
    const result = await this.agent.synthesize(claims, topic);
    const canonical = toCanonicalTopicSynthesis(result, { topic, claimCount: claims.length });
    if (canonical.unsupported) {
      throw new ModelRoutingError('schema');
    }
    return canonical;
  }

  private async generateHypeAssessment(syntheses: TopicSynthesis[]): Promise<HypeAssessment> {
    if (!this.agent) {
      throw new Error('Pipeline agent is required for hype assessment');
    }
    const result = await this.agent.useSkill('hype-assessment', { syntheses });
    const parsed = HypeAssessmentSchema.safeParse(result);
    if (!parsed.success) {
      throw new ModelRoutingError('schema');
    }
    return parsed.data as HypeAssessment;
  }

  // ============================================================================
  // UTILITIES
  // ============================================================================

  /**
   * Initialize the orchestrator (no-op, skills are loaded on demand)
   */
  async initialize(): Promise<void> {
    // Skills and agents are loaded on demand by the agent SDK
  }

  async listSkills(): Promise<string[]> {
    return [];
  }

  async listAgents(): Promise<string[]> {
    return [];
  }

  async useSkill(skillName: string, input: unknown): Promise<unknown> {
    if (!this.agent) {
      throw new Error('Pipeline agent is required');
    }
    return this.agent.useSkill(skillName, input);
  }

  async spawnSubagent(_agentName: string, _task: string): Promise<unknown> {
    throw new Error('Subagents are not available on the production pipeline agent');
  }
}

// ============================================================================
// EXPORTS
// ============================================================================

export { ContentStore, ClaimStore, SynthesisStore } from './storage';
export { EmbeddingService } from './embeddings';
export { AIIntelFetcher, seedSources } from './fetcher';
