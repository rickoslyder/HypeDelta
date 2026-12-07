#!/usr/bin/env tsx
/**
 * Architecture & Formal-Verification CI Ratchets
 *
 * Enforces structural invariants across `hypedelta`:
 * 1. Single PostgreSQL Pool owners (`src/storage.ts`, `apps/web/src/lib/db.ts`)
 * 2. Single SQL write owners (case-insensitive INSERT/UPDATE/DELETE check outside owners)
 * 3. Strict cross-layer boundaries (`src/core/` zero I/O; web pages/components no `pg`)
 * 4. No shell-interpolated `execSync`, `exec(`, or `shell: true` in production code
 * 5. No blocking browser `alert(` in `apps/web/src/`
 * 6. Explicit TypeScript `any` ratchet (0 allowed, including generic `Record<string, any>`,
 *    `Promise<any>`, unions, arrays — using a lexical scanner that never strips `https://` URLs)
 * 7. TLA+ `Models:` header synchronization & Fixed/Buggy `.cfg` coverage
 * 8. Lean 4 generated-table drift check, zero `sorry`/`axiom`/`native_decide`,
 *    and `#print axioms` verification
 */

import { execFile } from 'node:child_process';
import { accessSync, constants as fsConstants } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { generateLeanTables } from './export-state-tables';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const POOL_OWNERS = new Set(['src/db-pool.ts', 'apps/web/src/lib/db.ts']);
const SQL_WRITE_OWNERS = new Set([
  'src/storage.ts',
  'apps/web/src/lib/db.ts',
  // Versioned schema migrations & dedicated append-only observability ledgers
  'src/migrations/runner.ts',
  'src/pipeline-ledger.ts',
  'src/model-attempt-ledger.ts',
  // Explicit operator-invoked historical quote recovery backfill (--execute gated)
  'src/quote-backfill.ts',
]);
// Pure SQL DDL/migration template builders — must NEVER import `pg` directly
const PURE_MIGRATION_SQL_BUILDERS = new Set([
  'src/migrations/files.ts',
  'src/author-side.ts',
  'src/researcher-identity.ts',
  'src/source-reliability.ts',
  'src/topic-taxonomy.ts',
]);

// Ratchet caps (tightened to 0 after Wave 1 hardening!)
const MAX_EXPLICIT_ANY_SRC = 0;
const MAX_EXPLICIT_ANY_WEB = 0;

const ALLOWED_LEAN_AXIOMS = new Set(['propext', 'Classical.choice', 'Quot.sound']);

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

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
]);

/**
 * Lexical scanner for TypeScript/TSX that removes comments accurately WITHOUT
 * misinterpreting `https://...` inside string, template, or regex literals as
 * `//` line comments.
 *
 * When `stripStrings` is true, quoted string contents and template text chunks
 * (preserving `${...}` interpolation code!) and regex bodies are blanked out so
 * type/code checks never match prose or URLs.
 */
export function scanTypeScriptSource(source: string, stripStrings: boolean): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let lastNonWsChar = '';
  let lastWord = '';
  const templateBraceStack: number[] = [];

  const canStartRegex = (): boolean => {
    if (!lastNonWsChar) return true;
    if ('([{:;,=!?&|+-*%^~<>'.includes(lastNonWsChar)) return true;
    if (REGEX_PRECEDING_KEYWORDS.has(lastWord)) return true;
    return false;
  };

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    // Line comment `// ...` (only outside strings/templates/regexes)
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') {
        i++;
      }
      continue;
    }

    // Block comment `/* ... */`
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && i + 1 < len && source[i + 1] === '/')) {
        if (source[i] === '\n') out.push('\n');
        i++;
      }
      i += 2;
      out.push(' ');
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      if (!stripStrings) out.push(ch);
      else out.push(quote);
      i++;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < len) {
          if (!stripStrings) out.push(source[i], source[i + 1]);
          i += 2;
          continue;
        }
        if (source[i] === '\n') out.push('\n');
        else if (!stripStrings) out.push(source[i]);
        i++;
      }
      if (i < len) {
        out.push(quote);
        i++;
      }
      lastNonWsChar = quote;
      lastWord = '';
      continue;
    }

    // Template literal `` `...` `` (preserving `${ ... }` expressions!)
    if (ch === '`') {
      out.push('`');
      i++;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          if (!stripStrings) out.push(source[i], source[i + 1]);
          i += 2;
          continue;
        }
        if (source[i] === '`') {
          out.push('`');
          i++;
          break;
        }
        if (source[i] === '$' && i + 1 < len && source[i + 1] === '{') {
          out.push('${');
          i += 2;
          templateBraceStack.push(1);
          lastNonWsChar = '{';
          lastWord = '';
          break;
        }
        if (source[i] === '\n') out.push('\n');
        else if (!stripStrings) out.push(source[i]);
        i++;
      }
      if (templateBraceStack.length === 0) {
        lastNonWsChar = '`';
        lastWord = '';
      }
      continue;
    }

    // Track braces inside template `${ ... }` expressions so we resume template scanning after `}`
    if (templateBraceStack.length > 0) {
      if (ch === '{') {
        templateBraceStack[templateBraceStack.length - 1]++;
      } else if (ch === '}') {
        templateBraceStack[templateBraceStack.length - 1]--;
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          out.push('}');
          i++;
          // Resume scanning the enclosing template literal until next `${` or closing `` ` ``
          while (i < len) {
            if (source[i] === '\\' && i + 1 < len) {
              if (!stripStrings) out.push(source[i], source[i + 1]);
              i += 2;
              continue;
            }
            if (source[i] === '`') {
              out.push('`');
              i++;
              lastNonWsChar = '`';
              lastWord = '';
              break;
            }
            if (source[i] === '$' && i + 1 < len && source[i + 1] === '{') {
              out.push('${');
              i += 2;
              templateBraceStack.push(1);
              lastNonWsChar = '{';
              lastWord = '';
              break;
            }
            if (source[i] === '\n') out.push('\n');
            else if (!stripStrings) out.push(source[i]);
            i++;
          }
          continue;
        }
      }
    }

    // Regex literal `/pattern/flags` (avoids treating `//` inside `/https?:\/\//` as a comment)
    if (ch === '/' && next !== '/' && next !== '*' && canStartRegex()) {
      let j = i + 1;
      let inCharClass = false;
      let closed = false;
      while (j < len && source[j] !== '\n') {
        if (source[j] === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (source[j] === '[') inCharClass = true;
        else if (source[j] === ']') inCharClass = false;
        else if (source[j] === '/' && !inCharClass) {
          closed = true;
          j++;
          while (j < len && /[a-z]/i.test(source[j])) j++;
          break;
        }
        j++;
      }
      if (closed) {
        out.push(stripStrings ? '/ /' : source.slice(i, j));
        i = j;
        lastNonWsChar = '/';
        lastWord = '';
        continue;
      }
    }

    // Track identifier words for regex disambiguation
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(source[j])) j++;
      const word = source.slice(i, j);
      out.push(word);
      lastWord = word;
      lastNonWsChar = word[word.length - 1];
      i = j;
      continue;
    }

    out.push(ch);
    if (!/\s/.test(ch)) {
      lastNonWsChar = ch;
      lastWord = '';
    }
    i++;
  }

  return out.join('');
}

// Catches `: any`, `as any`, `any[]`, generic `Promise<any>`, `Record<string, any>`,
// `Map<any, unknown>`, union/intersection `| any` / `& any`, `extends any`, `type T = any`.
const EXPLICIT_ANY_RE =
  /(?::\s*any\b|\bas\s+any\b|\bany\s*\[\s*\]|(?:<|,\s*|\|\s*|&\s*|\bextends\s+|=\s*)any\b(?=\s*(?:[,>|&;=)\[]|$)))/g;

export function countExplicitAny(source: string): number {
  const cleaned = scanTypeScriptSource(source, true);
  const matches = cleaned.match(EXPLICIT_ANY_RE);
  return matches ? matches.length : 0;
}

/**
 * Strip Lean 4 line comments (`-- ...`) and nested block comments (`/- ... -/`).
 */
function stripLeanComments(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let blockDepth = 0;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (blockDepth > 0) {
      if (ch === '/' && next === '-') {
        blockDepth++;
        i += 2;
        continue;
      }
      if (ch === '-' && next === '/') {
        blockDepth--;
        i += 2;
        continue;
      }
      if (ch === '\n') out.push('\n');
      i++;
      continue;
    }

    if (ch === '/' && next === '-') {
      blockDepth = 1;
      i += 2;
      continue;
    }

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

function findLakeBinary(): string | null {
  const elanLake = path.join(os.homedir(), '.elan', 'bin', 'lake');
  try {
    accessSync(elanLake, fsConstants.X_OK);
    return elanLake;
  } catch {
    // Fall through to PATH lookup
  }

  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, 'lake');
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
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
    const codeOnly = scanTypeScriptSource(content, true);
    const codeWithStrings = scanTypeScriptSource(content, false);

    // Rule 1: Single Pool owner (catches both `new Pool(` and `new pg.Pool(`)
    if (
      !POOL_OWNERS.has(r) &&
      r !== 'scripts/check-architecture-ratchets.ts' &&
      /\bnew\s+(?:pg\s*\.\s*)?Pool\s*\(/.test(codeOnly)
    ) {
      violations.push({
        rule: 'single-pool-owner',
        file: r,
        detail: 'Direct `new Pool(...)` outside src/db-pool.ts or apps/web/src/lib/db.ts',
      });
    }

    // Rule 2: Canonical SQL write owners (case-insensitive)
    if (
      PURE_MIGRATION_SQL_BUILDERS.has(r) &&
      (/\bfrom\s+['"]pg['"]/.test(codeWithStrings) || /\bimport\s*\(\s*['"]pg['"]\s*\)/.test(codeWithStrings))
    ) {
      violations.push({
        rule: 'pure-migration-sql-builder',
        file: r,
        detail: 'Migration SQL template builder must remain pure and never import pg directly',
      });
    }
    if (
      !SQL_WRITE_OWNERS.has(r) &&
      !PURE_MIGRATION_SQL_BUILDERS.has(r) &&
      r !== 'scripts/check-architecture-ratchets.ts' &&
      /\b(INSERT\s+INTO|UPDATE\s+[a-z_][a-z0-9_."]*\s+SET|DELETE\s+FROM)\b/i.test(codeWithStrings)
    ) {
      violations.push({
        rule: 'single-sql-write-owner',
        file: r,
        detail: 'Raw SQL write outside canonical store/ledger/migration owner',
      });
    }

    // Rule 3a: Pure functional core isolation (src/core/ must have zero I/O or framework imports)
    if (r.startsWith('src/core/')) {
      const forbiddenCore = /\bfrom\s+['"](pg|node:fs|fs|node:child_process|child_process|next\/[^'"]*|react)['"]/;
      if (forbiddenCore.test(codeWithStrings)) {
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
      (/\bfrom\s+['"]pg['"]/.test(codeWithStrings) || /\bimport\s*\(\s*['"]pg['"]\s*\)/.test(codeWithStrings))
    ) {
      violations.push({
        rule: 'web-db-boundary',
        file: r,
        detail: 'Web pages/components must query through @/lib/db rather than importing pg directly',
      });
    }

    // Rule 4: No shell-interpolated execSync / exec( / shell: true in production code
    if (r.startsWith('src/') || r.startsWith('apps/web/src/')) {
      if (/\bexecSync\s*\(/.test(codeOnly)) {
        violations.push({
          rule: 'no-shell-exec',
          file: r,
          detail: 'Avoid shell-interpolated `execSync(`; use async `execFile` / `spawn` with argument arrays',
        });
      }
      if (/(?<![.\w])exec\s*\(/.test(codeOnly) || /\bchild_process\s*\.\s*exec\s*\(/.test(codeOnly)) {
        violations.push({
          rule: 'no-shell-exec',
          file: r,
          detail: 'Avoid shell-interpolated `exec(`; use `execFile` / `spawn` with argument arrays',
        });
      }
      if (/\bshell\s*:\s*true\b/.test(codeOnly)) {
        violations.push({
          rule: 'no-shell-exec',
          file: r,
          detail: 'Avoid `shell: true` in child_process calls; pass direct executables and argument arrays',
        });
      }
    }

    // Rule 5: No blocking alert() in web UI
    if (r.startsWith('apps/web/src/') && /\balert\s*\(/.test(codeOnly)) {
      violations.push({
        rule: 'no-browser-alert',
        file: r,
        detail: 'Use inline recoverable UI error state instead of blocking window.alert()',
      });
    }

    // Rule 6: Explicit `any` count ratchet (lexical scanner + generic `any` coverage)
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

  // Rule 8: Lean 4 generated-table drift + zero sorry/axiom/native_decide + #print axioms audit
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
  const declaredTheorems: string[] = [];

  for (const leanFile of leanFiles) {
    const r = rel(leanFile);
    const content = await readFile(leanFile, 'utf8');
    const stripped = stripLeanComments(content);

    if (/\b(?:sorry|admit|axiom|native_decide|unsafe|implemented_by)\b/.test(stripped) || /@\[\s*extern\b/.test(stripped)) {
      violations.push({
        rule: 'lean-proof-soundness',
        file: r,
        detail: 'Lean proof contains forbidden soundness escape (`sorry`, `admit`, `axiom`, `native_decide`, `unsafe`, `implemented_by`, or `@[extern]`)',
      });
    }

    if (r === 'formal/lean/HypeDelta/Proofs.lean') {
      for (const match of stripped.matchAll(/^\s*theorem\s+([A-Za-z0-9_']+)/gm)) {
        declaredTheorems.push(match[1]);
      }
      for (const thm of declaredTheorems) {
        const printRe = new RegExp(`#print\\s+axioms\\s+(?:HypeDelta\\.)?${thm}\\b`);
        if (!printRe.test(stripped)) {
          violations.push({
            rule: 'lean-print-axioms',
            file: r,
            detail: `Theorem '${thm}' is missing a \`#print axioms HypeDelta.${thm}\` audit check`,
          });
        }
      }
    }
  }

  // If Lean/lake is installed in this environment, execute `#print axioms` against compiled proofs
  let leanAxiomsChecked = 0;
  const lakeBin = findLakeBinary();
  if (lakeBin && declaredTheorems.length > 0) {
    try {
      const { stdout, stderr } = await execFileAsync(
        lakeBin,
        ['env', 'lean', path.join(REPO_ROOT, 'formal/lean/HypeDelta/Proofs.lean')],
        { cwd: path.join(REPO_ROOT, 'formal/lean'), maxBuffer: 10 * 1024 * 1024, timeout: 60_000 }
      );
      const combined = `${stdout}\n${stderr}`;

      for (const thm of declaredTheorems) {
        const qualified = `HypeDelta.${thm}`;
        const noAxioms = combined.includes(`'${qualified}' does not depend on any axioms`);
        const depMatch = combined.match(
          new RegExp(`'${qualified}' depends on axioms:\\s*\\[([^\\]]*)\\]`)
        );

        if (!noAxioms && !depMatch) {
          violations.push({
            rule: 'lean-print-axioms',
            file: 'formal/lean/HypeDelta/Proofs.lean',
            detail: `Could not verify \`#print axioms\` output for theorem '${qualified}'`,
          });
        } else if (depMatch) {
          const usedAxioms = depMatch[1]
            .split(',')
            .map((a) => a.trim())
            .filter(Boolean);
          const disallowed = usedAxioms.filter((a) => !ALLOWED_LEAN_AXIOMS.has(a));
          if (disallowed.length > 0) {
            violations.push({
              rule: 'lean-print-axioms',
              file: 'formal/lean/HypeDelta/Proofs.lean',
              detail: `Theorem '${qualified}' depends on disallowed axiom(s): ${disallowed.join(', ')}`,
            });
          } else {
            leanAxiomsChecked++;
          }
        } else {
          leanAxiomsChecked++;
        }
      }
    } catch (err) {
      violations.push({
        rule: 'lean-print-axioms',
        file: 'formal/lean/HypeDelta/Proofs.lean',
        detail: `Failed to execute Lean \`#print axioms\` audit: ${err instanceof Error ? err.message : String(err)}`,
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
      `TLA+ specs=${tlaFiles.length}, Lean files=${leanFiles.length}, ` +
      `theorems=${declaredTheorems.length}, axioms audited=${leanAxiomsChecked}/${declaredTheorems.length}, 0 sorry/native_decide)`
  );
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  await runRatchets();
}
