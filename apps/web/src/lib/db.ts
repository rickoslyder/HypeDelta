/**
 * Database connection layer for the web frontend (Single DB Owner)
 *
 * Sole owner of PostgreSQL connections, reads, and writes in `apps/web`.
 * Never instantiate `new Pool()` or execute raw SQL writes outside this module.
 */

import pg from "pg";
import {
  LAB_CATEGORIES,
  CRITIC_CATEGORIES,
  clampInt,
} from "@hypedelta/core";

const { Pool } = pg;

// Singleton pool instance
let pool: InstanceType<typeof Pool> | null = null;

function getPool(): InstanceType<typeof Pool> {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL environment variable is required");
    }
    pool = new Pool({
      connectionString,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });
  }
  return pool;
}

// Helper function to execute queries (uses the shared singleton pool)
export async function query<T>(sql: string, params?: unknown[]): Promise<T[]> {
  const client = getPool();
  const result = await client.query(sql, params);
  return result.rows as T[];
}

export async function queryOne<T>(sql: string, params?: unknown[]): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows[0] || null;
}

// ============================================================================
// CLAIMS
// ============================================================================

export interface Claim {
  id: string;
  content_id: number;
  claim_text: string;
  claim_type: string;
  topic: string;
  stance: string | null;
  bullishness: number | null;
  confidence: number | null;
  timeframe: string | null;
  target_entity: string | null;
  evidence_provided: string | null;
  quoteworthiness: number | null;
  related_to: string[] | null;
  original_quote: string | null;
  supporting_quote: string | null;
  author_handle: string | null;
  author_category: string | null;
  source_url: string | null;
  extracted_at: string;
}

export async function getClaims(options: {
  topic?: string;
  author?: string;
  authorCategory?: string;
  claimType?: string;
  search?: string;
  days?: number;
  limit?: number;
  offset?: number;
}): Promise<{ claims: Claim[]; total: number }> {
  const { topic, author, authorCategory, claimType, search, days = 30, limit = 50, offset = 0 } = options;

  const safeDays = clampInt(days, 30, 1, 365);
  const safeLimit = clampInt(limit, 50, 1, 500);
  const safeOffset = clampInt(offset, 0, 0, 1_000_000);

  const conditions: string[] = [];
  const params: unknown[] = [];
  let paramIndex = 1;

  conditions.push(`e.extracted_at > NOW() - make_interval(days => $${paramIndex++})`);
  params.push(safeDays);

  if (topic) {
    conditions.push(`e.topic = $${paramIndex++}`);
    params.push(topic);
  }

  if (author) {
    // The authoritative author is the source identifier (extracted_claims.author
    // is frequently NULL), so filter via the content -> source relationship.
    conditions.push(`s.identifier = $${paramIndex++}`);
    params.push(author);
  }

  if (authorCategory) {
    conditions.push(`e.author_category = $${paramIndex++}`);
    params.push(authorCategory);
  }

  if (claimType) {
    conditions.push(`e.claim_type = $${paramIndex++}`);
    params.push(claimType);
  }

  if (search && search.trim()) {
    conditions.push(`e.claim_text ILIKE $${paramIndex++}`);
    params.push(`%${search.trim()}%`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const fromClause = `
     FROM extracted_claims e
     JOIN content c ON e.content_id = c.id
     JOIN sources s ON c.source_id = s.id`;

  const countResult = await queryOne<{ count: string }>(
    `SELECT COUNT(*) as count ${fromClause} ${whereClause}`,
    params
  );
  const total = parseInt(countResult?.count || "0", 10);

  const claims = await query<Claim>(
    `SELECT
       e.id, e.content_id, e.claim_text, e.claim_type, e.topic, e.stance, e.bullishness, e.confidence,
       e.timeframe, e.target_entity, e.evidence_provided, e.quoteworthiness, e.related_to,
       e.original_quote as supporting_quote, s.identifier as author_handle, e.author_category,
       e.source_url, e.extracted_at
     ${fromClause} ${whereClause}
     ORDER BY e.extracted_at DESC
     LIMIT $${paramIndex++} OFFSET $${paramIndex}`,
    [...params, safeLimit, safeOffset]
  );

  return { claims, total };
}

// ============================================================================
// TOPICS
// ============================================================================

export interface TopicStats {
  topic: string;
  claim_count: number;
  avg_bullishness: number | null;
  lab_count: number;
  critic_count: number;
}

export async function getTopicStats(days = 30): Promise<TopicStats[]> {
  const safeDays = clampInt(days, 30, 1, 365);
  return query<TopicStats>(
    `SELECT
       topic,
       COUNT(*) as claim_count,
       AVG(bullishness) as avg_bullishness,
       COUNT(*) FILTER (WHERE LOWER(author_category) = ANY($2::text[])) as lab_count,
       COUNT(*) FILTER (WHERE LOWER(author_category) = ANY($3::text[])) as critic_count
     FROM extracted_claims
     WHERE extracted_at > NOW() - make_interval(days => $1)
     GROUP BY topic
     ORDER BY claim_count DESC`,
    [safeDays, [...LAB_CATEGORIES], [...CRITIC_CATEGORIES]]
  );
}

// ============================================================================
// SYNTHESIS
// ============================================================================

export interface SynthesisResult {
  id: number;
  generated_at: string;
  lookback_days: number;
  digest_markdown: string | null;
  syntheses: Array<{
    topic: string;
    summary?: string;
    keyDebates?: Array<{ summary: string; labPosition?: string; criticPosition?: string }>;
  }> | null;
  hype_assessment: {
    overallSentiment?: number;
    overhyped?: Array<{ topic: string; delta: number; reason: string }>;
    underhyped?: Array<{ topic: string; delta: number; reason: string }>;
  } | null;
  period_start: string;
  period_end: string;
  created_at: string;
}

interface RawSynthesisRow {
  id: number;
  generated_at: string;
  lookback_days: number;
  syntheses: unknown;
  hype_assessment: unknown;
  digest: unknown;
}

function mapSynthesisRow(result: RawSynthesisRow): SynthesisResult {
  const generatedAt = new Date(result.generated_at);
  const lookbackDays = result.lookback_days || 7;
  const periodStart = new Date(generatedAt);
  periodStart.setDate(periodStart.getDate() - lookbackDays);

  const rawHype = result.hype_assessment as Record<string, unknown> | null;
  const hypeAssessment: SynthesisResult["hype_assessment"] = rawHype
    ? {
        overallSentiment: rawHype.overallFieldSentiment as number | undefined,
        overhyped: (
          rawHype.overhypedTopics as Array<{ topic: string; score: number; reasoning: string }> | undefined
        )?.map((t) => ({
          topic: t.topic,
          delta: t.score,
          reason: t.reasoning,
        })),
        underhyped: (
          rawHype.underhypedTopics as Array<{ topic: string; score: number; reasoning: string }> | undefined
        )?.map((t) => ({
          topic: t.topic,
          delta: t.score,
          reason: t.reasoning,
        })),
      }
    : null;

  return {
    id: result.id,
    generated_at: result.generated_at,
    lookback_days: lookbackDays,
    digest_markdown: typeof result.digest === "string" ? result.digest : null,
    syntheses: Array.isArray(result.syntheses) ? result.syntheses : null,
    hype_assessment: hypeAssessment,
    period_start: periodStart.toISOString(),
    period_end: result.generated_at,
    created_at: result.generated_at,
  };
}

export async function getLatestSynthesis(): Promise<SynthesisResult | null> {
  const result = await queryOne<RawSynthesisRow>(
    `SELECT * FROM synthesis_results
     ORDER BY generated_at DESC
     LIMIT 1`
  );

  return result ? mapSynthesisRow(result) : null;
}

export async function getSynthesisHistory(count = 10): Promise<SynthesisResult[]> {
  const safeCount = clampInt(count, 10, 1, 100);
  const rows = await query<RawSynthesisRow>(
    `SELECT * FROM synthesis_results
     ORDER BY generated_at DESC
     LIMIT $1`,
    [safeCount]
  );
  return rows.map(mapSynthesisRow);
}

// ============================================================================
// SOURCES (SINGLE OWNER FOR WEB READS & WRITES)
// ============================================================================

export interface Source {
  id: number;
  type: string;
  identifier: string;
  author_name: string | null;
  category: string | null;
  tags: string[] | null;
  last_fetched: string | null;
  fetch_frequency_hours: number | null;
  is_active: boolean;
  created_at: string;
}

export async function getSources(): Promise<Source[]> {
  return query<Source>(`SELECT * FROM sources ORDER BY type, identifier`);
}

export interface SourceUpdatePatch {
  is_active?: boolean;
  fetch_frequency_hours?: number;
  author_name?: string | null;
  category?: string | null;
}

export async function updateSource(
  sourceId: number,
  patch: SourceUpdatePatch
): Promise<Source | null> {
  const updates: string[] = [];
  const values: unknown[] = [];
  let paramIndex = 1;

  if (typeof patch.is_active === "boolean") {
    updates.push(`is_active = $${paramIndex++}`);
    values.push(patch.is_active);
  }

  if (patch.fetch_frequency_hours !== undefined) {
    updates.push(`fetch_frequency_hours = $${paramIndex++}`);
    values.push(patch.fetch_frequency_hours);
  }

  if (patch.author_name !== undefined) {
    updates.push(`author_name = $${paramIndex++}`);
    values.push(patch.author_name || null);
  }

  if (patch.category !== undefined) {
    updates.push(`category = $${paramIndex++}`);
    values.push(patch.category || null);
  }

  if (updates.length === 0) {
    return null;
  }

  values.push(sourceId);
  return queryOne<Source>(
    `UPDATE sources SET ${updates.join(", ")} WHERE id = $${paramIndex} RETURNING *`,
    values
  );
}

export type DeleteSourceResult = "deleted" | "has_content" | "not_found";

/**
 * Atomically delete a source iff it exists and has no associated content rows.
 * Eliminates the check-then-delete TOCTOU race.
 */
export async function deleteSourceIfUnused(sourceId: number): Promise<DeleteSourceResult> {
  try {
    const row = await queryOne<{ existed: boolean; has_content: boolean; deleted: boolean }>(
      `WITH target AS (
         SELECT id, EXISTS(SELECT 1 FROM content WHERE source_id = $1) AS has_content
         FROM sources
         WHERE id = $1
       ),
       deleted_rows AS (
         DELETE FROM sources
         WHERE id IN (SELECT id FROM target WHERE NOT has_content)
         RETURNING id
       )
       SELECT
         EXISTS(SELECT 1 FROM target) AS existed,
         COALESCE((SELECT has_content FROM target), false) AS has_content,
         EXISTS(SELECT 1 FROM deleted_rows) AS deleted`,
      [sourceId]
    );

    if (!row || !row.existed) return "not_found";
    if (row.has_content && !row.deleted) return "has_content";
    return "deleted";
  } catch (error) {
    // Under READ COMMITTED, a concurrent content INSERT can race between the CTE
    // snapshot and DELETE's FK trigger check, raising SQLSTATE 23503.
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "23503"
    ) {
      return "has_content";
    }
    throw error;
  }
}

// ============================================================================
// CONTENT
// ============================================================================

export interface ContentStats {
  total_content: number;
  processed_content: number;
  unprocessed_content: number;
  content_last_24h: number;
}

export async function getContentStats(): Promise<ContentStats> {
  const result = await queryOne<ContentStats>(
    `SELECT
       COUNT(*) as total_content,
       COUNT(*) FILTER (WHERE processed_at IS NOT NULL) as processed_content,
       COUNT(*) FILTER (WHERE processed_at IS NULL) as unprocessed_content,
       COUNT(*) FILTER (WHERE fetched_at > NOW() - INTERVAL '24 hours') as content_last_24h
     FROM content`
  );
  return result || { total_content: 0, processed_content: 0, unprocessed_content: 0, content_last_24h: 0 };
}

// ============================================================================
// RESEARCHERS
// ============================================================================

export interface ResearcherStats {
  handle: string;
  name: string | null;
  category: string | null;
  affiliation: string | null;
  claim_count: number;
  avg_bullishness: number | null;
  prediction_count: number;
}

export async function getResearchers(days = 30): Promise<ResearcherStats[]> {
  const safeDays = clampInt(days, 30, 1, 365);
  return query<ResearcherStats>(
    `SELECT
       s.identifier as handle,
       s.author_name as name,
       s.category as category,
       NULL as affiliation,
       COUNT(DISTINCT e.id) as claim_count,
       AVG(e.bullishness) as avg_bullishness,
       COALESCE(p.prediction_count, 0) as prediction_count
     FROM extracted_claims e
     JOIN content c ON e.content_id = c.id
     JOIN sources s ON c.source_id = s.id
     LEFT JOIN (
       SELECT author, COUNT(*) as prediction_count
       FROM predictions
       GROUP BY author
     ) p ON s.identifier = p.author
     WHERE e.extracted_at > NOW() - make_interval(days => $1)
       AND s.type != 'arxiv'
     GROUP BY s.identifier, s.author_name, s.category, p.prediction_count
     ORDER BY claim_count DESC
     LIMIT 100`,
    [safeDays]
  );
}

// ============================================================================
// PREDICTIONS
// ============================================================================

export interface Prediction {
  id: string;
  claim_id: string | null;
  prediction_text: string;
  author: string | null;
  confidence: number | null;
  timeframe: string | null;
  topic: string | null;
  made_at: string;
  verified_at: string | null;
  status: string | null;
  accuracy_score: number | null;
  evidence: string | null;
}

export async function getPredictions(options: {
  status?: string;
  author?: string;
  limit?: number;
}): Promise<Prediction[]> {
  const { status, author, limit = 50 } = options;

  const safeLimit = clampInt(limit, 50, 1, 200);

  const conditions: string[] = [];
  const params: unknown[] = [];
  let paramIndex = 1;

  if (status) {
    conditions.push(`status = $${paramIndex++}`);
    params.push(status);
  }

  if (author) {
    conditions.push(`author = $${paramIndex++}`);
    params.push(author);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  return query<Prediction>(
    `SELECT
       id, claim_id, text as prediction_text, author, confidence, timeframe,
       topic, made_at, verified_at, status, accuracy_score, evidence
     FROM predictions ${whereClause}
     ORDER BY made_at DESC
     LIMIT $${paramIndex}`,
    [...params, safeLimit]
  );
}

// ============================================================================
// ADMIN ACTIVITY & DIAGNOSTICS (SHARED SINGLETON POOL)
// ============================================================================

export interface ActivityItem {
  id: string;
  type: "fetch" | "process" | "synthesis";
  timestamp: string;
  details: string;
  count?: number;
}

export interface DailyClaimStat {
  day: string;
  claims: string;
}

export interface DatabaseInfo {
  pg_version: string;
  db_name: string;
  db_size: string;
  connections: number;
}

export async function getRecentActivity(): Promise<ActivityItem[]> {
  try {
    const [fetchActivity, claimActivity, synthesisActivity] = await Promise.all([
      query<{ hour: string; count: string }>(
        `SELECT
           date_trunc('hour', fetched_at) as hour,
           COUNT(*) as count
         FROM content
         WHERE fetched_at > NOW() - INTERVAL '7 days'
         GROUP BY date_trunc('hour', fetched_at)
         ORDER BY hour DESC
         LIMIT 20`
      ),
      query<{ hour: string; count: string }>(
        `SELECT
           date_trunc('hour', extracted_at) as hour,
           COUNT(*) as count
         FROM extracted_claims
         WHERE extracted_at > NOW() - INTERVAL '7 days'
         GROUP BY date_trunc('hour', extracted_at)
         ORDER BY hour DESC
         LIMIT 20`
      ),
      query<{ id: number; generated_at: string; lookback_days: number }>(
        `SELECT id, generated_at, lookback_days
         FROM synthesis_results
         WHERE generated_at > NOW() - INTERVAL '30 days'
         ORDER BY generated_at DESC
         LIMIT 10`
      ),
    ]);

    const activities: ActivityItem[] = [];

    for (const row of fetchActivity) {
      activities.push({
        id: `fetch-${row.hour}`,
        type: "fetch",
        timestamp: row.hour,
        details: `Fetched ${row.count} content items`,
        count: parseInt(row.count, 10),
      });
    }

    for (const row of claimActivity) {
      activities.push({
        id: `claims-${row.hour}`,
        type: "process",
        timestamp: row.hour,
        details: `Extracted ${row.count} claims`,
        count: parseInt(row.count, 10),
      });
    }

    for (const row of synthesisActivity) {
      activities.push({
        id: `synthesis-${row.id}`,
        type: "synthesis",
        timestamp: row.generated_at,
        details: `Generated synthesis (${row.lookback_days} day lookback)`,
      });
    }

    activities.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    return activities.slice(0, 50);
  } catch (error) {
    console.error("Error fetching activity:", error);
    return [];
  }
}

export async function getDailyClaimStats(): Promise<DailyClaimStat[]> {
  try {
    return await query<DailyClaimStat>(
      `SELECT
         date_trunc('day', extracted_at)::date as day,
         COUNT(*) as claims
       FROM extracted_claims
       WHERE extracted_at > NOW() - INTERVAL '14 days'
       GROUP BY date_trunc('day', extracted_at)::date
       ORDER BY day DESC`
    );
  } catch {
    return [];
  }
}

export async function getDatabaseInfo(): Promise<DatabaseInfo | null> {
  try {
    return await queryOne<DatabaseInfo>(
      `SELECT
         version() as pg_version,
         current_database() as db_name,
         pg_size_pretty(pg_database_size(current_database())) as db_size,
         (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) as connections`
    );
  } catch {
    return null;
  }
}

// ============================================================================
// SYSTEM STATUS
// ============================================================================

export interface SystemStatus {
  sources: { total: number; active: number };
  content: ContentStats;
  claims: { total: number; last_24h: number };
  synthesis: { latest: string | null; count: number };
}

export async function getSystemStatus(): Promise<SystemStatus> {
  const [sources, content, claimsResult, synthesis] = await Promise.all([
    queryOne<{ total: string; active: string }>(
      `SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE is_active) as active FROM sources`
    ),
    getContentStats(),
    queryOne<{ total: string; last_24h: string }>(
      `SELECT
         COUNT(*) as total,
         COUNT(*) FILTER (WHERE extracted_at > NOW() - INTERVAL '24 hours') as last_24h
       FROM extracted_claims`
    ),
    queryOne<{ latest: string; count: string }>(
      `SELECT MAX(generated_at) as latest, COUNT(*) as count FROM synthesis_results`
    ),
  ]);

  return {
    sources: {
      total: parseInt(sources?.total || "0", 10),
      active: parseInt(sources?.active || "0", 10),
    },
    content,
    claims: {
      total: parseInt(claimsResult?.total || "0", 10),
      last_24h: parseInt(claimsResult?.last_24h || "0", 10),
    },
    synthesis: {
      latest: synthesis?.latest || null,
      count: parseInt(synthesis?.count || "0", 10),
    },
  };
}
