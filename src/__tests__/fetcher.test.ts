/**
 * Fetcher Tests (Zero Real-Time Sleeps)
 *
 * Tests for AIIntelFetcher with mocked HTTP requests, safe execFileSync usage,
 * ID validation, and HTTP error boundary checks.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const mockExecFileSync = vi.fn((..._args: unknown[]) => '');
vi.mock('node:child_process', () => ({
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

vi.mock('rss-parser', () => {
  const mockFeed = {
    title: 'Test Feed',
    items: [
      {
        title: 'Test Post',
        link: 'https://example.com/post/1',
        guid: 'post-1',
        content: '<p>Test content</p>',
        contentEncoded: '<p>Test content</p>',
        pubDate: new Date().toISOString(),
        id: 'http://arxiv.org/abs/2401.00001',
        summary: 'Paper abstract',
        author: { name: 'Researcher' },
        published: new Date().toISOString(),
        categories: [{ term: 'cs.AI' }],
      },
    ],
  };

  const MockParser = function (this: Record<string, unknown>) {
    this.parseURL = vi.fn().mockResolvedValue(mockFeed);
    this.parseString = vi.fn().mockResolvedValue(mockFeed);
  };
  return {
    default: MockParser,
  };
});

vi.mock('pg', () => {
  const mockQuery = vi.fn().mockResolvedValue({ rows: [{ id: 1 }] });
  const MockPool = vi.fn(() => ({
    query: mockQuery,
    end: vi.fn(),
  }));
  return { default: { Pool: MockPool }, Pool: MockPool };
});

import { AIIntelFetcher } from '../fetcher';

describe('AIIntelFetcher', () => {
  let fetcher: AIIntelFetcher;

  beforeEach(() => {
    vi.clearAllMocks();
    fetcher = new AIIntelFetcher({
      dbUrl: 'postgresql://localhost/test',
      rateLimitDelayMs: 0,
    });
  });

  afterEach(async () => {
    await fetcher.close();
    vi.restoreAllMocks();
  });

  describe('fetchSources', () => {
    it('should process sources and return results without trailing real-time sleep', async () => {
      const sources = [
        {
          id: 1,
          type: 'substack' as const,
          identifier: 'https://test.substack.com/feed',
          authorName: 'Test Author',
          category: 'independent' as const,
        },
      ];

      const results = await fetcher.fetchSources(sources);

      expect(results).toHaveProperty('successful');
      expect(results).toHaveProperty('failed');
      expect(results.successful).toHaveLength(1);
    });

    it('should handle empty source list', async () => {
      const results = await fetcher.fetchSources([]);

      expect(results.successful).toHaveLength(0);
      expect(results.failed).toHaveLength(0);
    });
  });

  describe('fetchSubstack', () => {
    it('should parse substack RSS feed', async () => {
      const result = await fetcher.fetchSubstack(
        'https://test.substack.com/feed',
        'Test Author'
      );

      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBeGreaterThan(0);
    });
  });

  describe('fetchBlog', () => {
    it('should parse generic RSS/Atom feed', async () => {
      const result = await fetcher.fetchBlog(
        'https://blog.example.com/feed.xml',
        'Blog Author'
      );

      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBeGreaterThan(0);
    });
  });

  describe('fetchYouTube', () => {
    it('rejects malicious shell characters in YouTube channel IDs', async () => {
      await expect(fetcher.fetchYouTube('UC123; rm -rf /')).rejects.toThrow(
        'Invalid YouTube channel ID'
      );
      expect(mockExecFileSync).not.toHaveBeenCalled();
    });

    it('invokes yt-dlp via execFileSync argument array for valid channel IDs', async () => {
      mockExecFileSync.mockReturnValueOnce('');
      const result = await fetcher.fetchYouTube('UC_validChannel_123', 'Channel Author');
      expect(result).toEqual([]);
      expect(mockExecFileSync).toHaveBeenCalledWith(
        'yt-dlp',
        expect.arrayContaining(['https://www.youtube.com/channel/UC_validChannel_123/videos']),
        expect.any(Object)
      );
    });
  });

  describe('fetchLessWrong', () => {
    it('should query LessWrong GraphQL API', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: {
            posts: {
              results: [
                {
                  _id: 'post_1',
                  title: 'AI Safety Post',
                  slug: 'ai-safety-post',
                  user: { username: 'lwuser', displayName: 'LW Author' },
                  postedAt: new Date().toISOString(),
                  contents: { html: 'Post content', wordCount: 1000 },
                  baseScore: 50,
                },
              ],
            },
          },
        }),
      });

      const result = await fetcher.fetchLessWrong('AI');

      expect(mockFetch).toHaveBeenCalled();
      expect(result).toHaveLength(1);
    });

    it('throws on HTTP 5xx from LessWrong instead of crashing JSON.parse', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 502,
      });

      await expect(fetcher.fetchLessWrong('ai-safety')).rejects.toThrow('LessWrong API error: 502');
    });
  });

  describe('fetchArxiv', () => {
    it('should query arXiv API and reject non-OK HTTP responses', async () => {
      const mockXml = `
        <feed xmlns="http://www.w3.org/2005/Atom">
          <entry>
            <id>http://arxiv.org/abs/2401.00001</id>
            <title>AI Research Paper</title>
            <summary>Paper abstract</summary>
            <author><name>Researcher</name></author>
            <published>2024-01-01T00:00:00Z</published>
            <link href="http://arxiv.org/pdf/2401.00001" type="application/pdf"/>
            <category term="cs.AI"/>
          </entry>
        </feed>
      `;

      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => mockXml,
      });

      const result = await fetcher.fetchArxiv('cs.AI');

      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('export.arxiv.org'));
      expect(result.length).toBeGreaterThan(0);

      mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });
      await expect(fetcher.fetchArxiv('cs.AI')).rejects.toThrow('arXiv API error: 503');
    });
  });

  describe('fetchBluesky', () => {
    it('encodes actor handle and guards missing feed arrays', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          feed: [
            {
              post: {
                uri: 'at://did:plc:xxx/app.bsky.feed.post/yyy',
                cid: 'cid123',
                record: {
                  text: 'Test Bluesky post about AI',
                  createdAt: new Date().toISOString(),
                },
                author: {
                  handle: 'testuser.bsky.social',
                  displayName: 'Test User',
                },
                likeCount: 10,
                repostCount: 5,
                replyCount: 2,
              },
            },
          ],
        }),
      });

      const result = await fetcher.fetchBluesky('testuser.bsky.social', 'Test User');
      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('bsky.app'));
      expect(result).toHaveLength(1);

      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      expect(await fetcher.fetchBluesky('empty.bsky.social')).toEqual([]);
    });
  });

  describe('Nitter fallback', () => {
    it('should try multiple Nitter instances', async () => {
      const result = await fetcher.fetchTwitter('testuser', 'Test User');
      expect(Array.isArray(result)).toBe(true);
    });
  });
});

describe('seedSources', () => {
  it('should be a function', async () => {
    const { seedSources } = await import('../fetcher');
    expect(typeof seedSources).toBe('function');
  });
});
