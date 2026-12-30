import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  formatChangelogDraft,
  formatMaintainerReport,
  sanitizeMarkdownInline,
  writeAdoptReports,
} from "../src/adoptReport.js";
import { isBreakingSpecDiff, summarizeSpecDiff } from "../src/specDiff.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("semantic OpenAPI diff enhancements", () => {
  it("classifies doc-only changes as additive extended rather than breaking", () => {
    const before = {
      components: {
        schemas: {
          Account: {
            type: "object",
            description: "Old doc",
            properties: {
              description: { type: "string", description: "Property literally named description" },
            },
          },
        },
      },
      paths: {},
    };
    const after = {
      components: {
        schemas: {
          Account: {
            type: "object",
            description: "Updated doc",
            properties: {
              description: { type: "string", description: "Updated property doc" },
            },
          },
        },
      },
      paths: {},
    };

    const s = summarizeSpecDiff(before, after);
    expect(isBreakingSpecDiff(s)).toBe(false);
    expect(s.schemasModified).toEqual([]);
    expect(s.schemasExtended).toEqual(["Account"]);
    expect(s.changeDetails["schema Account"]).toBe("documentation only");
  });

  it("folds OAS 3.1 nullable and binary media-type equivalents into pinTextDrift", () => {
    const before = {
      components: {
        schemas: {
          Logo: { type: "string", format: "binary" },
          Item: { type: "string", nullable: true },
        },
      },
      paths: {},
    };
    const after = {
      components: {
        schemas: {
          Logo: { type: "string", contentMediaType: "image/png" },
          Item: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
      },
      paths: {},
    };

    const s = summarizeSpecDiff(before, after);
    expect(isBreakingSpecDiff(s)).toBe(false);
    expect(s.schemasModified).toEqual([]);
    expect(s.schemasExtended).toEqual([]);
    expect(s.pinTextDrift).toBe(true);
    expect(s.documentModified).toBe(true);
  });

  it("classifies enum widening and oneOf union widening as additive while flagging removals as breaking", () => {
    const before = {
      components: {
        schemas: {
          Side: { type: "string", enum: ["buy", "sell"] },
          Detail: { oneOf: [{ $ref: "#/components/schemas/A" }] },
        },
      },
      paths: {},
    };
    const widened = {
      components: {
        schemas: {
          Side: { type: "string", enum: ["buy", "sell", "short"] },
          Detail: {
            oneOf: [
              { $ref: "#/components/schemas/A" },
              { $ref: "#/components/schemas/B" },
            ],
          },
        },
      },
      paths: {},
    };

    const addDiff = summarizeSpecDiff(before, widened);
    expect(isBreakingSpecDiff(addDiff)).toBe(false);
    expect(addDiff.schemasExtended).toEqual(["Detail", "Side"]);
    expect(addDiff.enumValuesAdded).toEqual(["Side: short"]);

    const narrowed = {
      components: {
        schemas: {
          Side: { type: "string", enum: ["buy"] },
          Detail: { oneOf: [{ $ref: "#/components/schemas/A" }] },
        },
      },
      paths: {},
    };
    const breakDiff = summarizeSpecDiff(before, narrowed);
    expect(isBreakingSpecDiff(breakDiff)).toBe(true);
    expect(breakDiff.schemasModified).toEqual(["Side"]);
    expect(breakDiff.enumValuesRemoved).toEqual(["Side: sell"]);
  });

  it("handles inherited document security and pure OR security widening", () => {
    const before = {
      security: [{ apiKey: [] }],
      paths: {
        "/v2/x": { get: { operationId: "getX", responses: {} } },
      },
    };
    const widened = {
      security: [{ apiKey: [] }],
      paths: {
        "/v2/x": {
          get: {
            operationId: "getX",
            security: [{ apiKey: [] }, { oauth2: [] }],
            responses: {},
          },
        },
      },
    };

    const s = summarizeSpecDiff(before, widened);
    expect(isBreakingSpecDiff(s)).toBe(false);
    expect(s.operationsExtended).toEqual(["GET /v2/x"]);
    expect(s.changeDetails["operation GET /v2/x"]).toBe("added security alternatives");
  });
});

describe("adoptReport", () => {
  it("sanitizes mentions, HTML, and backticks in markdown output", () => {
    expect(sanitizeMarkdownInline("ping @admin <script> `x`")).toBe(
      "ping @\\admin &lt;script&gt; 'x'",
    );
  });

  it("writes openapi-adopt-report.md and openapi-adopt-status.json", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpaca-adopt-report-"));
    tempDirs.push(dir);
    const diff = summarizeSpecDiff(
      { paths: {}, components: { schemas: { A: { type: "object" } } } },
      {
        paths: { "/v2/new": { get: { operationId: "getNew", responses: {} } } },
        components: { schemas: { A: { type: "object" }, B: { type: "string" } } },
      },
    );

    const { reportPath, statusPath, status } = writeAdoptReports(dir, [
      { target: "trading", summary: diff, changed: true, audited: true },
    ]);

    expect(status).toEqual({
      adoptFailed: false,
      breaking: false,
      breakingApis: [],
      changed: true,
      changedApis: ["trading"],
      auditedTargets: ["trading"],
      pinOnlyApis: [],
      errors: [],
    });
    const reportText = fs.readFileSync(reportPath, "utf8");
    expect(reportText).toContain("# OpenAPI adopt report (trading)");
    expect(reportText).toContain("## Changelog draft");
    expect(reportText).toContain("Add operation `GET /v2/new`");
    expect(JSON.parse(fs.readFileSync(statusPath, "utf8"))).toEqual(status);
    expect(formatMaintainerReport(diff, "trading")).toContain("Operations added");
    expect(formatChangelogDraft(diff)).toContain("### Added");
  });

  it("wraps adopt error excerpts in 4-tilde fences and collapses 4+ tildes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpaca-adopt-err-"));
    tempDirs.push(dir);
    const { reportPath, status } = writeAdoptReports(dir, [
      {
        target: "trading",
        summary: summarizeSpecDiff({ paths: {} }, { paths: {} }),
        changed: false,
        error: "Overlay failed:\n```\nnested backticks\n```\nand ~~~~~~~~ tildes",
      },
    ]);
    expect(status.adoptFailed).toBe(true);
    const reportText = fs.readFileSync(reportPath, "utf8");
    expect(reportText).toContain("~~~~text\n");
    expect(reportText).not.toContain("~~~~~~~~");
    expect(reportText).toContain("and ~~~ tildes");
  });
});
