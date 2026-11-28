#!/usr/bin/env tsx
/**
 * Architecture & Formal-Verification CI Ratchets
 *
 * Enforces structural invariants across `hypedelta`:
 * 1. Single PostgreSQL Pool owners (`src/storage.ts`, `apps/web/src/lib/db.ts`)
 * 2. Single SQL write owners (no raw INSERT/UPDATE/DELETE outside owners)
 * 3. Strict cross-layer boundaries (`src/core/` zero I/O; web pages/components no `pg`)
 * 4. No shell-interpolated `execSync` in `src/`
 * 5. No blocking browser `alert(` in `apps/web/src/`
 * 6. Explicit TypeScript `any` ratchet (0 allowed in `src/`, `src/core/`, `apps/web/src/`)
 * 7. TLA+ `Models:` header synchronization & Fixed/Buggy `.cfg` coverage
 * 8. Lean 4 generated-table drift check & zero `sorry` / `axiom` proof audit
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateLeanTables } from './export-state-tables';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const POOL_OWNERS = new Set(['src/storage.ts', 'apps/web/src/lib/db.ts']);
const SQL_WRITE_OWNERS = new Set(['src/storage.ts', 'apps/web/src/lib/db.ts']);

// Ratchet caps (tightened to 0 after Wave 1 hardening!)
const MAX_EXPLICIT_ANY_SRC = 0;
const MAX_EXPLICIT_ANY_WEB = 0;

interface Violation {
  rule: string;
  file: string;
  detail: string;
}

async function collectFiles(dir: string, exts: readonly string[]): Promise<string[]> {
  const results: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '.next' ||
      entry.name === '.lake'
    ) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectFiles(fullPath, exts)));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(fullPath);
    }
  }
  return results;
}

function rel(fullPath: string): string {
  return path.relative(REPO_ROOT, fullPath).split(path.sep).join('/');
}

function isTestFile(relPath: string): boolean {
  return relPath.includes('/__tests__/') || relPath.endsWith('.test.ts') || relPath.endsWith('.test.tsx');
}

function stripCommentsAndStringsForAnyCheck(source: string): string {
  // Remove block comments, line comments, and template/quoted prose so only TS type annotations/casts count
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/`(?:\\[\s\S]|[^`\\])*`/g, '""');
}

function countExplicitAny(source: string): number {
  const cleaned = stripCommentsAndStringsForAnyCheck(source);
  const matches = cleaned.match(/(?::\s*any\b|\bas\s+any\b|<any>|any\[\])/g);
  return matches ? matches.length : 0;
}

async function runRatchets(): Promise<void> {
  const violations: Violation[] = [];

  const srcFiles = await collectFiles(path.join(REPO_ROOT, 'src'), ['.ts']);
  const webFiles = await collectFiles(path.join(REPO_ROOT, 'apps/web/src'), ['.ts', '.tsx']);
  const scriptFiles = await collectFiles(path.join(REPO_ROOT, 'scripts'), ['.ts']);

  let srcAnyCount = 0;
  let webAnyCount = 0;

  // 1-6: Static TypeScript/TSX architectural rules
  for (const fullPath of [...srcFiles, ...webFiles, ...scriptFiles]) {
    const r = rel(fullPath);
    if (isTestFile(r)) continue;

    const content = await readFile(fullPath, 'utf8');

    // Rule 1: Single Pool owner
    if (
      !POOL_OWNERS.has(r) &&
      r !== 'scripts/check-architecture-ratchets.ts' &&
      /\bnew\s+Pool\s*\(/.test(content)
    ) {
      violations.push({
        rule: 'single-pool-owner',
        file: r,
        detail: 'Direct `new Pool(...)` outside src/storage.ts or apps/web/src/lib/db.ts',
      });
    }

    // Rule 2: Single SQL write owner
    if (
      !SQL_WRITE_OWNERS.has(r) &&
      r !== 'scripts/check-architecture-ratchets.ts' &&
      /\b(INSERT\s+INTO|UPDATE\s+[a-z_]+\s+SET|DELETE\s+FROM)\b/.test(content)
    ) {
      violations.push({
        rule: 'single-sql-write-owner',
        file: r,
        detail: 'Raw SQL write outside canonical store owner (src/storage.ts or apps/web/src/lib/db.ts)',
      });
    }

    // Rule 3a: Pure functional core isolation (src/core/ must have zero I/O or framework imports)
    if (r.startsWith('src/core/')) {
      const forbiddenCore = /\bfrom\s+['"](pg|node:fs|fs|node:child_process|child_process|next\/[^'"]*|react)['"]/;
      if (forbiddenCore.test(content)) {
        violations.push({
          rule: 'pure-core-isolation',
          file: r,
          detail: 'src/core/ must remain zero-I/O and framework-free',
        });
      }
    }

    // Rule 3b: Web pages & components must never import `pg` directly
    if (
      (r.startsWith('apps/web/src/app/') || r.startsWith('apps/web/src/components/')) &&
      (/\bfrom\s+['"]pg['"]/.test(content) || /\bimport\s*\(\s*['"]pg['"]\s*\)/.test(content))
    ) {
      violations.push({
        rule: 'web-db-boundary',
        file: r,
        detail: 'Web pages/components must query through @/lib/db rather than importing pg directly',
      });
    }

    // Rule 4: No shell-interpolated execSync in src/
    if (r.startsWith('src/') && /\bexecSync\s*\(/.test(content)) {
      violations.push({
        rule: 'no-exec-sync',
        file: r,
        detail: 'Use execFileSync with argument arrays instead of shell-interpolated execSync',
      });
    }

    // Rule 5: No blocking alert() in web UI
    if (r.startsWith('apps/web/src/') && /\balert\s*\(/.test(content)) {
      violations.push({
        rule: 'no-browser-alert',
        file: r,
        detail: 'Use inline recoverable UI error state instead of blocking window.alert()',
      });
    }

    // Rule 6: Explicit `any` count ratchet
    if (r.startsWith('src/')) {
      const c = countExplicitAny(content);
      srcAnyCount += c;
      if (c > 0 && r.startsWith('src/core/')) {
        violations.push({
          rule: 'zero-any-core',
          file: r,
          detail: `Found ${c} explicit \`any\` annotation(s) in pure core`,
        });
      }
    } else if (r.startsWith('apps/web/src/')) {
      webAnyCount += countExplicitAny(content);
    }
  }

  if (srcAnyCount > MAX_EXPLICIT_ANY_SRC) {
    violations.push({
      rule: 'any-ratchet-src',
      file: 'src/',
      detail: `Explicit \`any\` count ${srcAnyCount} exceeds ratchet cap ${MAX_EXPLICIT_ANY_SRC}`,
    });
  }
  if (webAnyCount > MAX_EXPLICIT_ANY_WEB) {
    violations.push({
      rule: 'any-ratchet-web',
      file: 'apps/web/src/',
      detail: `Explicit \`any\` count ${webAnyCount} exceeds ratchet cap ${MAX_EXPLICIT_ANY_WEB}`,
    });
  }

  // Rule 7: TLA+ Models: header sync + Fixed/Buggy configs
  const tlaDir = path.join(REPO_ROOT, 'formal/tla');
  const tlaFiles = (await collectFiles(tlaDir, ['.tla'])).sort();
  if (tlaFiles.length === 0) {
    violations.push({
      rule: 'tla-present',
      file: 'formal/tla/',
      detail: 'No .tla specs found in formal/tla/',
    });
  }

  for (const tlaFile of tlaFiles) {
    const r = rel(tlaFile);
    const content = await readFile(tlaFile, 'utf8');
    const modelsMatch = content.match(/Models:\s*([^\n*]+)/);
    if (!modelsMatch) {
      violations.push({
        rule: 'tla-models-header',
        file: r,
        detail: 'TLA+ spec must declare `Models: <comma-separated repo source files>`',
      });
    } else {
      const referencedFiles = modelsMatch[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (referencedFiles.length === 0) {
        violations.push({
          rule: 'tla-models-header',
          file: r,
          detail: 'TLA+ `Models:` header is empty',
        });
      }
      for (const refFile of referencedFiles) {
        try {
          await stat(path.join(REPO_ROOT, refFile));
        } catch {
          violations.push({
            rule: 'tla-models-sync',
            file: r,
            detail: `TLA+ Models: references non-existent file "${refFile}"`,
          });
        }
      }
    }

    const baseName = path.basename(tlaFile, '.tla');
    const fixedCfg = path.join(tlaDir, `${baseName}_Fixed.cfg`);
    try {
      await stat(fixedCfg);
    } catch {
      violations.push({
        rule: 'tla-fixed-cfg',
        file: r,
        detail: `Missing matching fixed config formal/tla/${baseName}_Fixed.cfg`,
      });
    }

    const allCfgs = await collectFiles(tlaDir, ['.cfg']);
    const buggyCfgs = allCfgs.filter((c) => path.basename(c).startsWith(`${baseName}_Buggy`));
    if (buggyCfgs.length === 0) {
      violations.push({
        rule: 'tla-buggy-cfg',
        file: r,
        detail: `Missing matching buggy config formal/tla/${baseName}_Buggy*.cfg`,
      });
    }
  }

  // Rule 8: Lean 4 generated-table drift + zero sorry/axiom
  const leanGeneratedPath = path.join(REPO_ROOT, 'formal/lean/HypeDelta/GeneratedTables.lean');
  const expectedLean = generateLeanTables();
  try {
    const actualLean = await readFile(leanGeneratedPath, 'utf8');
    if (actualLean !== expectedLean) {
      violations.push({
        rule: 'lean-table-drift',
        file: 'formal/lean/HypeDelta/GeneratedTables.lean',
        detail: 'Generated Lean tables drifted from src/core/. Run `pnpm run export:tables`.',
      });
    }
  } catch {
    violations.push({
      rule: 'lean-table-drift',
      file: 'formal/lean/HypeDelta/GeneratedTables.lean',
      detail: 'Missing GeneratedTables.lean. Run `pnpm run export:tables`.',
    });
  }

  const leanFiles = await collectFiles(path.join(REPO_ROOT, 'formal/lean'), ['.lean']);
  for (const leanFile of leanFiles) {
    const content = await readFile(leanFile, 'utf8');
    const stripped = content
      .replace(/\/-[\s\S]*?-\//g, '')
      .replace(/--[^\n]*/g, '');
    if (/\bsorry\b/.test(stripped) || /\baxiom\b/.test(stripped)) {
      violations.push({
        rule: 'lean-no-sorry',
        file: rel(leanFile),
        detail: 'Lean proof contains `sorry` or `axiom`',
      });
    }
  }

  if (violations.length > 0) {
    console.error(`\n❌ Architecture ratchets failed with ${violations.length} violation(s):\n`);
    for (const v of violations) {
      console.error(`  [${v.rule}] ${v.file}: ${v.detail}`);
    }
    process.exit(1);
  }

  console.log(
    `✓ All architecture ratchets passed (` +
      `explicit any: src=${srcAnyCount}/${MAX_EXPLICIT_ANY_SRC}, web=${webAnyCount}/${MAX_EXPLICIT_ANY_WEB}, ` +
      `TLA+ specs=${tlaFiles.length}, Lean files=${leanFiles.length}, 0 sorry)`
  );
}

await runRatchets();
