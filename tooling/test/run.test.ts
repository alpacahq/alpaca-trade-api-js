import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertBreakingSpecRemovalsAllowed,
  backupPinnedSpecs,
  clearPinnedSpecBackups,
  HAND_WRITTEN_RISK_SURFACES,
  projectOrphanRisks,
  restorePinnedSpecs,
  sanitizeUpstreamDocComments,
  type GenerateOptions,
  type Target,
} from "../src/run.js";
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
