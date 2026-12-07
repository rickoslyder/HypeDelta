/**
 * Single PostgreSQL Pool Factory for Worker, CLI, Migrations, and Ledgers.
 *
 * Kept as a zero-internal-dependency leaf module so `src/storage.ts`,
 * `src/migrations/runner.ts`, `src/pipeline-ledger.ts`, `src/model-attempt-ledger.ts`,
 * and `src/quote-backfill.ts` share one pool owner without circular imports.
 */

import pg from 'pg';

const { Pool } = pg;

export type PoolType = InstanceType<typeof Pool>;
export type DbClient = pg.PoolClient;

export function createDatabasePool(connectionString: string): PoolType {
  return new Pool({ connectionString });
}
