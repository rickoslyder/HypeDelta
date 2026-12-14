# Worker recovery

Keep production scheduling on Dockerhost. Do not start a parallel production scheduler on a backup. Keep the existing Traefik routing and both named volumes. The worker requires the internal Ollama service and an outbound path to the configured providers.

## Before changing production

1. Check the current web and worker image digests, the Compose project and the database backup. Verify the dump checksum and restore it into a separate PostgreSQL 16 instance with pgvector. Preserve the running configuration privately.
2. Build the web and worker images from the same commit with the repository Dockerfiles. Use immutable image tags for the release. Preserve the database and network configuration. Supply the dedicated Z.ai Coding Plan and free-only OpenRouter credentials to the worker plus its existing DeepSeek and Twitter credentials. Keep startup fetching disabled.
3. Render the production Compose configuration into a private temporary file and run `node scripts/verify-production-compose.mjs` on that file. Remove it immediately. Never print the rendered file or upload it as a CI artifact.
4. Stop the old scheduler before starting a replacement. Run the new worker first. Startup applies migration 011 transactionally. It preserves historical Kimi receipts and links each fallback to a unique failed primary. Deploy the new web image after the migration.

## Bounded verification

Run the following inside the worker using its existing environment. Avoid overlap with scheduled processing. For a first check select at most two items published in the past seven days.

```sh
node dist/cli-worker.js status
node dist/cli-worker.js process --days 7 --limit 2
```

Check recent provider receipts in PostgreSQL. Missing primary credentials, errors, timeouts, mismatched model IDs and schema rejections each produce a failed receipt. The worker only contacts DeepSeek after that receipt commits. Investigate sustained fallback even if processing is healthy.

```sql
SELECT id, stage, requested_provider, requested_model, effective_model,
       ok, error_class, fallback_for, latency_ms, started_at
FROM model_attempts ORDER BY id DESC LIMIT 20;

SELECT count(*) AS stored,
       count(*) FILTER (WHERE length(e.original_quote)>0 AND
         position(e.original_quote IN c.content_text)>0) AS exact_quotes
FROM extracted_claims e JOIN content c ON c.id=e.content_id
WHERE e.extracted_at > now() - interval '30 minutes';
```

Once recent evidence is present run `node dist/cli-worker.js synthesize --days 7 --no-digest`. Check the saved synthesis and recent quote coverage. Verify readiness and pipeline endpoints independently. Processing can look stale until the scheduled task has succeeded. Check Twitter separately, since successful RSS fetches do not prove paid-source access. An empty LessWrong response proves connectivity only.

The pipeline endpoint keeps the total backlog and reports the 30-day queue separately. Re-fetching content updates its fetch timestamp. Measure new intake by distinct IDs and publication time. Leave old records pending for a separately budgeted replay. Daily synthesis requires both recent publication and recent extraction. A worker stuck on a task for four hours exits at its next overlapping tick so Compose can restart it without overlapping writers.

## Rollback

Preserve new receipts and content. If the release fails, stop its scheduler and revert the web image. Migration checks reject a database containing a newer unknown version. To roll back the worker, use a build retaining the 011 manifest or restore the verified pre-release backup into a separate volume and reconcile intervening writes before cutover. Never remove the production volume or delete migration history to bypass the check.
