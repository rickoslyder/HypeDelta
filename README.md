# AI Intelligence Extraction & Synthesis System

A comprehensive system for aggregating, extracting, and synthesizing AI research intelligence from researchers, critics, and thought leaders across the AI ecosystem.


## HypeDelta deployment

The production stack lives on Dockerhost under `/srv/dockerdata/hypedelta`. Use the immutable images and existing volumes described in [the recovery guide](docs/worker-recovery.md). The web service and processing worker have separate health checks. This system is independent of the Aegis geopolitical briefings.

## Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              FETCH LAYER                                     │
│  Twitter (TwitterAPI.io) │ Substacks │ YouTube │ Blogs │ Podcasts │ arXiv     │
└─────────────────────────────────────┬───────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                           FILTER LAYER (GLM 5.4)                            │
│  • Relevance scoring (0-1)                                                  │
│  • Topic classification                                                     │
│  • Author categorization (lab-researcher, critic, independent)              │
│  • Noise filtering                                                          │
└─────────────────────────────────────┬───────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                        EXTRACTION LAYER (GLM 5.4)                           │
│  • Claim extraction (facts, predictions, hints, opinions, critiques)        │
│  • Stance classification (bullish/bearish/neutral)                          │
│  • Confidence assessment                                                    │
│  • Timeframe parsing                                                        │
│  • Evidence quality rating                                                  │
└─────────────────────────────────────┬───────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                            ENRICH LAYER                                      │
│  • Embedding generation (Ollama/OpenAI/Voyage)                              │
│  • Semantic similarity matching                                              │
│  • Contradiction detection                                                   │
│  • Cross-reference linking                                                   │
└─────────────────────────────────────┬───────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                       SYNTHESIS LAYER (Muse Ember 1.1)                       │
│  • Topic synthesis (lab consensus vs critic consensus)                       │
│  • Hype delta calculation (overhyped/underhyped assessment)                 │
│  • Prediction tracking                                                       │
│  • Weekly digest generation                                                  │
└─────────────────────────────────────────────────────────────────────────────┘
```

## Model routing

| Stage | Primary | Fallback |
|---|---|---|
| Filtering and extraction | GLM 5.4 via Claude Code on the Z.ai Coding Plan | DeepSeek Flash |
| Topic synthesis, hype assessment and digest | Muse Ember 1.1 via free-only OpenRouter | DeepSeek Flash |
| Quote backfill | DeepSeek Flash | None |
| Embeddings | Private Ollama, nomic-embed-text | None |

The worker uses a tool-free Claude Code session with a temporary home for each GLM request. Only the dedicated plan credential is passed to the client. The free Muse route has a zero price ceiling. Provider failures, model mismatches and invalid output allow one DeepSeek attempt. Each fallback references its failed primary in `model_attempts.fallback_for`. A receipt write failure aborts the call.

## Quick Start

### 1. Install

Use Node.js 20+, pnpm 10.33.0, PostgreSQL 16 with pgvector, yt-dlp and an Ollama service. Install the pinned client from the lockfile.

```bash
pnpm install --frozen-lockfile
node node_modules/@anthropic-ai/claude-code/install.cjs
node_modules/@anthropic-ai/claude-code/bin/claude.exe --version
```

### 2. Configure runtime credentials

Supply the names in `.env.example` from private runtime storage. The worker requires `DEEPSEEK_API_KEY`. Supply `HYPEDELTA_ZAI_PLAN_TOKEN` and `HYPEDELTA_OPENROUTER_API_KEY` for the two primary routes. A missing primary credential produces a failed auth receipt and uses DeepSeek. Never substitute a metered Z.ai key. The web service needs no model credentials.

### 3. Initialize Database

```bash
# Start PostgreSQL with pgvector
docker-compose up -d postgres

# Initialize schema
pnpm run init-db

# Seed sources (Twitter handles, Substacks, blogs, etc.)
pnpm run seed
```

### 4. Run the Pipeline

```bash
# Fetch content from all sources due for update
pnpm run fetch

# Process fetched content (filter + extract)
pnpm run process

# Run synthesis and generate digest
pnpm run synthesize

# Or generate just the digest
pnpm run digest
```

## CLI Commands

```bash
# Fetch
ai-intel fetch                    # Fetch all active sources
ai-intel fetch --source twitter   # Fetch only Twitter sources
ai-intel fetch --due              # Fetch only sources due for update

# Process
ai-intel process                  # Process content from last 1 day
ai-intel process -d 7 -l 500      # Last 7 days, max 500 items

# Synthesize
ai-intel synthesize               # Run full synthesis (7 day lookback)
ai-intel synthesize -d 14         # 14 day lookback
ai-intel synthesize -t reasoning agents  # Specific topics only
ai-intel synthesize --no-digest   # Skip digest generation

# Query
ai-intel query reasoning          # Query claims about reasoning
ai-intel query -c lab-researcher  # Claims from lab researchers
ai-intel query -a "Yann LeCun"    # Claims by specific author
ai-intel query --json             # Output as JSON

# Predictions
ai-intel predictions --list       # List pending predictions
ai-intel predictions --stats      # Show accuracy statistics
ai-intel predictions -a "Sam Altman"  # By author
ai-intel predictions --verify <id>    # Mark as verified

# Status
ai-intel status                   # System overview

# Digest
ai-intel digest --latest          # Show latest digest
ai-intel digest --generate -o weekly.md  # Generate and save
```

## Cron Setup

```bash
# /etc/cron.d/ai-intel

# Fetch Twitter every 4 hours
0 */4 * * * aiuser cd /opt/ai-intel && pnpm run fetch -- --source twitter

# Fetch other sources twice daily
0 8,20 * * * aiuser cd /opt/ai-intel && pnpm run fetch -- --due

# Process content hourly
0 * * * * aiuser cd /opt/ai-intel && pnpm run process -- -d 1

# Generate weekly digest every Sunday at 9am
0 9 * * 0 aiuser cd /opt/ai-intel && pnpm run digest -- -o /var/www/digests/$(date +\%Y-\%W).md
```

## Docker Compose

```yaml
version: '3.8'

services:
  postgres:
    image: pgvector/pgvector:pg16
    environment:
      POSTGRES_USER: aiintel
      POSTGRES_PASSWORD: aiintel
      POSTGRES_DB: ai_intel
    volumes:
      - pgdata:/var/lib/postgresql/data
    ports:
      - "5432:5432"

  ollama:
    image: ollama/ollama
    volumes:
      - ollama:/root/.ollama
    ports:
      - "11434:11434"
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: 1
              capabilities: [gpu]

volumes:
  pgdata:
  ollama:
```

## Configuration

### Adding Sources

```typescript
import { SourceStore } from './storage';

const store = new SourceStore(process.env.DATABASE_URL);

// Add a Twitter source
await store.upsert({
  type: 'twitter',
  identifier: 'newresearcher',
  authorName: 'New Researcher',
  category: 'openai',
  fetchFrequencyHours: 6
});

// Add a Substack
await store.upsert({
  type: 'substack',
  identifier: 'https://example.substack.com/feed',
  authorName: 'Example Author',
  category: 'independent',
  fetchFrequencyHours: 12
});
```

### Custom Extraction

Production prompts live in `src/pipeline-model-agent.ts` and `src/extraction.ts`. Bump the relevant stage version when changing a prompt. Test both successful and malformed responses through the router.

### Embedding Providers

```typescript
import { EmbeddingService } from './embeddings';

// Local (free, requires Ollama)
const embeddings = new EmbeddingService({ provider: 'ollama' });

// OpenAI (paid, high quality)
const embeddings = new EmbeddingService({ 
  provider: 'openai',
  model: 'text-embedding-3-small',
  apiKey: process.env.OPENAI_API_KEY
});

// Voyage AI (specialized for retrieval)
const embeddings = new EmbeddingService({
  provider: 'voyage',
  model: 'voyage-3',
  apiKey: process.env.VOYAGE_API_KEY
});
```

## Output Examples

### Weekly Digest

```markdown
## 🎯 TL;DR
- Reasoning capabilities remain the hottest debate topic
- Lab researchers increasingly bullish on agent architectures
- Critics skeptical of benchmark gaming on MMLU/GSM8K
- Notable prediction: o3 successor expected Q2 2025

## 📊 Hype Check
**Overhyped**: Agents (+0.4 hype delta) - Lab enthusiasm outpaces demonstrable reliability
**Underhyped**: Interpretability (-0.3) - Real progress on mechanistic understanding underappreciated

## 🔬 Research Signals
Chris Olah hinted at "interesting results" on feature steering...
Noam Brown's poker AI work being applied to reasoning...

## 🤔 Critic Corner
François Chollet: "Scaling alone won't solve abstraction"
Gary Marcus: Reliability concerns for agentic deployment...

...
```

### Claim Query

```json
{
  "id": "claim_1703847293_abc123",
  "claimText": "Chain-of-thought prompting shows diminishing returns beyond 8 reasoning steps",
  "claimType": "opinion",
  "topic": "reasoning",
  "stance": "bearish",
  "bullishness": 0.3,
  "confidence": 0.7,
  "author": "François Chollet",
  "authorCategory": "critic",
  "evidenceProvided": "moderate"
}
```

## Extending the System

### Adding a New Source Type

1. Add type to `src/types.ts`
2. Implement fetcher in `src/fetcher.ts`
3. Add parsing logic
4. Update CLI if needed

### Custom Synthesis Logic

```typescript
// src/custom-synthesis.ts
import { AIIntelOrchestrator } from './index';

const orchestrator = new AIIntelOrchestrator(config);

// Custom topic comparison
const reasoning = await orchestrator.claimStore.getByTopic('reasoning', 30);
const scaling = await orchestrator.claimStore.getByTopic('scaling', 30);

// Your custom analysis...
```

### MCP Server Integration

The system can be exposed as an MCP server:

```typescript
// Future: src/mcp-server.ts
export const tools = {
  get_topic_consensus: async (topic: string) => {...},
  get_researcher_views: async (name: string) => {...},
  get_hype_assessment: async () => {...},
  search_claims: async (query: string) => {...}
};
```

## Troubleshooting

### Missing recent claims

Check the processing timestamp, the 30-day backlog, per-stage model receipts and source watermarks in [the recovery guide](docs/worker-recovery.md). A healthy database or a recent feed fetch alone cannot confirm successful extraction.

### pgvector not found
Ensure you're using the `pgvector/pgvector` Docker image or have installed the extension manually.

## License

MIT
