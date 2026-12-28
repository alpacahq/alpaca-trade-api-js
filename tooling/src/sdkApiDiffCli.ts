import { spawnSync } from "node:child_process";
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

function resolveContainedPath(rawPath: string, repoRoot: string, flagName: string): string {
  const resolved = path.resolve(repoRoot, rawPath);
  if (isWithinBaseDir(resolved, repoRoot) || isWithinBaseDir(resolved, os.tmpdir())) {
    return resolved;
  }
  throw new Error(
    `Refusing ${flagName} outside repository root or system temp directory: ${resolved}`,
  );
}

function isTrackedInGitRef(repoRoot: string, absPath: string, baseRef: string): boolean {
  if (!isWithinBaseDir(absPath, repoRoot)) return false;
  const rel = path.relative(repoRoot, absPath).split(path.sep).join("/");
  const res = spawnSync("git", ["cat-file", "-e", `${baseRef}:${rel}`], {
    cwd: repoRoot,
    encoding: "utf8",
    shell: false,
  });
  return res.status === 0;
}

export function parseCliArgs(
  argv: string[],
  repoRoot = path.resolve(process.cwd(), ".."),
): {
  baseRef: string;
  reportDir: string;
  changesetOutPath?: string;
  writeChangesetPath?: string;
  changedApis: string[];
} {
  let baseRef = "HEAD";
  let reportDir = path.resolve(repoRoot, ".work", "adopt");
  let changesetOutPath: string | undefined;
  let writeChangesetPath: string | undefined;
  let changedApis: string[] = [];

  const requireValue = (flag: string, nextIndex: number): string => {
    const raw = argv[nextIndex];
    if (raw === undefined || raw === "" || raw.startsWith("--")) {
      throw new Error(`Missing value for CLI flag ${flag}.`);
    }
    return raw;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--base-ref") {
      baseRef = requireValue("--base-ref", ++i);
    } else if (arg.startsWith("--base-ref=")) {
      const raw = arg.slice("--base-ref=".length);
      if (!raw) throw new Error("Missing value for CLI flag --base-ref.");
      baseRef = raw;
    } else if (arg === "--report-dir") {
      reportDir = resolveContainedPath(
        requireValue("--report-dir", ++i),
        repoRoot,
        "--report-dir",
      );
    } else if (arg.startsWith("--report-dir=")) {
      const raw = arg.slice("--report-dir=".length);
      if (!raw) throw new Error("Missing value for CLI flag --report-dir.");
      reportDir = resolveContainedPath(raw, repoRoot, "--report-dir");
    } else if (arg === "--changeset-out") {
      changesetOutPath = resolveContainedPath(
        requireValue("--changeset-out", ++i),
        repoRoot,
        "--changeset-out",
      );
    } else if (arg.startsWith("--changeset-out=")) {
      const raw = arg.slice("--changeset-out=".length);
      if (!raw) throw new Error("Missing value for CLI flag --changeset-out.");
      changesetOutPath = resolveContainedPath(raw, repoRoot, "--changeset-out");
    } else if (arg === "--write-changeset") {
      writeChangesetPath = requireValue("--write-changeset", ++i);
    } else if (arg.startsWith("--write-changeset=")) {
      const raw = arg.slice("--write-changeset=".length);
      if (!raw) throw new Error("Missing value for CLI flag --write-changeset.");
      writeChangesetPath = raw;
    } else if (arg === "--changed-apis") {
      const raw = argv[++i];
      if (raw === undefined || raw.startsWith("--")) {
        throw new Error("Missing value for CLI flag --changed-apis.");
      }
      changedApis = raw.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith("--changed-apis=")) {
      const raw = arg.slice("--changed-apis=".length);
      changedApis = raw.split(",").map((s) => s.trim()).filter(Boolean);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { baseRef, reportDir, changesetOutPath, writeChangesetPath, changedApis };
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
        unclassifiedRuntimeFiles: result.unclassifiedRuntimeFiles,
        breakingCount: result.breakingChanges.length,
        additiveCount: result.additiveChanges.length,
        changedFilesCount: result.changedFiles.length,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const content = formatAutoChangeset(result, args.changedApis);

  if (args.changesetOutPath) {
    if (isTrackedInGitRef(repoRoot, args.changesetOutPath, args.baseRef)) {
      throw new Error(
        `Refusing to write or delete git-tracked path via --changeset-out: ${args.changesetOutPath}`,
      );
    }
    if (content) {
      fs.mkdirSync(path.dirname(args.changesetOutPath), { recursive: true });
      fs.writeFileSync(args.changesetOutPath, content, "utf8");
      console.log(`Wrote candidate auto-changeset (${result.semver}) to ${args.changesetOutPath}`);
    } else if (fs.existsSync(args.changesetOutPath)) {
      fs.rmSync(args.changesetOutPath, { force: true });
    }
  }

  if (args.writeChangesetPath) {
    const target = resolveContainedPath(args.writeChangesetPath, repoRoot, "--write-changeset");
    if (isTrackedInGitRef(repoRoot, target, args.baseRef)) {
      throw new Error(
        `Refusing to overwrite or delete git-tracked changeset at ${target}; use --changeset-out instead.`,
      );
    }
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
