import { ClaimStore } from '../src/storage.js';
import { EmbeddingService, type EmbeddingProviderKind } from '../src/embeddings.js';

const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) {
  throw new Error('DATABASE_URL environment variable is required');
}

const claimStore = new ClaimStore(dbUrl);
const embed = new EmbeddingService({
  provider: (process.env.EMBEDDING_PROVIDER as EmbeddingProviderKind) || 'ollama',
  baseUrl: process.env.OLLAMA_URL || process.env.OLLAMA_HOST,
});

const client = await claimStore.connect();
try {
  const { rows } = await client.query<{ id: string; claim_text: string }>(`
    SELECT c.id, c.claim_text
    FROM extracted_claims c
    LEFT JOIN content_embeddings e ON e.content_id = c.id
    WHERE e.id IS NULL
    ORDER BY c.extracted_at DESC NULLS LAST
    LIMIT 200
  `);
  console.log(`Claims missing embeddings: ${rows.length}`);
  let ok = 0;
  for (const row of rows) {
    try {
      const vec = await embed.embed(row.claim_text);
      await claimStore.storeEmbedding(row.id, row.claim_text, vec, client);
      ok++;
      if (ok % 25 === 0) console.log(`  embedded ${ok}/${rows.length}`);
    } catch (e) {
      console.warn(`skip ${row.id}:`, e);
    }
  }
  console.log(`Done: ${ok} embeddings stored`);
} finally {
  client.release();
  await claimStore.close();
}
