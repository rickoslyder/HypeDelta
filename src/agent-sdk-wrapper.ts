/**
 * Claude Agent SDK Wrapper for AI Intelligence Extraction
 *
 * Uses the actual @anthropic-ai/claude-agent-sdk package.
 *
 * Key concepts:
 * - query(): Main function, returns async generator of SDKMessage
 * - Skills: Loaded from .claude/skills/ via settingSources: ['project']
 * - Subagents: Defined via `agents` option or .claude/agents/ directory
 * - Tools: Built-in (Read, Write, Bash, Skill, Task, etc.)
 */

import {
  query,
  tool,
  createSdkMcpServer,
  type AgentDefinition,
  type SDKMessage,
  type SDKResultMessage,
  type SDKAssistantMessage
} from '@anthropic-ai/claude-agent-sdk';
import {
  classifyAuthorBucket,
  computeClaimDistribution,
  computeHypeDelta,
} from './core/enums';
import { extractContentText, parseJsonFromLlmOutput } from './core/pipeline-core';
import type { HypeDelta } from './types';

// ============================================================================
// CONFIGURATION & SHAPES
// ============================================================================

export interface AIIntelAgentConfig {
  projectDir: string;
  model?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
}

export interface AgentContentInput {
  id?: string | number;
  author?: string;
  content?: string;
  content_text?: string;
  url?: string;
  topic?: string;
  authorCategory?: string;
}

export interface AgentClaimInput {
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

export interface AgentTopicSynthesisOutput {
  labConsensus?: string;
  criticConsensus?: string;
  agreements?: string[];
  disagreements?: Array<{ point: string; labPosition: string; criticPosition: string }>;
  emergingNarratives?: string[];
  predictions?: Array<{ text: string; author: string; confidence: number; timeframe: string }>;
  evidenceQuality?: number;
  hypeDelta?: HypeDelta;
  synthesisNarrative?: string;
}

export interface DigestSynthesisInput {
  topic: string;
  claimCount?: number;
  claims?: unknown[];
}

// ============================================================================
// SUBAGENT DEFINITIONS
// ============================================================================

/**
 * Programmatic subagent definitions for the AI Intel pipeline.
 *
 * NAMING CONVENTION: Names match .claude/agents/ filesystem agents:
 * - content-filter-agent  → .claude/agents/content-filter-agent.md
 * - claim-extractor-agent → .claude/agents/claim-extractor-agent.md
 * - synthesis-agent       → .claude/agents/synthesis-agent.md
 * - digest-writer-agent   → .claude/agents/digest-writer-agent.md
 */
const SUBAGENTS: Record<string, AgentDefinition> = {
  'content-filter-agent': {
    description: 'High-throughput content filtering and relevance scoring for AI research content. Use for bulk classification tasks.',
    tools: ['Read', 'Grep', 'Glob'],
    prompt: `You are a content filter for an AI research intelligence system.

Your job is to assess content for relevance to AI research and classify it.

For each piece of content, output JSON with:
- relevance: 0.0-1.0 score
- topic: one of [scaling, reasoning, agents, safety, interpretability, multimodal, rlhf, robotics, benchmarks, infrastructure, policy, general]
- contentType: one of [prediction, research-hint, opinion, factual, critique, meta, noise]
- authorCategory: one of [lab-researcher, critic, academic, independent, journalist, unknown]
- isSubstantive: boolean
- brief: 1-sentence summary

Be conservative - when in doubt, include content (higher relevance).
Prioritize speed over depth.`,
    model: 'haiku'  // Routes to GLM via Z.ai config
  },

  'claim-extractor-agent': {
    description: 'Deep extraction of structured claims, predictions, and hints from AI research content. Use for nuanced analysis.',
    tools: ['Read', 'Grep', 'Glob', 'WebFetch'],
    prompt: `You are a claim extraction specialist for AI research intelligence.

Extract structured claims from content. Each claim should have:
- claimText: The actual claim in clear language
- claimType: fact | prediction | hint | opinion | critique
- topic: Primary topic area
- stance: bullish | bearish | neutral (on AI progress)
- bullishness: 0.0-1.0 
- confidence: 0.0-1.0 (how confident the author seems)
- timeframe: near-term | medium-term | long-term | null
- evidenceProvided: strong | moderate | weak | appeal-to-authority
- quoteworthiness: 0.0-1.0

Extract MULTIPLE claims per source when warranted.
Pay special attention to:
- Predictions about AI capabilities
- Hints about unreleased research
- Disagreements with consensus views
- Claims backed by specific evidence`,
    model: 'inherit'  // Uses session default (Claude)
  },

  'synthesis-agent': {
    description: 'Cross-source synthesis and hype delta calculation. Use for aggregating claims into topic-level insights.',
    tools: ['Read', 'Grep'],
    prompt: `You are a synthesis specialist comparing AI lab and critic perspectives.

Given claims on a topic, produce:
- labConsensus: What lab researchers generally believe
- criticConsensus: What critics generally believe
- agreements: Points of genuine agreement
- disagreements: Key points of disagreement with positions
- emergingNarratives: New themes appearing
- predictions: Notable predictions with author/confidence
- evidenceQuality: 0.0-1.0 overall
- hypeDelta: { delta: -1 to +1, labSentiment: 0-1, criticSentiment: 0-1 }

Be balanced. Represent both sides fairly.
Highlight where evidence is strong vs speculative.`,
    model: 'inherit'
  },

  'digest-writer-agent': {
    description: 'Weekly digest generation with personality. Use for creating the final publishable digest.',
    tools: ['Read', 'Write'],
    prompt: `You are an AI research digest writer with a distinctive voice.

Write a weekly digest that is:
- Direct and opinionated (take stances)
- Evidence-based (cite specific claims)
- Occasionally irreverent
- Under 1500 words

Structure:
1. TL;DR (3 bullets)
2. Hype Check (what's over/underhyped)
3. Research Signals (hints about upcoming work)
4. Critic Corner (best critiques this week)
5. Key Debates (ongoing disagreements)
6. Predictions (notable predictions made)
7. Worth Watching (emerging themes)

Your audience is sophisticated - assume they know the basics.
No hedging or excessive caveats.`,
    model: 'inherit'
  }
};

// ============================================================================
// MAIN AGENT CLASS
// ============================================================================

export class AIIntelAgent {
  private config: AIIntelAgentConfig;

  constructor(config: AIIntelAgentConfig) {
    this.config = config;
  }

  /**
   * Run a query using the Agent SDK
   */
  async runQuery(prompt: string, options: {
    allowedTools?: string[];
    useSkills?: boolean;
    maxTurns?: number;
  } = {}): Promise<QueryResult> {
    const messages: SDKMessage[] = [];
    let result: SDKResultMessage | null = null;

    const queryOptions = {
      cwd: this.config.projectDir,
      model: this.config.model,
      maxTurns: options.maxTurns || this.config.maxTurns || 10,
      maxBudgetUsd: this.config.maxBudgetUsd,

      // Load skills from .claude/skills/ directory
      settingSources: options.useSkills !== false ? ['project' as const] : [],

      // Enable relevant tools
      allowedTools: options.allowedTools || [
        'Read', 'Grep', 'Glob', 'Bash',
        'Skill',  // Enables skills
        'Task'    // Enables subagents
      ],

      // Register our programmatic subagents
      agents: SUBAGENTS
    };

    for await (const message of query({ prompt, options: queryOptions })) {
      messages.push(message);

      if (message.type === 'result') {
        result = message;
      }
    }

    const errorsField =
      result && result.subtype !== 'success' && 'errors' in result && Array.isArray(result.errors)
        ? result.errors.join('\n')
        : null;

    return {
      messages,
      result,
      success: result?.subtype === 'success',
      output: result?.subtype === 'success' ? result.result : null,
      error: errorsField
    };
  }

  /**
   * Use a specific skill by name
   * Skills are auto-discovered from .claude/skills/
   */
  async useSkill(skillName: string, input: unknown): Promise<unknown> {
    const prompt = `Use the ${skillName} skill to process this input:

${JSON.stringify(input, null, 2)}

Return the result as JSON.`;

    const result = await this.runQuery(prompt, {
      allowedTools: ['Skill', 'Read'],
      useSkills: true,
      maxTurns: 5
    });

    if (!result.success || !result.output) {
      throw new Error(`Skill ${skillName} failed: ${result.error}`);
    }

    return this.parseJsonFromOutput(result.output);
  }

  /**
   * Spawn a subagent for a specific task
   * Uses the Task tool to delegate to subagents
   */
  async spawnSubagent(agentName: string, task: string): Promise<unknown> {
    const prompt = `Use the ${agentName} agent to: ${task}

Return the result as JSON.`;

    const result = await this.runQuery(prompt, {
      allowedTools: ['Task', 'Read', 'Grep', 'Glob'],
      useSkills: false,
      maxTurns: 15
    });

    if (!result.success || !result.output) {
      throw new Error(`Subagent ${agentName} failed: ${result.error}`);
    }

    return this.parseJsonFromOutput(result.output);
  }

  // ============================================================================
  // CONVENIENCE METHODS FOR AI INTEL PIPELINE
  // ============================================================================

  /**
   * Filter content for relevance (uses haiku/GLM via subagent)
   */
  async filterContent(content: AgentContentInput[]): Promise<unknown> {
    // Prepare content with IDs for tracking
    const contentWithIds = content.slice(0, 20).map((item, idx) => ({
      idx,
      id: item.id,
      author: item.author,
      content: extractContentText(item).slice(0, 500),
      url: item.url
    }));

    const prompt = `You are a content filter for AI research. Assess each item and return ONLY a JSON object.

Content items:
${JSON.stringify(contentWithIds, null, 2)}

For each item, assess:
- relevance: 0.0-1.0 (how relevant to AI research)
- topic: scaling|reasoning|agents|safety|interpretability|multimodal|rlhf|robotics|benchmarks|infrastructure|policy|general
- contentType: prediction|research-hint|opinion|factual|critique|meta|noise
- authorCategory: lab-researcher|critic|academic|independent|journalist|unknown
- isSubstantive: true/false
- brief: 1-sentence summary

IMPORTANT: Return ONLY valid JSON, no markdown, no explanation. Format:
{"assessments": [{"idx": 0, "relevance": 0.8, "topic": "agents", "contentType": "opinion", "authorCategory": "lab-researcher", "isSubstantive": true, "brief": "..."}]}`;

    const result = await this.runQuery(prompt, {
      allowedTools: ['Read'],
      maxTurns: 5
    });

    if (!result.success) {
      return { assessments: [] };
    }

    return this.parseJsonFromOutput(result.output || '{}');
  }

  /**
   * Extract claims from filtered content
   */
  async extractClaims(content: AgentContentInput[]): Promise<unknown> {
    // Prepare content with IDs for tracking
    const contentWithIds = content.slice(0, 10).map((item, idx) => ({
      idx,
      contentId: item.id,
      author: item.author,
      content: extractContentText(item).slice(0, 1000),
      topic: item.topic,
      authorCategory: item.authorCategory
    }));

    const prompt = `You are a claim extractor for AI research content. Extract claims and return ONLY a JSON object.

Content items:
${JSON.stringify(contentWithIds, null, 2)}

For each claim found, extract:
- contentId: the source content's ID (from input)
- claimText: the actual claim in clear language
- claimType: fact|prediction|hint|opinion|critique
- topic: from source or inferred
- stance: bullish|bearish|neutral (on AI progress)
- bullishness: 0.0-1.0
- confidence: 0.0-1.0 (how confident author seems)
- timeframe: near-term|medium-term|long-term|null
- evidenceProvided: strong|moderate|weak|appeal-to-authority
- quoteworthiness: 0.0-1.0
- author: from source
- authorCategory: from source

Extract MULTIPLE claims per source when warranted. Focus on predictions, research hints, and substantive opinions.

IMPORTANT: Return ONLY valid JSON, no markdown. Format:
{"claims": [{"contentId": 123, "claimText": "...", "claimType": "prediction", ...}]}`;

    const result = await this.runQuery(prompt, {
      allowedTools: ['Read'],
      maxTurns: 5
    });

    if (!result.success) {
      return { claims: [] };
    }

    return this.parseJsonFromOutput(result.output || '{}');
  }

  /**
   * Synthesize claims into topic-level insights
   */
  async synthesize(claims: AgentClaimInput[], topic: string): Promise<AgentTopicSynthesisOutput> {
    const labClaims: AgentClaimInput[] = [];
    const criticClaims: AgentClaimInput[] = [];
    const independentClaims: AgentClaimInput[] = [];

    for (const c of claims) {
      const bucket = classifyAuthorBucket(c.authorCategory ?? c.author_category);
      if (bucket === 'lab') {
        labClaims.push(c);
      } else if (bucket === 'critic') {
        criticClaims.push(c);
      } else {
        independentClaims.push(c);
      }
    }

    const calculatedDelta = computeHypeDelta(
      labClaims.map((c) => c.bullishness),
      criticClaims.map((c) => c.bullishness)
    );
    const { labSentiment, criticSentiment, delta } = calculatedDelta;

    // Format claims for synthesis (limit each category to 30 for token limits)
    const formatClaims = (arr: AgentClaimInput[], limit = 30) => arr.slice(0, limit).map(c => ({
      text: c.claimText || c.claim_text,
      author: c.author,
      stance: c.stance,
      bullishness: c.bullishness,
      confidence: c.confidence,
      claimType: c.claimType || c.claim_type
    }));

    const prompt = `Use the topic-synthesis skill to synthesize ${claims.length} claims about "${topic}".

## Claim Distribution
- Lab researcher claims: ${labClaims.length}
- Critic claims: ${criticClaims.length}
- Independent claims: ${independentClaims.length}

## Lab Researcher Claims (${labClaims.length} total, showing ${Math.min(30, labClaims.length)}):
${JSON.stringify(formatClaims(labClaims), null, 2)}

## Critic Claims (${criticClaims.length} total, showing ${Math.min(30, criticClaims.length)}):
${JSON.stringify(formatClaims(criticClaims), null, 2)}

## Independent Claims (${independentClaims.length} total, showing ${Math.min(30, independentClaims.length)}):
${JSON.stringify(formatClaims(independentClaims), null, 2)}

## Pre-calculated Sentiment
- Lab average bullishness: ${labSentiment.toFixed(2)}
- Critic average bullishness: ${criticSentiment.toFixed(2)}
- Hype delta: ${delta.toFixed(2)}

IMPORTANT: Analyze the actual claim content to identify:
1. What labs are saying (labConsensus) - 2-3 sentences from the lab claims
2. What critics are saying (criticConsensus) - 2-3 sentences from critic claims
3. Where they agree (agreements array) - specific points both sides accept
4. Where they disagree (disagreements array) - structured with point/labPosition/criticPosition
5. Emerging narratives - new framings appearing in the claims
6. A synthesisNarrative - 2 paragraphs summarizing the topic

Return ONLY valid JSON matching the topic-synthesis skill output format.`;

    const result = await this.runQuery(prompt, {
      allowedTools: ['Skill'],
      useSkills: true,
      maxTurns: 10
    });

    const fallbackHypeDelta: HypeDelta = {
      delta: calculatedDelta.delta,
      labSentiment: calculatedDelta.labSentiment,
      criticSentiment: calculatedDelta.criticSentiment,
      confidence: calculatedDelta.confidence,
      labSampleSize: calculatedDelta.labSampleSize,
      criticSampleSize: calculatedDelta.criticSampleSize,
      interpretation: calculatedDelta.interpretation,
    };

    if (!result.success) {
      // Return calculated values even on failure
      return {
        labConsensus: `Lab researchers (${labClaims.length} claims) discuss ${topic} with ${labSentiment > 0.6 ? 'optimism' : labSentiment < 0.4 ? 'caution' : 'mixed views'}.`,
        criticConsensus: criticClaims.length > 0
          ? `Critics (${criticClaims.length} claims) express ${criticSentiment > 0.6 ? 'measured optimism' : criticSentiment < 0.4 ? 'skepticism' : 'nuanced views'}.`
          : 'Limited critic discourse on this topic.',
        agreements: [],
        disagreements: [],
        emergingNarratives: [],
        predictions: [],
        evidenceQuality: 0.5,
        hypeDelta: fallbackHypeDelta,
        synthesisNarrative: `${topic} discourse includes ${claims.length} claims across lab (${labClaims.length}), critic (${criticClaims.length}), and independent (${independentClaims.length}) sources.`
      };
    }

    const rawParsed = this.parseJsonFromOutput(result.output || '{}');
    const parsed: AgentTopicSynthesisOutput =
      rawParsed && typeof rawParsed === 'object' ? (rawParsed as AgentTopicSynthesisOutput) : {};

    // Ensure hypeDelta has calculated values if not returned
    if (!parsed.hypeDelta || typeof parsed.hypeDelta.delta !== 'number') {
      parsed.hypeDelta = fallbackHypeDelta;
    }

    return parsed;
  }

  /**
   * Generate weekly digest
   */
  async generateDigest(syntheses: DigestSynthesisInput[], hypeAssessment: unknown): Promise<string> {
    // Calculate claim distribution safely (guards against totalClaims === 0 -> NaN%)
    const distribution = computeClaimDistribution(
      syntheses.map((s) => ({
        topic: s.topic,
        claimCount: s.claimCount || s.claims?.length || 0,
      }))
    );

    const prompt = `Generate a weekly AI research digest.

CRITICAL: You MUST cover topics PROPORTIONALLY to their claim volume.
Do NOT let hype signals dominate the digest. A topic with 15% of claims
should get roughly 3x the coverage of a topic with 5% of claims.

CLAIM DISTRIBUTION (cover proportionally):
${distribution.map(t => `- ${t.topic}: ${t.claimCount} claims (${t.percentage}%)`).join('\n')}

Topic Syntheses:
${JSON.stringify(syntheses, null, 2)}

Hype Assessment:
${JSON.stringify(hypeAssessment, null, 2)}

REQUIREMENTS:
1. Include a "Topic Breakdown" section covering EACH topic with >3% of claims
2. The TL;DR must mention topics from across the claim distribution, not just hyped ones
3. Research Signals must include insights from multimodal, reasoning, agents - not just RLHF/safety

Use the digest-generation skill to create an engaging, balanced digest.
Return the digest as markdown.`;

    const result = await this.runQuery(prompt, {
      allowedTools: ['Task', 'Write', 'Skill'],
      useSkills: true,
      maxTurns: 10
    });

    return result.output || '';
  }

  // ============================================================================
  // UTILITY METHODS
  // ============================================================================

  /**
   * List available skills from .claude/skills/
   */
  async listSkills(): Promise<string[]> {
    const result = await this.runQuery(
      'List all available Skills. Return just the skill names as a JSON array.',
      { allowedTools: ['Skill'], useSkills: true, maxTurns: 3 }
    );

    try {
      const parsed: unknown = JSON.parse(result.output || '[]');
      return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
    } catch {
      return [];
    }
  }

  /**
   * List available agents
   */
  async listAgents(): Promise<string[]> {
    return Object.keys(SUBAGENTS);
  }

  /**
   * Parse JSON from model output, handling markdown code blocks
   */
  private parseJsonFromOutput(output: string): unknown {
    return parseJsonFromLlmOutput(output);
  }
}

// ============================================================================
// QUERY RESULT TYPE
// ============================================================================

export interface QueryResult {
  messages: SDKMessage[];
  result: SDKResultMessage | null;
  success: boolean;
  output: string | null;
  error: string | null;
}

// ============================================================================
// GLM CLIENT (Direct Z.ai access for fallback)
// ============================================================================

const FETCH_TIMEOUT_MS = 30_000;

export const ZAI_CONFIG = {
  // Support both GLM_* (docker-compose) and ZAI_* (legacy) naming conventions.
  // Falls back to ANTHROPIC_API_KEY because Z.ai exposes an Anthropic-compatible
  // endpoint — under that Claude Code setup the Z.ai key lives in ANTHROPIC_API_KEY.
  baseUrl: process.env.GLM_BASE_URL || process.env.ZAI_BASE_URL || 'https://api.z.ai/v1',
  apiKey: process.env.GLM_API_KEY || process.env.ZAI_API_KEY || process.env.ANTHROPIC_API_KEY || ''
};

export class GLMClient {
  private baseUrl: string;
  private apiKey: string;

  constructor(config?: { baseUrl?: string; apiKey?: string }) {
    this.baseUrl = config?.baseUrl || ZAI_CONFIG.baseUrl;
    this.apiKey = config?.apiKey || ZAI_CONFIG.apiKey;
  }

  async complete(options: {
    messages: Array<{ role: string; content: string }>;
    model?: string;
    temperature?: number;
    maxTokens?: number;
    responseFormat?: { type: string };
  }): Promise<{ content: string }> {
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`
      },
      body: JSON.stringify({
        model: options.model || 'glm-4-7',
        messages: options.messages,
        temperature: options.temperature ?? 0.7,
        max_tokens: options.maxTokens ?? 4096,
        response_format: options.responseFormat
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`GLM API error: ${response.status} ${response.statusText}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return {
      content: data.choices?.[0]?.message?.content || ''
    };
  }
}

// ============================================================================
// EXPORTS
// ============================================================================

export { query, tool, createSdkMcpServer };
export type { AgentDefinition, SDKMessage, SDKResultMessage, SDKAssistantMessage };
