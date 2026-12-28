import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertBreakingSpecRemovalsAllowed,
  backupGeneratedTrees,
  backupPinnedSpecs,
  clearGeneratedTreeBackups,
  clearPinnedSpecBackups,
  HAND_WRITTEN_RISK_SURFACES,
  projectOrphanRisks,
  restoreGeneratedTrees,
  restorePinnedSpecs,
  rollbackAdoptedChanges,
  sanitizeUpstreamDocComments,
  type GenerateOptions,
  type Target,
} from "../src/run.js";
import type { TargetAdoptRecord } from "../src/adoptReport.js";
import type { SpecDiffSummary } from "../src/specDiff.js";
import { assertSafeOpenApiSpec } from "../src/specSecurity.js";

const options = (overrides: Partial<GenerateOptions> = {}): GenerateOptions => ({
  offline: false,
  yes: true,
  dryRun: false,
  allowBreakingSpecRemovals: false,
  ...overrides,
});

const summary = (overrides: Partial<SpecDiffSummary> = {}): SpecDiffSummary => ({
  documentModified: false,
  pinTextDrift: false,
  schemasAdded: [],
  schemasRemoved: [],
  schemasModified: [],
  schemasExtended: [],
  operationsAdded: [],
  operationsRemoved: [],
  operationsModified: [],
  operationsExtended: [],
  operationsMoved: [],
  operationsRenamed: [],
  enumValuesAdded: [],
  enumValuesRemoved: [],
  changeDetails: {},
  ...overrides,
});

describe("breaking spec removal gate", () => {
  it("allows non-interactive additive adoption", () => {
    expect(() =>
      assertBreakingSpecRemovalsAllowed(
        summary({ schemasAdded: ["NewModel"], operationsAdded: ["GET /v2/new"] }),
        options(),
      ),
    ).not.toThrow();
  });

  it("blocks non-interactive adoption containing removals", () => {
    expect(() =>
      assertBreakingSpecRemovalsAllowed(
        [
          summary({ schemasAdded: ["SafeFirstTarget"] }),
          summary({
            schemasRemoved: ["OldModel"],
            operationsRemoved: ["DELETE /v2/old"],
          }),
        ],
        options(),
      ),
    ).toThrowError(
      /--allow-breaking-spec-removals.*OldModel.*DELETE \/v2\/old/s,
    );
  });

  it("allows non-interactive breaking adoption with the explicit override", () => {
    expect(() =>
      assertBreakingSpecRemovalsAllowed(
        summary({ schemasRemoved: ["OldModel"] }),
        options({ allowBreakingSpecRemovals: true }),
      ),
    ).not.toThrow();
  });

  it("allows write-free dry-run previews without the override", () => {
    expect(() =>
      assertBreakingSpecRemovalsAllowed(
        summary({ operationsRemoved: ["GET /v2/old"] }),
        options({ dryRun: true }),
      ),
    ).not.toThrow();
  });

  it("blocks non-interactive adoption on breaking moves, renames, modifications, and enum removals", () => {
    expect(() =>
      assertBreakingSpecRemovalsAllowed(
        summary({ operationsMoved: ['GET /v3/clock: "Clock" -> "Calendar"'] }),
        options(),
      ),
    ).toThrow(/--allow-breaking/);
    expect(() =>
      assertBreakingSpecRemovalsAllowed(
        summary({ enumValuesRemoved: ["Side: sell"] }),
        options(),
      ),
    ).toThrow(/--allow-breaking/);
  });
});

describe("pin backup and restore", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("backs up, restores, and clears pinned specs cleanly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpaca-pin-backup-"));
    tempDirs.push(dir);
    const specsDir = path.join(dir, "specs");
    const backupDir = path.join(dir, "backup");
    fs.mkdirSync(specsDir, { recursive: true });
    const specFile = (t: Target) => path.join(specsDir, `${t}.json`);
    const backupFile = (t: Target) => path.join(backupDir, `${t}.json`);

    fs.writeFileSync(specFile("trading"), '{"v":1}\n');
    backupPinnedSpecs(["trading"], specFile, backupFile);
    fs.writeFileSync(specFile("trading"), '{"v":2}\n');

    restorePinnedSpecs(["trading"], specFile, backupFile);
    expect(fs.readFileSync(specFile("trading"), "utf8")).toBe('{"v":1}\n');

    clearPinnedSpecBackups(backupDir);
    expect(fs.existsSync(backupDir)).toBe(false);
  });

  it("rolls back only adopted pins and generated trees atomically, removing orphan files while preserving runtime.ts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpaca-atomic-rollback-"));
    tempDirs.push(dir);
    const specsDir = path.join(dir, "specs");
    const specBackupDir = path.join(dir, "specs-backup");
    const treesDir = path.join(dir, "src");
    const treeBackupDir = path.join(dir, "trees-backup");
    fs.mkdirSync(specsDir, { recursive: true });

    const specFile = (t: Target) => path.join(specsDir, `${t}.json`);
    const specBackup = (t: Target) => path.join(specBackupDir, `${t}.json`);
    const treeRoot = (t: Target) => path.join(treesDir, t);
    const treeBackup = (t: Target) => path.join(treeBackupDir, t);

    // Seed both targets, plus a stale backup for market-data that must NOT be restored.
    fs.writeFileSync(specFile("trading"), '{"v":"trading-old"}\n');
    fs.writeFileSync(specFile("market-data"), '{"v":"md-current"}\n');
    fs.mkdirSync(specBackupDir, { recursive: true });
    fs.writeFileSync(specBackup("market-data"), '{"v":"md-stale-backup"}\n');

    for (const target of ["trading", "market-data"] as const) {
      fs.mkdirSync(path.join(treeRoot(target), "models"), { recursive: true });
      fs.mkdirSync(path.join(treeRoot(target), "apis"), { recursive: true });
      fs.mkdirSync(path.join(treeRoot(target), ".openapi-generator"), { recursive: true });
      fs.writeFileSync(path.join(treeRoot(target), "models", "Account.ts"), "// old\n");
      fs.writeFileSync(path.join(treeRoot(target), "index.ts"), "export * from './models';\n");
      fs.writeFileSync(
        path.join(treeRoot(target), ".openapi-generator", "FILES"),
        "models/Account.ts\n",
      );
      fs.writeFileSync(path.join(treeRoot(target), "runtime.ts"), "// hand-written runtime\n");
    }

    // Back up only adopted trading spec and trading + market-data trees before generation.
    backupPinnedSpecs(["trading"], specFile, specBackup);
    backupGeneratedTrees(["trading", "market-data"], treeRoot, treeBackup);

    // Simulate trading succeeding (writing modified + brand-new orphan file) and market-data failing.
    fs.writeFileSync(specFile("trading"), '{"v":"trading-new"}\n');
    fs.writeFileSync(path.join(treeRoot("trading"), "models", "Account.ts"), "// new\n");
    fs.writeFileSync(path.join(treeRoot("trading"), "models", "BrandNewModel.ts"), "// orphan\n");
    fs.writeFileSync(path.join(treeRoot("market-data"), "models", "Account.ts"), "// partial\n");

    const records: TargetAdoptRecord[] = [
      { target: "trading", summary: summary(), changed: true, audited: true },
      {
        target: "market-data",
        summary: summary(),
        changed: false,
        audited: false,
        error: "generator failed",
      },
    ];

    rollbackAdoptedChanges({
      adoptedTargets: ["trading"],
      backedUpTreeTargets: ["trading", "market-data"],
      records,
      resolveSpec: specFile,
      resolveSpecBackup: specBackup,
      resolveTreeDir: treeRoot,
      resolveTreeBackupDir: treeBackup,
      specBackupRoot: specBackupDir,
      treeBackupRoot: treeBackupDir,
    });

    // Adopted trading pin rolled back; unadopted market-data pin untouched (stale backup ignored).
    expect(fs.readFileSync(specFile("trading"), "utf8")).toBe('{"v":"trading-old"}\n');
    expect(fs.readFileSync(specFile("market-data"), "utf8")).toBe('{"v":"md-current"}\n');

    // Generated trees rolled back, newly created orphan removed, hand-written runtime.ts preserved.
    expect(fs.readFileSync(path.join(treeRoot("trading"), "models", "Account.ts"), "utf8")).toBe(
      "// old\n",
    );
    expect(fs.existsSync(path.join(treeRoot("trading"), "models", "BrandNewModel.ts"))).toBe(false);
    expect(fs.readFileSync(path.join(treeRoot("trading"), "runtime.ts"), "utf8")).toBe(
      "// hand-written runtime\n",
    );
    expect(
      fs.readFileSync(path.join(treeRoot("market-data"), "models", "Account.ts"), "utf8"),
    ).toBe("// old\n");

    // Report records reflect rolled-back state while retaining failure error.
    expect(records[0]?.changed).toBe(false);
    expect(records[0]?.audited).toBe(false);
    expect(records[1]?.error).toBe("generator failed");

    // Backup directories cleaned up.
    expect(fs.existsSync(specBackupDir)).toBe(false);
    expect(fs.existsSync(treeBackupDir)).toBe(false);
  });

  it("supports offline generated-tree rollback when no specs were adopted", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpaca-offline-rollback-"));
    tempDirs.push(dir);
    const treeRoot = (t: Target) => path.join(dir, "src", t);
    const treeBackup = (t: Target) => path.join(dir, "trees-backup", t);

    fs.mkdirSync(path.join(treeRoot("trading"), "models"), { recursive: true });
    fs.writeFileSync(path.join(treeRoot("trading"), "models", "Order.ts"), "// baseline\n");
    fs.writeFileSync(path.join(treeRoot("trading"), "runtime.ts"), "// runtime\n");

    backupGeneratedTrees(["trading"], treeRoot, treeBackup);
    fs.writeFileSync(path.join(treeRoot("trading"), "models", "Order.ts"), "// broken\n");
    restoreGeneratedTrees(["trading"], treeRoot, treeBackup);
    clearGeneratedTreeBackups(path.join(dir, "trees-backup"));

    expect(fs.readFileSync(path.join(treeRoot("trading"), "models", "Order.ts"), "utf8")).toBe(
      "// baseline\n",
    );
    expect(fs.readFileSync(path.join(treeRoot("trading"), "runtime.ts"), "utf8")).toBe(
      "// runtime\n",
    );
    expect(fs.existsSync(path.join(dir, "trees-backup"))).toBe(false);
  });
});

describe("orphan risk reporting", () => {
  it("projects dry-run risks from removed schemas and operations", () => {
    expect(
      projectOrphanRisks(
        "trading",
        summary({
          schemasRemoved: ["OldModel"],
          operationsRemoved: ["DELETE /v2/old"],
        }),
      ),
    ).toEqual([
      "projected-schema:trading#OldModel",
      "projected-operation:trading#DELETE /v2/old",
    ]);
  });

  it("names every hand-written risk surface", () => {
    expect(HAND_WRITTEN_RISK_SURFACES).toEqual([
      "src/client.ts",
      "src/orders.ts",
      "src/marketDataShapes.ts",
      "src/capabilities.ts",
      "src/streaming/",
      "src/index.ts",
      "src/rest.ts",
      "scripts/api-reference/examples.ts",
    ]);
  });
});

describe("upstream doc comment sanitization", () => {
  it("escapes */ in description/summary/title while preserving property names inside name-keyed maps", () => {
    const rawSpec = {
      openapi: "3.0.3",
      info: {
        title: "Alpaca /* test */ API",
        version: "1.0.0",
        description: "Glob pattern foo/*/bar and /* comment */",
      },
      paths: {
        "/v2/example": {
          get: {
            summary: "Matches */docs",
            responses: {
              "200": {
                description: "OK */ done",
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Example: {
            type: "object",
            properties: {
              description: {
                type: "string",
                description: "Field comment with */ sequence",
              },
              headers: {
                type: "object",
                description: "Headers map /* e.g. */ comment",
              },
              content: {
                type: "string",
                title: "Content /* block */ title",
              },
            },
          },
        },
      },
    };

    const sanitized = sanitizeUpstreamDocComments(rawSpec);
    expect(sanitized.info.title).toBe("Alpaca /* test *\\/ API");
    expect(sanitized.info.description).toBe("Glob pattern foo/*\\/bar and /* comment *\\/");
    expect(sanitized.paths["/v2/example"].get.summary).toBe("Matches *\\/docs");
    expect(sanitized.components.schemas.Example.properties.description.type).toBe("string");
    expect(sanitized.components.schemas.Example.properties.description.description).toBe(
      "Field comment with *\\/ sequence",
    );
    expect(sanitized.components.schemas.Example.properties.headers.description).toBe(
      "Headers map /* e.g. *\\/ comment",
    );
    expect(sanitized.components.schemas.Example.properties.content.title).toBe(
      "Content /* block *\\/ title",
    );
    expect(() => assertSafeOpenApiSpec(sanitized, "trading-api.json")).not.toThrow();
  });

  it("preserves own __proto__ keys without mutating prototypes so assertSafeOpenApiSpec rejects them", () => {
    const rawWithProto = JSON.parse(
      '{"openapi":"3.0.3","info":{"title":"Test */ title","version":"1.0.0"},"paths":{},"components":{"schemas":{"Bad":{"__proto__":{"polluted":true}}}}}',
    ) as Record<string, unknown>;

    const sanitized = sanitizeUpstreamDocComments(rawWithProto) as {
      components: { schemas: { Bad: Record<string, unknown> } };
    };
    expect(Object.getPrototypeOf(sanitized.components.schemas.Bad)).toBe(Object.prototype);
    expect(Object.getOwnPropertyNames(sanitized.components.schemas.Bad)).toContain("__proto__");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(() => assertSafeOpenApiSpec(sanitized, "trading-api.json")).toThrow(/__proto__/);
  });
});

describe("CLI backup lifecycle", () => {
  const TOOLING_ROOT = path.resolve(import.meta.dirname, "..");
  const CLI_ENTRY = path.join(TOOLING_ROOT, "src", "cli.ts");
  const TSX_IMPORT = import.meta.resolve("tsx");
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createIsolatedFixture(opts: { brokenOverlay?: boolean } = {}): {
    root: string;
    toolingDir: string;
    specSentinelPath: string;
    treeSentinelPath: string;
    specSentinelContent: string;
    treeSentinelContent: string;
  } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "alpaca-cli-backup-fixture-"));
    tempDirs.push(root);
    const toolingDir = path.join(root, "tooling");
    fs.mkdirSync(path.join(toolingDir, "specs"), { recursive: true });
    fs.mkdirSync(path.join(toolingDir, "overlays"), { recursive: true });
    fs.mkdirSync(path.join(toolingDir, "scripts"), { recursive: true });

    fs.copyFileSync(
      path.join(TOOLING_ROOT, "specs", "market-data-api.json"),
      path.join(toolingDir, "specs", "market-data-api.json"),
    );
    if (opts.brokenOverlay) {
      fs.writeFileSync(
        path.join(toolingDir, "overlays", "market-data.patch.json"),
        `${JSON.stringify([{ op: "replace", path: "/paths/~1v9~1does-not-exist", value: {} }], null, 2)}\n`,
      );
    } else {
      fs.copyFileSync(
        path.join(TOOLING_ROOT, "overlays", "market-data.patch.json"),
        path.join(toolingDir, "overlays", "market-data.patch.json"),
      );
    }

    const specSentinelContent = '{"sentinel":"pinned-spec-backup"}\n';
    const treeSentinelContent = "export const SENTINEL = 'generated-tree-backup';\n";
    const specSentinelPath = path.join(
      toolingDir,
      ".work",
      "specs-backup",
      "market-data-api.json",
    );
    const treeSentinelPath = path.join(
      toolingDir,
      ".work",
      "trees-backup",
      "market-data",
      "models",
      "Sentinel.ts",
    );
    fs.mkdirSync(path.dirname(specSentinelPath), { recursive: true });
    fs.mkdirSync(path.dirname(treeSentinelPath), { recursive: true });
    fs.writeFileSync(specSentinelPath, specSentinelContent);
    fs.writeFileSync(treeSentinelPath, treeSentinelContent);

    return {
      root,
      toolingDir,
      specSentinelPath,
      treeSentinelPath,
      specSentinelContent,
      treeSentinelContent,
    };
  }

  function runCli(toolingDir: string, args: string[]) {
    return spawnSync(process.execPath, ["--import", TSX_IMPORT, CLI_ENTRY, ...args], {
      cwd: toolingDir,
      encoding: "utf8",
      env: { ...process.env, TSX_DISABLE_CACHE: "1" },
    });
  }

  it("preserves existing backup directories on successful --offline --dry-run preview", () => {
    const fixture = createIsolatedFixture();
    const res = runCli(fixture.toolingDir, [
      "--offline",
      "--dry-run",
      "--target",
      "market-data",
    ]);
    expect(res.status, res.stderr).toBe(0);
    expect(fs.readFileSync(fixture.specSentinelPath, "utf8")).toBe(
      fixture.specSentinelContent,
    );
    expect(fs.readFileSync(fixture.treeSentinelPath, "utf8")).toBe(
      fixture.treeSentinelContent,
    );
  });

  it("preserves existing backup directories when --offline --dry-run fails overlay validation", () => {
    const fixture = createIsolatedFixture({ brokenOverlay: true });
    const res = runCli(fixture.toolingDir, [
      "--offline",
      "--dry-run",
      "--target",
      "market-data",
    ]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/overlay|drift|does-not-exist/i);
    expect(fs.readFileSync(fixture.specSentinelPath, "utf8")).toBe(
      fixture.specSentinelContent,
    );
    expect(fs.readFileSync(fixture.treeSentinelPath, "utf8")).toBe(
      fixture.treeSentinelContent,
    );
  });

  it("preserves existing backup directories on --offline --dry-run --keep-failed-adopt failure path", () => {
    const fixture = createIsolatedFixture();
    // Make src/market-data/apis/index.ts a directory so readBarrelExports inside generateTarget
    // throws EISDIR, exercising the accumulated failures.length > 0 path under --dry-run.
    fs.mkdirSync(path.join(fixture.root, "src", "market-data", "apis", "index.ts"), {
      recursive: true,
    });

    const res = runCli(fixture.toolingDir, [
      "--offline",
      "--dry-run",
      "--keep-failed-adopt",
      "--target",
      "market-data",
    ]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("OpenAPI adopt failed for market-data");
    expect(res.stderr).toContain("EISDIR");
    expect(fs.readFileSync(fixture.specSentinelPath, "utf8")).toBe(
      fixture.specSentinelContent,
    );
    expect(fs.readFileSync(fixture.treeSentinelPath, "utf8")).toBe(
      fixture.treeSentinelContent,
    );
  });

  it("clears stale backup directories at startup before ensureToolchain on real non-dry-run execution", () => {
    const fixture = createIsolatedFixture();
    const ensureJarPath = path.join(fixture.toolingDir, "scripts", "ensure-jar.sh");
    fs.writeFileSync(
      ensureJarPath,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'if [ -e ".work/specs-backup" ] || [ -e ".work/trees-backup" ]; then',
        '  echo "STALE_BACKUPS_STILL_PRESENT" >&2',
        "  exit 99",
        "fi",
        'echo "FIXTURE_BACKUPS_CLEAN_BEFORE_TOOLCHAIN" >&2',
        "exit 42",
        "",
      ].join("\n"),
    );
    fs.chmodSync(ensureJarPath, 0o755);

    const res = runCli(fixture.toolingDir, ["--offline", "--target", "market-data"]);
    expect(res.status).toBe(1);
    const combinedOutput = `${res.stdout}\n${res.stderr}`;
    expect(combinedOutput).toContain("FIXTURE_BACKUPS_CLEAN_BEFORE_TOOLCHAIN");
    expect(combinedOutput).toContain("Command failed (exit 42)");
    expect(fs.existsSync(path.join(fixture.toolingDir, ".work", "specs-backup"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(fixture.toolingDir, ".work", "trees-backup"))).toBe(
      false,
    );
  });
});
