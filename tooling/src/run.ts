import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import type { Operation } from "fast-json-patch";

import { type TargetAdoptRecord, writeAdoptReports } from "./adoptReport.js";
import { ensureJavaOnPath } from "./env.js";
import { diffExports, parseExports } from "./exportsSnapshot.js";
import { fetchSpec, SPEC_FILES } from "./fetchSpecs.js";
import { auditGeneratedTrees } from "./generatedCodeAudit.js";
import { resolveVerifiedGeneratorJar } from "./jar.js";
import { canonicalize } from "./jsonCanonical.js";
import { assertOneOfMergeContracts } from "./oneOfContract.js";
import { applyOverlay } from "./overlay.js";
import { capture, run } from "./proc.js";
import {
  formatSummary,
  hasChanges,
  type SpecDiffSummary,
  summarizeSpecDiff,
} from "./specDiff.js";
import { assertSafeOpenApiSpec } from "./specSecurity.js";
import { assertSseContracts } from "./sseContract.js";
import { filesToDelete } from "./staleClean.js";
import { assertTravelRuleContract } from "./travelRuleContract.js";

export type Target = "trading" | "market-data";
const ALL_TARGETS: Target[] = ["trading", "market-data"];

/** Generator config per target: fixed lookup so no target value is ever
 * string-interpolated into a spawned command line. */
const CONFIG_FILE: Record<Target, string> = {
  trading: "config/trading.yaml",
  "market-data": "config/market-data.yaml",
};

/** Allowlist guard: narrow an untrusted value to a known Target or throw. */
function assertTarget(target: unknown): Target {
  if (target !== "trading" && target !== "market-data") {
    throw new Error(`Invalid target: ${JSON.stringify(target)}`);
  }
  return target;
}

export interface GenerateOptions {
  offline: boolean;
  yes: boolean;
  dryRun: boolean;
  allowBreakingSpecRemovals: boolean;
  keepFailedAdopt?: boolean;
  skipSafetyGate?: boolean;
  reportDir?: string;
  target?: Target;
}

export const HAND_WRITTEN_RISK_SURFACES = [
  "src/client.ts",
  "src/orders.ts",
  "src/marketDataShapes.ts",
  "src/capabilities.ts",
  "src/streaming/",
  "src/index.ts",
  "src/rest.ts",
  "scripts/api-reference/examples.ts",
] as const;

export function projectOrphanRisks(target: Target, summary: SpecDiffSummary): string[] {
  return [
    ...summary.schemasRemoved.map((name) => `projected-schema:${target}#${name}`),
    ...summary.operationsRemoved.map((name) => `projected-operation:${target}#${name}`),
  ];
}

export function assertBreakingSpecRemovalsAllowed(
  summary: SpecDiffSummary | readonly SpecDiffSummary[],
  opts: GenerateOptions,
): void {
  const summaries = Array.isArray(summary) ? summary : [summary];
  const breakingItems = summaries.flatMap((item) => [
    ...item.schemasRemoved,
    ...item.operationsRemoved,
    ...item.operationsMoved,
    ...item.operationsRenamed,
    ...item.schemasModified,
    ...item.operationsModified,
    ...(item.enumValuesRemoved ?? []),
  ]);
  if (
    opts.yes &&
    !opts.dryRun &&
    !opts.allowBreakingSpecRemovals &&
    breakingItems.length > 0
  ) {
    throw new Error(
      "Refusing non-interactive adoption with potentially breaking OpenAPI changes. " +
        "The pre-codegen OpenAPI diff is intentionally conservative (most modified schema properties and operations are flagged). " +
        "Run interactive `npm run generate` to confirm manually, or rerun with --allow-breaking (or --allow-breaking-spec-removals) to override:\n" +
        breakingItems.map((item) => `  - ${item}`).join("\n"),
    );
  }
}

// The CLI is launched from the tooling package root (npm script cwd).
const TOOLING_ROOT = process.cwd();
const REPO_ROOT = path.resolve(TOOLING_ROOT, "..");

const specPath = (target: Target) => path.join(TOOLING_ROOT, "specs", SPEC_FILES[target]!);
const backupSpecPath = (target: Target) =>
  path.join(TOOLING_ROOT, ".work", "specs-backup", SPEC_FILES[target]!);
const backupTreeDir = (target: Target) =>
  path.join(TOOLING_ROOT, ".work", "trees-backup", target);
const GENERATED_TREE_ENTRIES = ["apis", "models", "index.ts", ".openapi-generator"] as const;
const overlayPath = (target: Target) =>
  path.join(TOOLING_ROOT, "overlays", `${target}.patch.json`);
const derivedPath = (target: Target) =>
  path.join(TOOLING_ROOT, ".work", "derived", SPEC_FILES[target]!);
const treeDir = (target: Target) => path.join(REPO_ROOT, "src", target);

function log(msg: string): void {
  console.log(msg);
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

async function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ans = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  return ans === "y" || ans === "yes";
}

/** Step 1: ensure the pinned generator jar (SHA-256 verified) + a working JDK. */
function ensureToolchain(): string {
  log("• Ensuring generator jar + JDK ...");
  run("bash", ["scripts/ensure-jar.sh"], { cwd: TOOLING_ROOT });
  ensureJavaOnPath();
  return resolveVerifiedGeneratorJar(TOOLING_ROOT);
}

function projectOverlay(target: Target, spec: unknown): void {
  const patch = readJson(overlayPath(target)) as Operation[];
  const derived = applyOverlay(spec, patch);
  assertSseContracts(derived, target);
  assertTravelRuleContract(derived, target === "trading");
  assertOneOfMergeContracts(derived, target === "trading");
  log(`  ${target} overlay projection and custom contracts are valid.`);
}

export function backupPinnedSpecs(
  targets: readonly Target[],
  resolveSpec: (t: Target) => string = specPath,
  resolveBackup: (t: Target) => string = backupSpecPath,
): void {
  for (const target of targets) {
    const dst = resolveBackup(target);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(resolveSpec(target), dst);
  }
}

export function restorePinnedSpecs(
  targets: readonly Target[],
  resolveSpec: (t: Target) => string = specPath,
  resolveBackup: (t: Target) => string = backupSpecPath,
): void {
  for (const target of targets) {
    const src = resolveBackup(target);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, resolveSpec(target));
    }
  }
}

export function clearPinnedSpecBackups(
  backupDir: string = path.join(TOOLING_ROOT, ".work", "specs-backup"),
): void {
  fs.rmSync(backupDir, { recursive: true, force: true });
}

export function backupGeneratedTrees(
  targets: readonly Target[],
  resolveTreeDir: (t: Target) => string = treeDir,
  resolveBackupDir: (t: Target) => string = backupTreeDir,
): void {
  for (const target of targets) {
    const srcRoot = resolveTreeDir(target);
    const dstRoot = resolveBackupDir(target);
    fs.rmSync(dstRoot, { recursive: true, force: true });
    fs.mkdirSync(dstRoot, { recursive: true });
    for (const entry of GENERATED_TREE_ENTRIES) {
      const src = path.join(srcRoot, entry);
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(dstRoot, entry), { recursive: true });
      }
    }
  }
}

export function restoreGeneratedTrees(
  targets: readonly Target[],
  resolveTreeDir: (t: Target) => string = treeDir,
  resolveBackupDir: (t: Target) => string = backupTreeDir,
): void {
  for (const target of targets) {
    const srcRoot = resolveBackupDir(target);
    if (!fs.existsSync(srcRoot)) continue;
    const dstRoot = resolveTreeDir(target);
    fs.mkdirSync(dstRoot, { recursive: true });
    for (const entry of GENERATED_TREE_ENTRIES) {
      fs.rmSync(path.join(dstRoot, entry), { recursive: true, force: true });
    }
    for (const entry of GENERATED_TREE_ENTRIES) {
      const src = path.join(srcRoot, entry);
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(dstRoot, entry), { recursive: true });
      }
    }
  }
}

export function clearGeneratedTreeBackups(
  backupDir: string = path.join(TOOLING_ROOT, ".work", "trees-backup"),
): void {
  fs.rmSync(backupDir, { recursive: true, force: true });
}

export function rollbackAdoptedChanges(params: {
  adoptedTargets: readonly Target[];
  backedUpTreeTargets: readonly Target[];
  records: readonly TargetAdoptRecord[];
  resolveSpec?: (t: Target) => string;
  resolveSpecBackup?: (t: Target) => string;
  resolveTreeDir?: (t: Target) => string;
  resolveTreeBackupDir?: (t: Target) => string;
  specBackupRoot?: string;
  treeBackupRoot?: string;
}): void {
  const {
    adoptedTargets,
    backedUpTreeTargets,
    records,
    resolveSpec = specPath,
    resolveSpecBackup = backupSpecPath,
    resolveTreeDir = treeDir,
    resolveTreeBackupDir = backupTreeDir,
    specBackupRoot = path.join(TOOLING_ROOT, ".work", "specs-backup"),
    treeBackupRoot = path.join(TOOLING_ROOT, ".work", "trees-backup"),
  } = params;

  if (adoptedTargets.length > 0) {
    restorePinnedSpecs(adoptedTargets, resolveSpec, resolveSpecBackup);
  }
  if (backedUpTreeTargets.length > 0) {
    restoreGeneratedTrees(backedUpTreeTargets, resolveTreeDir, resolveTreeBackupDir);
  }

  const rolledBackTargets = new Set<string>([...adoptedTargets, ...backedUpTreeTargets]);
  for (const rec of records) {
    if (rolledBackTargets.has(rec.target)) {
      rec.changed = false;
      rec.audited = false;
    }
  }

  clearPinnedSpecBackups(specBackupRoot);
  clearGeneratedTreeBackups(treeBackupRoot);
}

interface RefreshResult {
  projectedRisks: string[];
  records: TargetAdoptRecord[];
  adoptedTargets: Target[];
  fetchFailures: Array<{ target: Target; message: string }>;
}

const DOC_COMMENT_NAME_KEYED_MAPS = new Set([
  "properties",
  "patternProperties",
  "responses",
  "content",
  "headers",
  "encoding",
  "schemas",
  "requestBodies",
  "variables",
  "links",
  "callbacks",
  "securitySchemes",
  "mapping",
]);

/**
 * Normalize raw comment-closing star-slash sequences in upstream
 * documentation-only string fields (`description`, `summary`, `title`) to
 * escaped `*\/` during live fetch/adopt so benign prose never triggers
 * false-positive JSDoc breakouts while keeping `spec-security.mjs` fail-closed
 * on pinned/derived specs.
 */
const MAX_SANITIZE_DEPTH = 65;

export function sanitizeUpstreamDocComments<T>(value: T): T {
  const walk = (node: unknown, inNameKeyedMap: boolean, depth: number): unknown => {
    // Leave pathologically deep structures untouched so `assertSafeOpenApiSpec`
    // rejects them cleanly via `MAX_SPEC_DEPTH` without overflowing the call stack.
    if (depth > MAX_SANITIZE_DEPTH) {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, false, depth + 1));
    }
    if (node !== null && typeof node === "object") {
      const src = node as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.getOwnPropertyNames(src)) {
        const v = src[k];
        let nextValue: unknown;
        if (
          !inNameKeyedMap &&
          (k === "description" || k === "summary" || k === "title") &&
          typeof v === "string" &&
          v.includes("*/")
        ) {
          nextValue = v.replaceAll("*/", "*\\/");
        } else {
          nextValue = walk(v, !inNameKeyedMap && DOC_COMMENT_NAME_KEYED_MAPS.has(k), depth + 1);
        }
        // Define own data properties explicitly so `"__proto__"` from `JSON.parse`
        // cannot invoke `Object.prototype.__proto__` and hide from `assertSafeOpenApiSpec`.
        Object.defineProperty(out, k, {
          value: nextValue,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    return node;
  };
  return walk(value, false, 0) as T;
}

/** Steps 2-5: fetch latest specs, sanitize, diff vs pinned, prompt, adopt. */
async function refreshSpecs(targets: Target[], opts: GenerateOptions): Promise<RefreshResult> {
  const projectedRisks: string[] = [];
  const records: TargetAdoptRecord[] = [];
  const adoptedTargets: Target[] = [];
  const fetchFailures: Array<{ target: Target; message: string }> = [];

  if (opts.offline) {
    log("• Offline: skipping spec fetch/diff; using pinned specs.");
    for (const target of targets) {
      const pinned = readJson(specPath(target));
      assertSafeOpenApiSpec(pinned, SPEC_FILES[target]!);
      if (opts.dryRun) projectOverlay(target, pinned);
      records.push({
        target,
        summary: summarizeSpecDiff(pinned, pinned),
        changed: false,
      });
    }
    return { projectedRisks, records, adoptedTargets, fetchFailures };
  }

  const refreshes: Array<{
    target: Target;
    file: string;
    live: unknown;
    summary: SpecDiffSummary;
  }> = [];

  for (const target of targets) {
    assertTarget(target);
    const file = SPEC_FILES[target]!;
    log(`• Fetching latest ${file} ...`);
    try {
      const rawLive = await fetchSpec(file);
      const live = sanitizeUpstreamDocComments(rawLive);
      assertSafeOpenApiSpec(live, file);
      const pinned = readJson(specPath(target));
      const summary = summarizeSpecDiff(pinned, live);

      if (!hasChanges(summary)) {
        log(`  ${target}: no spec changes vs pinned.`);
      } else {
        log(`  ${target} spec changes:\n${formatSummary(summary)}`);
      }
      refreshes.push({ target, file, live, summary });
    } catch (err) {
      if (!opts.keepFailedAdopt) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      fetchFailures.push({ target, message });
      records.push({
        target,
        summary: summarizeSpecDiff({}, {}),
        changed: false,
        audited: false,
        error: message,
      });
      log(`  [--keep-failed-adopt] ${target} fetch/security check failed (continuing with remaining targets): ${message}`);
    }
  }

  assertBreakingSpecRemovalsAllowed(
    refreshes.map(({ summary }) => summary),
    opts,
  );

  const adoptions: Array<{
    target: Target;
    file: string;
    live: unknown;
    summary: SpecDiffSummary;
  }> = [];

  for (const { target, file, live, summary } of refreshes) {
    const changed = hasChanges(summary);
    records.push({ target, summary, changed });

    if (!changed) {
      if (opts.dryRun) projectOverlay(target, live);
      continue;
    }
    const adopt = opts.yes || (await confirm(`  Adopt the new ${file} as the pinned baseline?`));
    if (!adopt) {
      log(`  Keeping pinned ${file} (declined).`);
      continue;
    }
    // Under --keep-failed-adopt, defer overlay/contract checks to generateTarget so
    // candidate pins are written and retained for Draft PR repair if an overlay drifts.
    if (!opts.keepFailedAdopt) {
      projectOverlay(target, live);
    }
    adoptions.push({ target, file, live, summary });
    adoptedTargets.push(target);
    if (opts.dryRun) {
      log(`  [dry-run] would overwrite ${specPath(target)}`);
      projectedRisks.push(...projectOrphanRisks(target, summary));
    }
  }

  if (!opts.dryRun && adoptions.length > 0) {
    const targetsToWrite = adoptions.map((a) => a.target);
    backupPinnedSpecs(targetsToWrite);
    try {
      for (const { target, file, live } of adoptions) {
        fs.writeFileSync(specPath(target), canonicalize(live));
        log(`  Adopted new ${file}.`);
      }
    } catch (err) {
      restorePinnedSpecs(targetsToWrite);
      clearPinnedSpecBackups();
      throw err;
    }
  }
  return { projectedRisks, records, adoptedTargets, fetchFailures };
}

/** Step 6: pinned spec + overlay -> derived input the generator consumes. */
function deriveSpec(target: Target): void {
  const spec = readJson(specPath(target));
  assertSafeOpenApiSpec(spec, SPEC_FILES[target]!);
  const patch = readJson(overlayPath(target)) as Operation[];
  const derived = applyOverlay(spec, patch); // throws OverlayDriftError on stale path
  assertSafeOpenApiSpec(derived, `${SPEC_FILES[target]!} (derived)`, {
    forbidReservedExtensions: false,
  });
  assertSseContracts(derived, target);
  assertTravelRuleContract(derived, target === "trading");
  assertOneOfMergeContracts(derived, target === "trading");
  fs.mkdirSync(path.dirname(derivedPath(target)), { recursive: true });
  fs.writeFileSync(derivedPath(target), `${JSON.stringify(derived, null, 2)}\n`);
}

function listTreeFiles(target: Target): string[] {
  const root = treeDir(target);
  const out: string[] = [];
  for (const sub of ["apis", "models"]) {
    const dir = path.join(root, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      if (name.endsWith(".ts")) out.push(`${sub}/${name}`);
    }
  }
  return out;
}

function readManifest(target: Target): string[] {
  const file = path.join(treeDir(target), ".openapi-generator", "FILES");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

function readBarrelExports(target: Target, sub: "apis" | "models"): string[] {
  const file = path.join(treeDir(target), sub, "index.ts");
  if (!fs.existsSync(file)) return [];
  return parseExports(fs.readFileSync(file, "utf8"));
}

/** Steps 6-8: derive, generate via verified java -jar, clean stale files, audit AST. */
function generateTarget(
  target: Target,
  opts: GenerateOptions,
  jarPath?: string,
): { removedExports: string[] } {
  assertTarget(target);
  log(`• Generating ${target} ...`);
  const before = {
    apis: readBarrelExports(target, "apis"),
    models: readBarrelExports(target, "models"),
  };

  if (opts.dryRun) {
    log(`  [dry-run] would run openapi-generator for ${target}`);
    return { removedExports: [] };
  }

  deriveSpec(target);

  const verifiedJar = jarPath ?? resolveVerifiedGeneratorJar(TOOLING_ROOT);
  run(
    "java",
    ["-Djava.awt.headless=true", "-jar", verifiedJar, "generate", "-c", CONFIG_FILE[target]],
    { cwd: TOOLING_ROOT },
  );

  // Stale-file cleanup: delete apis/models files no longer in the new manifest.
  const stale = filesToDelete(listTreeFiles(target), readManifest(target), {
    protect: ["runtime.ts"],
  });
  for (const rel of stale) {
    fs.rmSync(path.join(treeDir(target), rel));
    log(`  removed stale ${target}/${rel}`);
  }

  // Post-codegen TypeScript AST security audit.
  const { filesChecked } = auditGeneratedTrees(REPO_ROOT, [target]);
  log(`  audited ${filesChecked} generated files for ${target}.`);

  const after = {
    apis: readBarrelExports(target, "apis"),
    models: readBarrelExports(target, "models"),
  };
  const removedExports = [
    ...diffExports(before.apis, after.apis).removed,
    ...diffExports(before.models, after.models).removed,
  ];
  return { removedExports };
}

/** Step 9: typecheck + lint + test + docs + orphan report. */
function safetyGate(removedExports: string[], opts: GenerateOptions): void {
  log("• Safety gate ...");
  if (opts.dryRun || opts.skipSafetyGate) {
    log(
      opts.dryRun
        ? "  [dry-run] skipping typecheck/lint/test/docs."
        : "  [--skip-safety-gate] skipping root safety gate.",
    );
  } else {
    run("npm", ["--prefix", REPO_ROOT, "run", "typecheck"]);
    run("npm", ["--prefix", REPO_ROOT, "run", "lint"]);
    run("npm", ["--prefix", REPO_ROOT, "test"]);
    run("npm", ["--prefix", REPO_ROOT, "run", "docs:api"]);
    run("npm", ["--prefix", TOOLING_ROOT, "run", "typecheck"]);
    run("npm", ["--prefix", TOOLING_ROOT, "test"]);
  }

  if (removedExports.length > 0) {
    log("\n⚠️  ORPHAN RISK: generated exports removed or projected to disappear:");
    for (const e of removedExports) log(`    - ${e}`);
    log("  Check every hand-written risk surface:");
    for (const surface of HAND_WRITTEN_RISK_SURFACES) log(`    - ${surface}`);
  } else {
    log("  No generated exports were removed.");
  }
}

function printTreeStatus(targets: Target[]): void {
  const rel = targets.map((t) => `src/${t}`);
  const out = capture("git", ["status", "--porcelain", ...rel], { cwd: REPO_ROOT });
  log("\n• Generated-tree changes (git status):");
  log(out && out.length > 0 ? out : "  (none)");
}

function isWithinBaseDir(candidate: string, baseDir: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveContainedReportDir(rawDir: string, repoRoot: string): string {
  const resolved = path.resolve(repoRoot, rawDir);
  if (isWithinBaseDir(resolved, repoRoot) || isWithinBaseDir(resolved, os.tmpdir())) {
    return resolved;
  }
  throw new Error(
    `Refusing --report-dir outside repository root or system temp directory: ${resolved}`,
  );
}

export async function runGenerate(opts: GenerateOptions): Promise<void> {
  const targets = opts.target ? [assertTarget(opts.target)] : ALL_TARGETS;
  const resolvedReportDir = opts.reportDir
    ? resolveContainedReportDir(opts.reportDir, REPO_ROOT)
    : undefined;

  log(
    `Alpaca SDK regeneration (targets: ${targets.join(", ")})` +
      `${opts.offline ? " [offline]" : ""}${opts.dryRun ? " [dry-run]" : ""}`,
  );

  if (!opts.dryRun) {
    clearPinnedSpecBackups();
    clearGeneratedTreeBackups();
  }

  let jarPath: string | undefined;
  let refresh: RefreshResult;
  try {
    if (opts.dryRun) {
      log("• [dry-run] skipping generator toolchain setup.");
    } else {
      jarPath = ensureToolchain();
    }
    refresh = await refreshSpecs(targets, opts);
  } catch (err) {
    if (resolvedReportDir) {
      const msg = err instanceof Error ? err.message : String(err);
      writeAdoptReports(
        resolvedReportDir,
        targets.map((target) => ({
          target,
          summary: summarizeSpecDiff({}, {}),
          changed: false,
          error: msg,
        })),
      );
    }
    throw err;
  }

  const removedExports: string[] = [...refresh.projectedRisks];
  const failures: Array<{ target: Target; message: string }> = [
    ...refresh.fetchFailures,
  ];
  const failedFetchTargets = new Set(refresh.fetchFailures.map((f) => f.target));
  const backedUpTreeTargets: Target[] = [];

  for (const target of targets) {
    if (failedFetchTargets.has(target)) {
      log(`  [--keep-failed-adopt] skipping codegen for ${target} after fetch/security failure.`);
      continue;
    }
    // Regenerate every requested target so offline verification and live adoption
    // always produce complete, self-consistent generated trees.
    try {
      if (!opts.dryRun && !opts.keepFailedAdopt) {
        backupGeneratedTrees([target]);
        backedUpTreeTargets.push(target);
      }
      removedExports.push(...generateTarget(target, opts, jarPath).removedExports);
      const rec = refresh.records.find((r) => r.target === target);
      if (rec && !opts.dryRun) rec.audited = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const rec = refresh.records.find((r) => r.target === target);
      if (rec) {
        rec.audited = false;
        rec.error = message;
      }
      failures.push({ target, message });
      if (!opts.keepFailedAdopt) {
        if (
          !opts.dryRun &&
          (refresh.adoptedTargets.length > 0 || backedUpTreeTargets.length > 0)
        ) {
          rollbackAdoptedChanges({
            adoptedTargets: refresh.adoptedTargets,
            backedUpTreeTargets,
            records: refresh.records,
          });
          log("  Restored adopted pinned specs and generated trees after generation failure.");
        }
        if (resolvedReportDir) {
          writeAdoptReports(resolvedReportDir, refresh.records);
        }
        throw err;
      }
      log(`  [--keep-failed-adopt] ${target} failed (retaining pins/output for review): ${message}`);
    }
  }

  if (resolvedReportDir) {
    const written = writeAdoptReports(resolvedReportDir, refresh.records);
    log(`• Wrote adopt reports to ${written.reportPath} and ${written.statusPath}`);
  }

  if (failures.length > 0) {
    if (!opts.dryRun) {
      clearPinnedSpecBackups();
      clearGeneratedTreeBackups();
    }
    printTreeStatus(targets);
    throw new Error(
      `OpenAPI adopt failed for ${failures.map((f) => f.target).join(", ")} (pins and partial output retained): ` +
        failures.map((f) => `${f.target}: ${f.message}`).join(" | "),
    );
  }

  if (!opts.dryRun) {
    clearPinnedSpecBackups();
    clearGeneratedTreeBackups();
  }
  safetyGate(removedExports, opts);
  printTreeStatus(targets);
  log("\nDone.");
}
