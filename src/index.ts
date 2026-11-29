import { randomUUID } from 'node:crypto';
/**
 * AI Intelligence Extraction & Synthesis Layer
 *
 * Architecture:
 * - Claude Agent SDK: Skills-based extraction via .claude/skills/
 * - GLM 4.7 (via Z.ai): Bulk filtering when haiku model is used
 * - Subagents: Isolated task execution via .claude/agents/
 *
 * Pipeline:
 * 1. INGEST: Raw content from fetchers → preprocessing
 * 2. FILTER: content-filter skill (routes to GLM via haiku)
 * 3. EXTRACT: claim-extraction skill (nuanced Claude analysis)
 * 4. ENRICH: Add embeddings, cross-references, topic tags
 * 5. SYNTHESIZE: topic-synthesis + hype-assessment skills
 * 6. OUTPUT: digest-generation skill produces weekly digest
 */

import { AIIntelAgent, GLMClient } from './agent-sdk-wrapper';
import {
  ContentStore,
  ClaimStore,
  SynthesisStore,
  createDatabasePool,
  type EnrichedClaim,
  type PoolType,
} from './storage';
import { EmbeddingService } from './embeddings';
import { FILTER_PROMPT } from './prompts';
import {
  applyFilterAssessments,
  extractBatchContentIds,
  extractContentText,
  normalizeClaimRecords,
  preFilterContent,
  resolveClaimAttribution,
  type ContentInputLike,
} from './core/pipeline-core';
import type {
  RawContent,
  FilteredContent,
  ExtractedClaim,
  HypeDelta,
} from './types';

// ============================================================================
// CONFIGURATION
// ============================================================================

export interface OrchestratorConfig {
  projectDir: string;
  dbUrl: string;
  pool?: PoolType;
  embeddingProvider?: 'ollama' | 'openai' | 'voyage';
  useSkills?: boolean;
  glmFallback?: boolean;
}

export interface ProcessingResult {
  processed: number;
  relevant: number;
  claimsExtracted: number;
  timestamp: Date;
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

interface TopicSynthesis {
  topic: string;
  claimCount: number; // For balanced digest coverage
  labConsensus: string;
  criticConsensus: string;
  agreements: string[];
  disagreements: Disagreement[];
  emergingNarratives: string[];
  predictions: Prediction[];
  evidenceQuality: number;
  hypeDelta: HypeDelta;
  synthesisNarrative: string;
}

interface Disagreement {
  point: string;
  labPosition: string;
  criticPosition: string;
}

interface Prediction {
  text: string;
  author: string;
  confidence: number;
  timeframe: string;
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
  source_id?: number;
  external_id?: string;
  published_at?: Date | string;
};

type EnrichedPipelineClaim = ExtractedClaim & {
  embedding?: number[];
  relatedClaims?: string[];
  potentialContradictions?: string[];
};

interface ClaimLike {
  topic?: string;
  claimText?: string;
  claim_text?: string;
  author?: string;
  authorCategory?: string;
  author_category?: string;
  stance?: string;
  bullishness?: number;
  confidence?: number;
  claimType?: string;
  claim_type?: string;
}

// ============================================================================
// MAIN ORCHESTRATOR
// ============================================================================

export class AIIntelOrchestrator {
  private agent: AIIntelAgent;
  private glm: GLMClient | null = null;
  private readonly pool: PoolType;
  private readonly ownsPool: boolean;
  public contentStore: ContentStore;
  public claimStore: ClaimStore;
  public synthesisStore: SynthesisStore;
  private embeddings: EmbeddingService;
  private useSkills: boolean;
  private glmFallback: boolean;

  constructor(config: OrchestratorConfig) {
    this.agent = new AIIntelAgent({
      projectDir: config.projectDir
    });

    if (config.glmFallback) {
      this.glm = new GLMClient();
    }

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
    this.glmFallback = config.glmFallback || false;
  }

  /**
   * Main processing pipeline.
   * All content upserts, claim+embedding persistence, and processed_at marks
   * (including noise/filtered-out rows) commit atomically in one transaction.
   */
  async processBatch(rawContent: BatchContentItem[]): Promise<ProcessingResult> {
    console.log(`Processing batch of ${rawContent.length} items`);

    // Collect ALL input DB content IDs (including items that will be filtered out)
    const allContentIds = extractBatchContentIds(rawContent);

    const filtered = await this.filterStage(rawContent);
    console.log(`Filtered to ${filtered.length} relevant items`);

    const claims = await this.extractStage(filtered);
    console.log(`Extracted ${claims.length} claims`);

    const enriched = await this.enrichStage(claims);

    await this.storeResults(filtered, enriched, allContentIds);

    return {
      processed: rawContent.length,
      relevant: filtered.length,
      claimsExtracted: claims.length,
      timestamp: new Date()
    };
  }

  /**
   * Synthesis pipeline (runs separately, e.g. weekly)
   */
  async runSynthesis(options: SynthesisOptions = {}): Promise<SynthesisResult> {
    const {
      lookbackDays = 7,
      topics = null,
      generateDigest = true
    } = options;

    const recentClaims = await this.claimStore.getRecent(lookbackDays);
    const byTopic = this.groupByTopic(recentClaims);

    const syntheses: TopicSynthesis[] = [];

    for (const [topic, claims] of Object.entries(byTopic)) {
      if (topics && !topics.includes(topic)) continue;
      const synthesis = await this.synthesizeTopic(topic, claims);
      syntheses.push(synthesis);
    }

    const hypeAssessment = await this.generateHypeAssessment(syntheses);

    let digest: string | null = null;
    if (generateDigest) {
      digest = await this.agent.generateDigest(syntheses, hypeAssessment);
    }

    await this.synthesisStore.save({
      generatedAt: new Date(),
      lookbackDays,
      syntheses,
      hypeAssessment,
      digest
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

    if (this.useSkills) {
      // Process in batches of 20 (Agent SDK prompt limit)
      const BATCH_SIZE = 20;
      const allFiltered: FilteredContent[] = [];

      for (let i = 0; i < preFiltered.length; i += BATCH_SIZE) {
        const batch = preFiltered.slice(i, i + BATCH_SIZE);
        console.log(`  Filtering batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(preFiltered.length / BATCH_SIZE)} (${batch.length} items)`);

        const result = await this.agent.filterContent(batch);
        const filtered = this.applyFilterResults(batch, result);
        allFiltered.push(...filtered);
      }

      return allFiltered;
    } else if (this.glm && this.glmFallback) {
      return this.filterWithGLM(preFiltered);
    } else {
      return preFiltered.map(c => ({
        ...c,
        relevance: 1.0,
        topic: 'general' as const,
        contentType: 'opinion' as const,
        authorCategory: 'unknown' as const,
        isSubstantive: true,
        brief: ''
      }));
    }
  }

  private async filterWithGLM(content: BatchContentItem[]): Promise<FilteredContent[]> {
    const BATCH_SIZE = 20;
    const results: FilteredContent[] = [];

    for (let i = 0; i < content.length; i += BATCH_SIZE) {
      const batch = content.slice(i, i + BATCH_SIZE);
      const prompt = FILTER_PROMPT(batch);

      const response = await this.glm!.complete({
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
        responseFormat: { type: 'json_object' }
      });

      const parsed: unknown = JSON.parse(response.content);
      const filtered = this.applyFilterResults(batch, parsed);
      results.push(...filtered);
    }

    return results;
  }

  private applyFilterResults(content: BatchContentItem[], result: unknown): FilteredContent[] {
    return applyFilterAssessments(content, result);
  }

  // ============================================================================
  // STAGE 2: EXTRACT
  // ============================================================================

  private async extractStage(content: FilteredContent[]): Promise<EnrichedPipelineClaim[]> {
    if (this.useSkills) {
      // Process in batches of 10 (Agent SDK prompt limit for deeper extraction)
      const BATCH_SIZE = 10;
      const allClaims: EnrichedPipelineClaim[] = [];

      for (let i = 0; i < content.length; i += BATCH_SIZE) {
        const batch = content.slice(i, i + BATCH_SIZE);
        console.log(`  Extracting batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(content.length / BATCH_SIZE)} (${batch.length} items)`);

        const result = await this.agent.extractClaims(batch);
        const claims = this.normalizeClaimResults(result);
        allClaims.push(...claims);
      }

      return allClaims;
    } else {
      return this.extractDirect(content);
    }
  }

  private extractDirect(content: FilteredContent[]): EnrichedPipelineClaim[] {
    return content.map(item => ({
      id: randomUUID(),
      contentId: typeof item.id === 'number' ? item.id : undefined,
      claimText: extractContentText(item as ContentInputLike).slice(0, 500),
      claimType: 'opinion' as const,
      topic: item.topic || 'general',
      stance: 'neutral' as const,
      bullishness: 0.5,
      confidence: 0.5,
      timeframe: null,
      evidenceProvided: 'weak' as const,
      quoteworthiness: 0.3,
      relatedTo: [],
      author: item.author,
      authorCategory: item.authorCategory || 'unknown',
      sourceUrl: item.url,  // Used to link back to content during storage
      extractedAt: new Date()
    }));
  }

  private normalizeClaimResults(result: unknown): EnrichedPipelineClaim[] {
    return normalizeClaimRecords(result, () => randomUUID());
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
      await Promise.all(batch.map(async (claim) => {
        try {
          claim.embedding = await this.embeddings.embed(claim.claimText);
        } catch (e) {
          console.warn(`Failed to embed claim: ${e}`);
        }
      }));
    }
    return claims;
  }

  // ============================================================================
  // STAGE 4: STORE
  // ============================================================================

  private async storeResults(
    filtered: FilteredContent[],
    claims: EnrichedPipelineClaim[],
    additionalProcessedIds: number[] = []
  ): Promise<void> {
    if (filtered.length === 0 && claims.length === 0 && additionalProcessedIds.length === 0) {
      return;
    }

    // Content, claims (with embeddings), and processed_at marks for ALL batch
    // items commit together in a single transaction so a mid-batch failure can't
    // leave content marked processed without its claims or leave noise unmarked.
    const client = await this.contentStore.connect();
    let releaseErr: Error | undefined;
    try {
      await client.query('BEGIN');

      const contentIdMap = new Map<string, number>();
      const urlToContentId = new Map<string, number>();
      const processedIdSet = new Set<number>(additionalProcessedIds);

      // First, store all content and collect their database IDs
      for (const item of filtered) {
        const dbItem = item as FilteredContent & {
          source_id?: number;
          external_id?: string;
          content_text?: string;
          published_at?: Date | string;
        };

        const publishedAt =
          item.publishedAt instanceof Date
            ? item.publishedAt
            : dbItem.published_at
              ? new Date(dbItem.published_at)
              : new Date();

        // If content already has a database ID, use it directly (from getRecent/getUnprocessed)
        if (typeof item.id === 'number' && item.id > 0) {
          const externalId = dbItem.external_id || `${item.source}_${publishedAt.getTime()}`;
          contentIdMap.set(externalId, item.id);
          if (item.url) urlToContentId.set(item.url, item.id);
          processedIdSet.add(item.id);
          continue;
        }

        // Handle both snake_case (from DB) and camelCase (from fetcher) sourceId
        const sourceId = item.sourceId || dbItem.source_id || 0;
        if (sourceId === 0) {
          console.warn(`Skipping content with no sourceId: ${item.url || item.title}`);
          continue;
        }

        const externalId =
          typeof item.id === 'string' && item.id
            ? item.id
            : `${item.source}_${publishedAt.getTime()}`;
        const contentId = await this.contentStore.upsert({
          sourceId,
          externalId,
          url: item.url,
          title: item.title,
          contentText: extractContentText(dbItem),
          contentType: item.sourceType,
          author: item.author,
          publishedAt,
          metadata: item.metadata,
        }, client);
        contentIdMap.set(externalId, contentId);
        if (item.url) urlToContentId.set(item.url, contentId);
        processedIdSet.add(contentId);
      }

      // Mark all processed content (both relevant and filtered-out noise) atomically
      const allProcessedIds = Array.from(processedIdSet);
      if (allProcessedIds.length > 0) {
        await this.contentStore.markProcessed(allProcessedIds, client);
      }

      // The set of content IDs actually stored in this batch. A claim may only
      // be attributed to one of these.
      const validContentIds = new Set(contentIdMap.values());

      // Now store claims with proper contentId references AND embeddings
      for (const claim of claims) {
        const contentId = resolveClaimAttribution(
          claim,
          urlToContentId,
          contentIdMap,
          validContentIds
        );

        // Only accept a reference we actually stored. Never guess an attribution.
        if (contentId === null) {
          console.warn(`Dropping claim with unresolved content reference: "${claim.claimText?.slice(0, 50)}..."`);
          continue;
        }

        const record: EnrichedClaim = {
          id: claim.id,
          contentId,
          claimText: claim.claimText,
          claimType: claim.claimType,
          topic: claim.topic,
          stance: claim.stance,
          bullishness: claim.bullishness,
          confidence: claim.confidence,
          timeframe: claim.timeframe ?? undefined,
          targetEntity: claim.targetEntity,
          evidenceProvided: claim.evidenceProvided,
          quoteworthiness: claim.quoteworthiness,
          relatedTo: claim.relatedTo,
          originalQuote: claim.originalQuote,
          author: claim.author,
          authorCategory: claim.authorCategory,
          sourceUrl: claim.sourceUrl,
          extractedAt: claim.extractedAt,
          embedding: claim.embedding,
          relatedClaims: claim.relatedClaims,
          potentialContradictions: claim.potentialContradictions,
        };
        await this.claimStore.upsert(record, client);
      }

      await client.query('COMMIT');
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
      const topic = claim.topic || 'general';
      if (!groups[topic]) groups[topic] = [];
      groups[topic].push(claim);
    }
    return groups;
  }

  private async synthesizeTopic(topic: string, claims: ClaimLike[]): Promise<TopicSynthesis> {
    const result = await this.agent.synthesize(claims, topic);

    return {
      topic,
      claimCount: claims.length, // Include for balanced digest coverage
      labConsensus: result.labConsensus || '',
      criticConsensus: result.criticConsensus || '',
      agreements: result.agreements || [],
      disagreements: result.disagreements || [],
      emergingNarratives: result.emergingNarratives || [],
      predictions: result.predictions || [],
      evidenceQuality: result.evidenceQuality ?? 0.5,
      hypeDelta: result.hypeDelta || { delta: 0, labSentiment: 0.5, criticSentiment: 0.5, confidence: 0 },
      synthesisNarrative: result.synthesisNarrative || ''
    };
  }

  private async generateHypeAssessment(syntheses: TopicSynthesis[]): Promise<HypeAssessment> {
    const result = (await this.agent.useSkill('hype-assessment', { syntheses })) as Partial<HypeAssessment>;

    return {
      overhypedTopics: result.overhypedTopics || [],
      underhypedTopics: result.underhypedTopics || [],
      accuratelyAssessedTopics: result.accuratelyAssessedTopics || [],
      overallFieldSentiment: result.overallFieldSentiment ?? 0.5,
      summary: result.summary || ''
    };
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

  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.end();
    }
  }

  async listSkills(): Promise<string[]> {
    return this.agent.listSkills();
  }

  async listAgents(): Promise<string[]> {
    return this.agent.listAgents();
  }

  async useSkill(skillName: string, input: unknown): Promise<unknown> {
    return this.agent.useSkill(skillName, input);
  }

  async spawnSubagent(agentName: string, task: string): Promise<unknown> {
    return this.agent.spawnSubagent(agentName, task);
  }
}

// ============================================================================
// EXPORTS
// ============================================================================

export { AIIntelAgent, GLMClient, ZAI_CONFIG } from './agent-sdk-wrapper';
export { ContentStore, ClaimStore, SynthesisStore } from './storage';
export { EmbeddingService } from './embeddings';
export { AIIntelFetcher, seedSources } from './fetcher';
