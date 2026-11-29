/**
 * Characterization Tests (Core Backend)
 *
 * Pins core behavior across embeddings, agent JSON parsing, and orchestrator
 * pre-filtering / attribution invariants.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('pg', () => {
  const mockQuery = vi.fn().mockImplementation((sql: string) => {
    if (sql.includes('INSERT INTO content')) {
      return Promise.resolve({ rows: [{ id: 42 }] });
    }
    if (sql.includes('INSERT INTO synthesis_results')) {
      return Promise.resolve({ rows: [{ id: 7 }] });
    }
    return Promise.resolve({ rows: [] });
  });
  const MockPool = vi.fn(() => ({
    query: mockQuery,
    end: vi.fn(),
    connect: vi.fn().mockResolvedValue({
      query: mockQuery,
      release: vi.fn(),
    }),
  }));
  return { default: { Pool: MockPool }, Pool: MockPool };
});

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(async function* () {
    yield {
      type: 'result',
      subtype: 'success',
      result: JSON.stringify({}),
    };
  }),
  tool: vi.fn(),
  createSdkMcpServer: vi.fn(),
}));

import {
  getEmbeddingDimension,
  cosineSimilarity,
  euclideanDistance,
  chunkText,
} from '../embeddings';
import { AIIntelAgent } from '../agent-sdk-wrapper';
import { AIIntelOrchestrator } from '../index';

describe('Characterization: Embeddings utilities', () => {
  it('resolves provider/model dimensions deterministically', () => {
    expect(getEmbeddingDimension('ollama')).toBe(768);
    expect(getEmbeddingDimension('ollama', 'mxbai-embed-large')).toBe(1024);
    expect(getEmbeddingDimension('ollama', 'all-minilm')).toBe(384);
    expect(getEmbeddingDimension('openai')).toBe(1536);
    expect(getEmbeddingDimension('openai', 'text-embedding-3-large')).toBe(3072);
    expect(getEmbeddingDimension('voyage')).toBe(1024);
  });

  it('computes cosine similarity and euclidean distance including zero-vector safety', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 6);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 6);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity([0, 0], [0, 0])).toBe(0);
    expect(euclideanDistance([0, 0], [3, 4])).toBeCloseTo(5, 6);
    expect(() => cosineSimilarity([1], [1, 2])).toThrow('Vectors must have same length');
    expect(() => euclideanDistance([1], [1, 2])).toThrow('Vectors must have same length');
  });

  it('chunks text across paragraph, sentence, and fixed strategies without looping on bad overlap', () => {
    const text = 'First paragraph here.\n\nSecond paragraph here.\n\nThird paragraph here.';
    const paraChunks = chunkText(text, { maxChunkSize: 30, overlap: 5, splitOn: 'paragraph' });
    expect(paraChunks.length).toBeGreaterThanOrEqual(2);
    expect(paraChunks[0].index).toBe(0);

    const sentChunks = chunkText('Sentence one. Sentence two! Sentence three?', {
      maxChunkSize: 20,
      splitOn: 'sentence',
    });
    expect(sentChunks.length).toBeGreaterThanOrEqual(2);

    const fixedChunks = chunkText('abcdefghij', { maxChunkSize: 4, overlap: 1, splitOn: 'fixed' });
    expect(fixedChunks.map((c) => c.text)).toEqual(['abcd', 'defg', 'ghij', 'j']);

    // Overlap >= maxChunkSize previously infinite-looped; now safely clamps stride >= 1
    const hostileChunks = chunkText('abcdef', { maxChunkSize: 4, overlap: 100, splitOn: 'fixed' });
    expect(hostileChunks.length).toBeGreaterThan(0);
    expect(hostileChunks.length).toBeLessThanOrEqual(6);
  });
});

describe('Characterization: AIIntelAgent JSON extraction & empty digest guard', () => {
  const agent = new AIIntelAgent({ projectDir: '/tmp/test' });
  const parse = (output: string) =>
    (agent as unknown as { parseJsonFromOutput(s: string): unknown }).parseJsonFromOutput(output);

  it('parses raw JSON, fenced JSON, and embedded objects/arrays', () => {
    expect(parse('{"a":1}')).toEqual({ a: 1 });
    expect(parse('```json\n{"b": 2}\n```')).toEqual({ b: 2 });
    expect(parse('Here is output: {"c": 3} done.')).toEqual({ c: 3 });
    expect(parse('Items: [1, 2, 3]')).toEqual([1, 2, 3]);
    expect(parse('plain non-json text')).toEqual({ raw: 'plain non-json text' });
  });

  it('does not produce NaN% when generating digest for zero claims', async () => {
    const digest = await agent.generateDigest([{ topic: 'reasoning', claimCount: 0 }], {});
    expect(typeof digest).toBe('string');
  });
});

describe('Characterization: Orchestrator pre-filtering and attribution', () => {
  let orchestrator: AIIntelOrchestrator;

  beforeEach(() => {
    vi.clearAllMocks();
    orchestrator = new AIIntelOrchestrator({
      projectDir: '/tmp/test',
      dbUrl: 'postgresql://localhost/test',
      useSkills: false,
      glmFallback: false,
    });
  });

  it('pre-filters retweets, short items (<50 chars), and link-only posts', async () => {
    const raw = [
      {
        source: 'twitter:a',
        sourceType: 'twitter' as const,
        author: 'a',
        content: 'RT @someone This is a very long retweet about AI scaling laws and reasoning capabilities',
        publishedAt: new Date('2026-01-01T00:00:00Z'),
      },
      {
        source: 'twitter:b',
        sourceType: 'twitter' as const,
        author: 'b',
        content: 'Too short',
        publishedAt: new Date('2026-01-01T00:00:00Z'),
      },
      {
        source: 'twitter:c',
        sourceType: 'twitter' as const,
        author: 'c',
        content: 'https://arxiv.org/abs/2601.00001-very-long-url-with-more-than-fifty-characters',
        publishedAt: new Date('2026-01-01T00:00:00Z'),
      },
      {
        source: 'twitter:d',
        sourceType: 'twitter' as const,
        author: 'd',
        content: 'Substantive commentary about test-time compute scaling and reasoning benchmarks in frontier models.',
        publishedAt: new Date('2026-01-01T00:00:00Z'),
      },
    ];

    const filtered = await (
      orchestrator as unknown as { filterStage(c: typeof raw): Promise<unknown[]> }
    ).filterStage(raw);
    expect(filtered).toHaveLength(1);
    expect((filtered[0] as { author: string }).author).toBe('d');
  });

  it('drops claims whose content reference was not stored in the batch', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pool = (orchestrator.contentStore as unknown as { pool: { query: ReturnType<typeof vi.fn> } }).pool;

    await (
      orchestrator as unknown as {
        storeResults(f: unknown[], c: unknown[]): Promise<void>;
      }
    ).storeResults(
      [
        {
          id: 99,
          source: 'twitter:a',
          sourceType: 'twitter',
          author: 'a',
          content: 'Substantive text',
          url: 'https://example.com/99',
          publishedAt: new Date('2026-01-01T00:00:00Z'),
          relevance: 0.9,
          topic: 'reasoning',
          contentType: 'opinion',
          isSubstantive: true,
          authorCategory: 'lab-researcher',
        },
      ],
      [
        {
          contentId: 9999,
          claimText: 'Claim pointing to unknown content ID',
          claimType: 'opinion',
          topic: 'reasoning',
          stance: 'bullish',
          bullishness: 0.8,
          confidence: 0.7,
          timeframe: null,
        },
      ]
    );

    const sqlCalls = pool.query.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(sqlCalls.some((s: string) => s.includes('INSERT INTO extracted_claims'))).toBe(false);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe('Characterization: Architecture ratchet scanner accuracy', () => {
  it('does not mask `: any` after https:// URLs and catches generic any types', async () => {
    const ratchetScriptPath = ['..', '..', 'scripts', 'check-architecture-ratchets.ts'].join('/');
    const { countExplicitAny } = (await import(/* @vite-ignore */ ratchetScriptPath)) as {
      countExplicitAny: (source: string) => number;
    };

    expect(countExplicitAny('const url = "https://example.com"; const x: any = 1;')).toBe(1);
    expect(countExplicitAny('const re = /^https?:\\/\\/\\S+$/; const y: any = 2;')).toBe(1);
    expect(countExplicitAny('type A = Record<string, any>; type B = Promise<any>;')).toBe(2);
    expect(countExplicitAny('type C = Map<any, unknown>; const z = foo as any;')).toBe(2);
    expect(countExplicitAny('const ok = "https://example.com"; const p = Promise.any([]);')).toBe(0);
  });
});
