/**
 * Storage Layer
 *
 * PostgreSQL with pgvector for:
 * - Content storage
 * - Claim storage with embeddings
 * - Synthesis results
 * - Prediction tracking
 */

import pg from 'pg';
const { Pool } = pg;
type PoolType = InstanceType<typeof Pool>;
type DbClient = pg.PoolClient;

import { applyMigrations } from './migrations/runner';
import { predictionIdFromClaimId } from './migrations/prediction-id';
import { normalizeAuthorRole } from './author-side';
import { normalizeExternalId } from './external-id';
import { storedTopicFields, normalizeTopic } from './topic-taxonomy';
import { toCanonicalTopicSynthesis, type TopicSynthesis } from './topic-synthesis';

import type { SourceType, ContentCategory } from './types';

// ============================================================================
// TYPES
// ============================================================================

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

export interface Content {
  id?: number;
  sourceId: number;
  /** Upstream GUID/link, normalized to VARCHAR(255) by ContentStore.upsert. */
  externalId: string;
  url?: string;
  title?: string;
  contentText?: string;
  contentHtml?: string;
  contentType?: string;
  author?: string;
  /** Joined sources.identifier when selected via getRecent/getUnprocessed. */
  sourceIdentifier?: string;
  publishedAt?: Date;
  fetchedAt?: Date;
  processedAt?: Date;  // Track when content was processed
  wordCount?: number;
  metadata?: Record<string, any>;
}

export interface FilteredContent extends Content {
  relevanceScore: number;
  primaryTopic: string;
  isSubstantive: boolean;
  authorCategory: string;
}

export interface ExtractedClaim {
  id?: string;
  contentId: number;
  claimText: string;
  claimType: string;
  topic: string;
  /** Original nonblank source spelling when it differs from canonical topic. */
  rawTopic?: string | null;
  stance: string;
  bullishness: number;
  confidence: number;
  timeframe?: string;
  targetEntity?: string;
  evidenceProvided?: string;
  quoteworthiness?: number;
  relatedTo?: string[];
  originalQuote?: string;
  author?: string;
  authorCategory?: string;
  sourceUrl?: string;
  extractedAt?: Date;
}

export interface EnrichedClaim extends ExtractedClaim {
  embedding?: number[];
  relatedClaims?: string[];
  potentialContradictions?: string[];
}

export interface SynthesisResult {
  id?: number;
  generatedAt: Date;
  lookbackDays: number;
  syntheses: TopicSynthesis[];
  hypeAssessment: any;
  digest?: any;
}

export interface Prediction {
  id?: string;
  claimId: string;
  text: string;
  author: string;
  confidence: number;
  timeframe: string;
  topic: string;
  rawTopic?: string | null;
  madeAt: Date;
  verifiedAt?: Date;
  status?: string;
  accuracyScore?: number;
  evidence?: string;
}

// ============================================================================
// BASE STORE
// ============================================================================

class BaseStore {
  protected pool: PoolType;
  private closing: Promise<void> | null = null;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, connectionTimeoutMillis: 10000, statement_timeout: 60000, query_timeout: 65000 });
  }

  async query<T>(sql: string, params?: any[], client?: DbClient): Promise<T[]> {
    const result = await (client ?? this.pool).query(sql, params);
    return result.rows;
  }

  async queryOne<T>(sql: string, params?: any[], client?: DbClient): Promise<T | null> {
    const rows = await this.query<T>(sql, params, client);
    return rows[0] || null;
  }

  async execute(sql: string, params?: any[], client?: DbClient): Promise<void> {
    await (client ?? this.pool).query(sql, params);
  }

  /**
   * Acquire a dedicated client for a multi-statement transaction. The caller
   * is responsible for BEGIN/COMMIT/ROLLBACK and for calling client.release().
   */
  async connect(): Promise<DbClient> {
    return this.pool.connect();
  }

  /** Close the underlying pool. Idempotent; concurrent callers share one end(). */
  async close(): Promise<void> {
    if (!this.closing) {
      this.closing = Promise.resolve(this.pool.end()).then(() => undefined);
    }
    await this.closing;
  }
}

// ============================================================================
// CONTENT STORE
// ============================================================================

export class ContentStore extends BaseStore {
  /**
   * Final write boundary for content.external_id: trim, preserve <=255
   * characters, or replace oversized identifiers with sha256:<hex>.
   * Callers must apply their blank-id fallback before this method.
   */
  async upsert(content: Content, client?: DbClient): Promise<number> {
    const externalId = normalizeExternalId(content.externalId);
    const result = await this.queryOne<{ id: number }>(`
      INSERT INTO content (
        source_id, external_id, url, title, content_text, content_html,
        content_type, author, published_at, fetched_at, word_count, metadata
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), $10, $11)
      ON CONFLICT (source_id, external_id) DO UPDATE SET
        content_text = EXCLUDED.content_text,
        content_html = EXCLUDED.content_html,
        word_count = EXCLUDED.word_count,
        metadata = EXCLUDED.metadata,
        fetched_at = NOW()
      RETURNING id
    `, [
      content.sourceId,
      externalId,
      content.url,
      content.title,
      content.contentText,
      content.contentHtml,
      content.contentType,
      content.author,
      content.publishedAt,
      content.wordCount,
      JSON.stringify(content.metadata || {})
    ], client);

    return result!.id;
  }
  
  async upsertMany(contents: Content[]): Promise<void> {
    for (const content of contents) {
      await this.upsert(content);
    }
  }
  
  async getRecent(days: number, sourceTypes?: string[]): Promise<Content[]> {
    const safeDays = Math.max(0, Math.floor(Number(days) || 0));
    const params: any[] = [safeDays];

    let sql = `
      SELECT c.*, s.type as source_type, s.author_name, s.category,
             s.identifier as source_identifier
      FROM content c
      JOIN sources s ON c.source_id = s.id
      WHERE c.published_at > NOW() - make_interval(days => $1)
    `;

    if (sourceTypes?.length) {
      params.push(sourceTypes);
      sql += ` AND s.type = ANY($${params.length})`;
    }

    sql += ` ORDER BY c.published_at DESC`;

    return this.query<Content>(sql, params);
  }
  
  async getBySource(sourceId: number, limit = 100): Promise<Content[]> {
    return this.query<Content>(`
      SELECT * FROM content
      WHERE source_id = $1
      ORDER BY published_at DESC
      LIMIT $2
    `, [sourceId, limit]);
  }

  async getUnprocessed(days: number, limit = 100): Promise<Content[]> {
    const MAX_UNPROCESSED_LIMIT = 500;
    const safeDays = Math.max(0, Math.floor(Number(days) || 0));
    // Defense-in-depth: clamp independently of scheduler env validation.
    const safeLimit = Math.min(
      MAX_UNPROCESSED_LIMIT,
      Math.max(1, Math.floor(Number(limit) || 100))
    );
    return this.query<Content>(`
      SELECT c.*, s.type as source_type, s.author_name, s.category,
             s.identifier as source_identifier
      FROM content c
      JOIN sources s ON c.source_id = s.id
      WHERE c.published_at > NOW() - make_interval(days => $1)
        AND c.published_at <= NOW()
        AND c.processed_at IS NULL
      ORDER BY c.published_at ASC, c.id ASC
      LIMIT $2
    `, [safeDays, safeLimit]);
  }

  async markProcessed(ids: number[], client?: DbClient): Promise<void> {
    if (ids.length === 0) return;
    await this.execute(`
      UPDATE content SET processed_at = NOW()
      WHERE id = ANY($1)
    `, [ids], client);
  }
}

// ============================================================================
// CLAIM STORE
// ============================================================================

export class ClaimStore extends BaseStore {
  async upsert(claim: EnrichedClaim, client?: DbClient): Promise<string> {
    const id = claim.id || this.generateId();
    const stored = storedTopicFields(claim);

    await this.execute(`
      INSERT INTO extracted_claims (
        id, content_id, claim_text, claim_type, topic, raw_topic, stance,
        bullishness, confidence, timeframe, target_entity,
        evidence_provided, quoteworthiness, related_to, original_quote,
        author, author_category, source_url, extracted_at, metadata
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, NOW(), $19)
      ON CONFLICT (id) DO UPDATE SET
        claim_text = EXCLUDED.claim_text,
        topic = EXCLUDED.topic,
        raw_topic = COALESCE(EXCLUDED.raw_topic, extracted_claims.raw_topic),
        bullishness = EXCLUDED.bullishness,
        confidence = EXCLUDED.confidence,
        metadata = EXCLUDED.metadata,
        original_quote = COALESCE(NULLIF(btrim(extracted_claims.original_quote), ''), EXCLUDED.original_quote),
        source_url = COALESCE(NULLIF(btrim(extracted_claims.source_url), ''), EXCLUDED.source_url),
        author = COALESCE(NULLIF(btrim(extracted_claims.author), ''), EXCLUDED.author)
    `, [
      id,
      claim.contentId,
      claim.claimText,
      claim.claimType,
      stored.topic,
      stored.rawTopic,
      claim.stance,
      claim.bullishness,
      claim.confidence,
      claim.timeframe,
      claim.targetEntity,
      claim.evidenceProvided,
      claim.quoteworthiness,
      claim.relatedTo,
      claim.originalQuote,
      claim.author,
      normalizeAuthorRole(claim.authorCategory),
      claim.sourceUrl,
      JSON.stringify({
        relatedClaims: claim.relatedClaims,
        potentialContradictions: claim.potentialContradictions
      })
    ], client);

    // Store embedding if present
    if (claim.embedding) {
      await this.storeEmbedding(id, claim.claimText, claim.embedding, client);
    }

    if (claim.claimType === 'prediction') {
      await this.execute(`
        INSERT INTO predictions (
          id, claim_id, text, author, confidence, timeframe,
          topic, raw_topic, made_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (claim_id) WHERE claim_id IS NOT NULL DO UPDATE SET
          text = EXCLUDED.text,
          author = EXCLUDED.author,
          confidence = EXCLUDED.confidence,
          timeframe = EXCLUDED.timeframe,
          topic = EXCLUDED.topic,
          raw_topic = COALESCE(EXCLUDED.raw_topic, predictions.raw_topic),
          made_at = COALESCE(EXCLUDED.made_at, predictions.made_at),
          updated_at = NOW()
      `, [
        predictionIdFromClaimId(id),
        id,
        claim.claimText,
        claim.author ?? '',
        claim.confidence,
        claim.timeframe ?? '',
        stored.topic,
        stored.rawTopic,
        claim.extractedAt ?? new Date(),
      ], client);
    }

    return id;
  }
  
  async upsertMany(claims: EnrichedClaim[]): Promise<void> {
    for (const claim of claims) {
      await this.upsert(claim);
    }
  }
  
  async getRecent(days: number): Promise<ExtractedClaim[]> {
    const safeDays = Math.max(0, Math.floor(Number(days) || 0));
    return this.query<ExtractedClaim>(`
      SELECT e.* FROM extracted_claims e JOIN content c ON e.content_id = c.id
      WHERE e.extracted_at > NOW() - make_interval(days => $1)
        AND c.published_at > NOW() - make_interval(days => $1)
        AND c.published_at <= NOW()
      ORDER BY e.extracted_at DESC
    `, [safeDays]);
  }

  async getByTopic(topic: string, days?: number): Promise<ExtractedClaim[]> {
    let sql = `SELECT * FROM extracted_claims WHERE topic = $1`;
    const params: any[] = [normalizeTopic(topic)];

    if (days) {
      params.push(Math.max(0, Math.floor(Number(days) || 0)));
      sql += ` AND extracted_at > NOW() - make_interval(days => $${params.length})`;
    }

    sql += ` ORDER BY extracted_at DESC`;

    return this.query<ExtractedClaim>(sql, params);
  }

  async getByAuthorCategory(category: string, days?: number): Promise<ExtractedClaim[]> {
    let sql = `SELECT * FROM extracted_claims WHERE author_category = $1`;
    const params: any[] = [category];

    if (days) {
      params.push(Math.max(0, Math.floor(Number(days) || 0)));
      sql += ` AND extracted_at > NOW() - make_interval(days => $${params.length})`;
    }

    sql += ` ORDER BY extracted_at DESC`;

    return this.query<ExtractedClaim>(sql, params);
  }
  
  async findSimilar(embedding: number[], options: {
    limit?: number;
    excludeId?: string;
    minSimilarity?: number;
  } = {}): Promise<{ claim: ExtractedClaim; similarity: number }[]> {
    const { limit = 5, excludeId, minSimilarity = 0.5 } = options;
    
    // Using pgvector cosine distance
    let sql = `
      SELECT 
        c.*,
        1 - (e.embedding <=> $1::vector) as similarity
      FROM content_embeddings e
      JOIN extracted_claims c ON c.id = e.content_id::text
      WHERE 1 - (e.embedding <=> $1::vector) > $2
    `;
    
    const params: any[] = [`[${embedding.join(',')}]`, minSimilarity];
    
    if (excludeId) {
      sql += ` AND c.id != $3`;
      params.push(excludeId);
    }
    
    sql += ` ORDER BY e.embedding <=> $1::vector LIMIT $${params.length + 1}`;
    params.push(limit);
    
    const rows = await this.query<ExtractedClaim & { similarity: number }>(sql, params);
    
    return rows.map(row => ({
      claim: row,
      similarity: row.similarity
    }));
  }
  
  async storeEmbedding(claimId: string, text: string, embedding: number[], client?: DbClient): Promise<void> {
    await this.execute(`
      INSERT INTO content_embeddings (content_id, chunk_index, chunk_text, embedding)
      VALUES ($1, 0, $2, $3::vector)
      ON CONFLICT (content_id, chunk_index) DO UPDATE SET
        chunk_text = EXCLUDED.chunk_text,
        embedding = EXCLUDED.embedding
    `, [claimId, text, `[${embedding.join(',')}]`], client);
  }
  
  private generateId(): string {
    return `claim_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  }
}

// ============================================================================
// SYNTHESIS STORE
// ============================================================================

export class SynthesisStore extends BaseStore {
  async save(result: Omit<SynthesisResult, 'syntheses'> & { syntheses: readonly unknown[] }): Promise<number> {
    const row = await this.queryOne<{ id: number }>(`
      INSERT INTO synthesis_results (
        generated_at, lookback_days, syntheses, hype_assessment, digest
      ) VALUES ($1, $2, $3, $4, $5)
      RETURNING id
    `, [
      result.generatedAt,
      result.lookbackDays,
      JSON.stringify(result.syntheses.map((item) => toCanonicalTopicSynthesis(item))),
      JSON.stringify(result.hypeAssessment),
      result.digest ? JSON.stringify(result.digest) : null
    ]);
    
    return row!.id;
  }
  
  async getLatest(): Promise<SynthesisResult | null> {
    return this.queryOne<SynthesisResult>(`
      SELECT * FROM synthesis_results
      ORDER BY generated_at DESC
      LIMIT 1
    `);
  }
  
  async getRecent(count = 10): Promise<SynthesisResult[]> {
    return this.query<SynthesisResult>(`
      SELECT * FROM synthesis_results
      ORDER BY generated_at DESC
      LIMIT $1
    `, [count]);
  }
}

// ============================================================================
// PREDICTION TRACKER
// ============================================================================

export class PredictionTracker extends BaseStore {
  async record(prediction: Prediction): Promise<string> {
    const id = prediction.id || `pred_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const stored = storedTopicFields(prediction);
    
    await this.execute(`
      INSERT INTO predictions (
        id, claim_id, text, author, confidence, timeframe,
        topic, raw_topic, made_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (claim_id) WHERE claim_id IS NOT NULL DO UPDATE SET
        text = EXCLUDED.text,
        author = EXCLUDED.author,
        confidence = EXCLUDED.confidence,
        timeframe = EXCLUDED.timeframe,
        topic = EXCLUDED.topic,
        raw_topic = COALESCE(EXCLUDED.raw_topic, predictions.raw_topic),
        made_at = COALESCE(EXCLUDED.made_at, predictions.made_at),
        updated_at = NOW()
    `, [
      id,
      prediction.claimId,
      prediction.text,
      prediction.author,
      prediction.confidence,
      prediction.timeframe,
      stored.topic,
      stored.rawTopic,
      prediction.madeAt
    ]);
    
    return id;
  }
  
  async updateStatus(id: string, status: string, accuracyScore?: number, evidence?: string): Promise<void> {
    await this.execute(`
      UPDATE predictions SET
        status = $2,
        accuracy_score = $3,
        evidence = $4,
        verified_at = NOW(),
        updated_at = NOW()
      WHERE id = $1
    `, [id, status, accuracyScore, evidence]);
  }
  
  async getPending(timeframe?: string): Promise<Prediction[]> {
    let sql = `
      SELECT * FROM predictions
      WHERE status IN ('pending', 'too-early')
    `;
    
    const params: any[] = [];
    
    if (timeframe) {
      sql += ` AND timeframe = $1`;
      params.push(timeframe);
    }
    
    sql += ` ORDER BY made_at ASC`;
    
    return this.query<Prediction>(sql, params);
  }
  
  async getByAuthor(author: string): Promise<Prediction[]> {
    return this.query<Prediction>(`
      SELECT * FROM predictions
      WHERE author = $1
      ORDER BY made_at DESC
    `, [author]);
  }
  
  async getAccuracyStats(author?: string): Promise<{
    total: number;
    verified: number;
    falsified: number;
    partiallyVerified: number;
    pending: number;
    averageAccuracy: number;
  }> {
    let whereClause = '';
    const params: any[] = [];
    
    if (author) {
      whereClause = 'WHERE author = $1';
      params.push(author);
    }
    
    const row = await this.queryOne<any>(`
      SELECT
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE status = 'verified') as verified,
        COUNT(*) FILTER (WHERE status = 'falsified') as falsified,
        COUNT(*) FILTER (WHERE status = 'partially-verified') as partially_verified,
        COUNT(*) FILTER (WHERE status IN ('pending', 'too-early')) as pending,
        AVG(accuracy_score) FILTER (WHERE accuracy_score IS NOT NULL) as avg_accuracy
      FROM predictions
      ${whereClause}
    `, params);
    
    return {
      total: parseInt(row.total),
      verified: parseInt(row.verified),
      falsified: parseInt(row.falsified),
      partiallyVerified: parseInt(row.partially_verified),
      pending: parseInt(row.pending),
      averageAccuracy: parseFloat(row.avg_accuracy) || 0
    };
  }
}

// ============================================================================
// SOURCE STORE
// ============================================================================

export class SourceStore extends BaseStore {
  async upsert(source: Source): Promise<number> {
    const row = await this.queryOne<{ id: number }>(`
      INSERT INTO sources (
        type, identifier, author_name, category, tags,
        fetch_frequency_hours, is_active
      ) VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, true))
      ON CONFLICT (type, identifier) DO UPDATE SET
        author_name = EXCLUDED.author_name,
        category = EXCLUDED.category,
        tags = EXCLUDED.tags,
        is_active = COALESCE($7, sources.is_active)
      RETURNING id
    `, [
      source.type,
      source.identifier,
      source.authorName,
      source.category,
      source.tags,
      source.fetchFrequencyHours || 24,
      source.isActive === undefined ? null : source.isActive
    ]);
    
    return row!.id;
  }
  
  async getActive(): Promise<Source[]> {
    return this.query<Source>(`
      SELECT * FROM sources
      WHERE is_active = true
      ORDER BY type, identifier
    `);
  }
  
  async getByType(type: string, dueOnly = false): Promise<Source[]> {
    return this.query<Source>(`
      SELECT *, last_fetched AS "lastFetched", author_name AS "authorName" FROM sources
      WHERE type = $1 AND is_active = true
      ${dueOnly ? 'AND (last_fetched IS NULL OR last_fetched <= NOW() - make_interval(hours => fetch_frequency_hours))' : ''}
      ORDER BY identifier
    `, [type]);
  }
  
  async markFetched(id: number): Promise<void> {
    await this.execute(`
      UPDATE sources SET last_fetched = NOW()
      WHERE id = $1
    `, [id]);
  }
  
  async getDueForFetch(): Promise<Source[]> {
    return this.query<Source>(`
      SELECT *, last_fetched AS "lastFetched", author_name AS "authorName" FROM sources
      WHERE is_active = true
        AND (
          last_fetched IS NULL
          OR last_fetched < NOW() - (fetch_frequency_hours || ' hours')::interval
        )
      ORDER BY last_fetched ASC NULLS FIRST
    `);
  }
}

// ============================================================================
// DATABASE INITIALIZATION
// ============================================================================

export async function initializeDatabase(
  connectionString: string,
  embeddingDimension: number = 768
): Promise<void> {
  // Guard: dimension is interpolated into DDL, so it must be a safe integer.
  const dim = Math.floor(embeddingDimension);
  if (!Number.isInteger(dim) || dim < 1 || dim > 16000) {
    throw new Error(`Invalid embedding dimension: ${embeddingDimension}`);
  }

  const pool = new Pool({ connectionString });

  try {
  // Create extensions
  await pool.query(`CREATE EXTENSION IF NOT EXISTS vector`);

  // Create tables
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sources (
      id SERIAL PRIMARY KEY,
      type VARCHAR(50) NOT NULL,
      identifier VARCHAR(255) NOT NULL,
      author_name VARCHAR(255),
      category VARCHAR(100),
      tags TEXT[],
      last_fetched TIMESTAMPTZ,
      fetch_frequency_hours INT DEFAULT 24,
      is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(type, identifier)
    );
    
    CREATE TABLE IF NOT EXISTS content (
      id SERIAL PRIMARY KEY,
      source_id INT REFERENCES sources(id),
      external_id VARCHAR(255) NOT NULL,
      url TEXT,
      title TEXT,
      content_text TEXT,
      content_html TEXT,
      content_type VARCHAR(50),
      author VARCHAR(255),
      published_at TIMESTAMPTZ,
      fetched_at TIMESTAMPTZ DEFAULT NOW(),
      processed_at TIMESTAMPTZ,  -- Track when content was processed
      word_count INT,
      metadata JSONB,
      UNIQUE(source_id, external_id)
    );
    
    CREATE TABLE IF NOT EXISTS extracted_claims (
      id VARCHAR(100) PRIMARY KEY,
      content_id INT REFERENCES content(id),
      claim_text TEXT NOT NULL,
      claim_type VARCHAR(50),
      topic VARCHAR(100),
      stance VARCHAR(20),
      bullishness FLOAT,
      confidence FLOAT,
      timeframe VARCHAR(50),
      target_entity VARCHAR(255),
      evidence_provided VARCHAR(50),
      quoteworthiness FLOAT,
      related_to TEXT[],
      original_quote TEXT,
      author VARCHAR(255),
      author_category VARCHAR(50),
      source_url TEXT,
      extracted_at TIMESTAMPTZ DEFAULT NOW(),
      metadata JSONB
    );
    
    CREATE TABLE IF NOT EXISTS content_embeddings (
      id SERIAL PRIMARY KEY,
      content_id VARCHAR(100) NOT NULL,  -- stores the extracted_claims.id this embedding belongs to
      chunk_index INT DEFAULT 0,
      chunk_text TEXT,
      embedding vector(${dim}),  -- sized to the configured embedding provider
      UNIQUE(content_id, chunk_index)
    );
    
    CREATE TABLE IF NOT EXISTS synthesis_results (
      id SERIAL PRIMARY KEY,
      generated_at TIMESTAMPTZ NOT NULL,
      lookback_days INT,
      syntheses JSONB,
      hype_assessment JSONB,
      digest JSONB
    );
    
    CREATE TABLE IF NOT EXISTS predictions (
      id VARCHAR(100) PRIMARY KEY,
      claim_id VARCHAR(100) REFERENCES extracted_claims(id),
      text TEXT NOT NULL,
      author VARCHAR(255),
      confidence FLOAT,
      timeframe VARCHAR(50),
      topic VARCHAR(100),
      made_at TIMESTAMPTZ NOT NULL,
      verified_at TIMESTAMPTZ,
      status VARCHAR(50) NOT NULL DEFAULT 'pending',
      accuracy_score FLOAT,
      evidence TEXT,
      due_at TIMESTAMPTZ,
      next_observable TEXT,
      next_question TEXT,
      outcome_summary TEXT,
      evidence_url TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT predictions_status_check CHECK (
        status IN (
          'pending',
          'too-early',
          'verified',
          'falsified',
          'partially-verified'
        )
      )
    );
    
    -- Indexes
    CREATE INDEX IF NOT EXISTS idx_content_published ON content(published_at);
    CREATE INDEX IF NOT EXISTS idx_content_source ON content(source_id, published_at);
    CREATE INDEX IF NOT EXISTS idx_claims_topic ON extracted_claims(topic);
    CREATE INDEX IF NOT EXISTS idx_claims_type ON extracted_claims(claim_type);
    CREATE INDEX IF NOT EXISTS idx_claims_author_cat ON extracted_claims(author_category);
    CREATE INDEX IF NOT EXISTS idx_claims_extracted ON extracted_claims(extracted_at);
    CREATE INDEX IF NOT EXISTS idx_predictions_status ON predictions(status);
    CREATE INDEX IF NOT EXISTS idx_predictions_author ON predictions(author);
    CREATE INDEX IF NOT EXISTS idx_predictions_claim_id ON predictions(claim_id);
  `);

  // NOTE: idx_predictions_due_at and the predictions_claim_id_unique partial
  // unique index are intentionally NOT created here. Migrations 001/003 own
  // them (001 creates idx_predictions_due_at; 003 creates the unique index
  // after a fail-closed duplicate check). This bootstrap must therefore
  // ALWAYS end with applyMigrations(pool) below — any future bootstrap-only
  // path that skips applyMigrations would silently miss those indexes.

  // ivfflat supports up to 2000 dimensions. For larger embeddings (e.g.
  // OpenAI text-embedding-3-large at 3072) skip the ANN index; queries still
  // work via exact search.
  if (dim <= 2000) {
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_embeddings_vector
        ON content_embeddings USING ivfflat (embedding vector_cosine_ops)
    `);
  } else {
    console.warn(
      `Embedding dimension ${dim} exceeds ivfflat's 2000-dim limit; ` +
      `skipping ANN index (exact search will be used).`
    );
  }

  await applyMigrations(pool);
  } finally {
    await pool.end();
  }
}
