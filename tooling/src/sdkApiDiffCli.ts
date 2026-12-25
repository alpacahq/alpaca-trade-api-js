import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  compareGeneratedTreesAgainstGit,
  formatAutoChangeset,
  formatSdkCompatReport,
} from "./sdkApiDiff.js";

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

export function parseCliArgs(
  argv: string[],
  repoRoot = path.resolve(process.cwd(), ".."),
): {
  baseRef: string;
  reportDir: string;
  writeChangesetPath?: string;
  changedApis: string[];
} {
  let baseRef = "HEAD";
  let reportDir = path.resolve(repoRoot, ".work", "adopt");
  let writeChangesetPath: string | undefined;
  let changedApis: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--base-ref") {
      baseRef = argv[++i] ?? "HEAD";
    } else if (arg.startsWith("--base-ref=")) {
      baseRef = arg.slice("--base-ref=".length) || "HEAD";
    } else if (arg === "--report-dir") {
      reportDir = resolveContainedReportDir(argv[++i] ?? ".work/adopt", repoRoot);
    } else if (arg.startsWith("--report-dir=")) {
      reportDir = resolveContainedReportDir(
        arg.slice("--report-dir=".length) || ".work/adopt",
        repoRoot,
      );
    } else if (arg === "--write-changeset") {
      writeChangesetPath = argv[++i];
    } else if (arg.startsWith("--write-changeset=")) {
      writeChangesetPath = arg.slice("--write-changeset=".length) || undefined;
    } else if (arg === "--changed-apis") {
      const raw = argv[++i] ?? "";
      changedApis = raw.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith("--changed-apis=")) {
      const raw = arg.slice("--changed-apis=".length);
      changedApis = raw.split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  return { baseRef, reportDir, writeChangesetPath, changedApis };
}

function main(): void {
  const toolingRoot = process.cwd();
  const repoRoot = path.resolve(toolingRoot, "..");
  const args = parseCliArgs(process.argv.slice(2), repoRoot);

  const result = compareGeneratedTreesAgainstGit(repoRoot, args.baseRef);
  fs.mkdirSync(args.reportDir, { recursive: true });
  const reportPath = path.join(args.reportDir, "sdk-api-compatibility-report.md");
  const statusPath = path.join(args.reportDir, "sdk-api-compatibility-status.json");

  fs.writeFileSync(reportPath, formatSdkCompatReport(result), "utf8");
  fs.writeFileSync(
    statusPath,
    `${JSON.stringify(
      {
        breaking: result.breaking,
        semver: result.semver,
        runtimeChanged: result.runtimeChanged,
        breakingCount: result.breakingChanges.length,
        additiveCount: result.additiveChanges.length,
        changedFilesCount: result.changedFiles.length,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  if (args.writeChangesetPath) {
    const target = path.resolve(repoRoot, args.writeChangesetPath);
    const content = formatAutoChangeset(result, args.changedApis);
    if (content) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, "utf8");
      console.log(`Wrote auto-changeset (${result.semver}) to ${target}`);
    } else if (fs.existsSync(target)) {
      fs.rmSync(target, { force: true });
    }
  }

  console.log(
    `SDK compatibility diff complete: breaking=${result.breaking} semver=${result.semver} runtimeChanged=${result.runtimeChanged}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
