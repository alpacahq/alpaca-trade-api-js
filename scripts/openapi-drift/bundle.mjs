import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    closeSync,
    existsSync,
    constants as fsConstants,
    fstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { dirname, posix, resolve } from "node:path";

import {
    AUTO_CHANGESET_PATH_PATTERN,
    GIT_COMMIT_SHA,
    MAX_CHANGESET_BYTES,
    MAX_SPEC_BYTES,
    MAX_TS_BYTES,
    SAFE_TS_FILENAME,
    UNSAFE_CONTROL_OR_BIDI,
} from "./constants.mjs";
import { validatePinnedSpecJson } from "./spec-security.mjs";
import {
    lexicalAuditTypeScript,
    validateGeneratorManifest,
} from "./ts-lexical-audit.mjs";

/**
 * @typedef {{ path: string; content: Buffer }} FileEntry
 */

/**
 * @typedef {{
 *   schemaVersion: number;
 *   baseCommit: string;
 *   changed: boolean;
 *   adoptFailed: boolean;
 *   sdkBuildFailed: boolean;
 *   openapiBreaking: boolean;
 *   sdkBreaking: boolean | null;
 *   runtimeChanged?: boolean;
 *   unclassifiedRuntimeFiles?: string[];
 *   semver: string;
 *   changedApis: string[];
 *   files: string[];
 *   deletions: string[];
 *   treeDigest: string;
 * }} BundleManifest
 */

/**
 * @param {string[]} args
 * @param {{ cwd: string; token?: string; trim?: boolean }} opts
 * @returns {string}
 */
export function runGit(args, { cwd, token, trim = true }) {
    /** @type {string[]} */
    const fullArgs = [];
    if (token) {
        const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
        fullArgs.push(
            "-c",
            `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`,
        );
    }
    fullArgs.push(...args);
    const res = spawnSync("git", fullArgs, {
        cwd,
        encoding: "utf8",
        shell: false,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
        throw new Error(
            `git ${args[0] ?? ""} failed (exit ${res.status}): ${(res.stderr || res.stdout || "").trim()}`,
        );
    }
    const out = String(res.stdout ?? "");
    return trim ? out.trim() : out;
}

/**
 * @param {string[]} args
 * @param {{ cwd: string; trim?: boolean }} opts
 * @returns {{ ok: boolean; status: number | null; stdout: string; stderr: string }}
 */
export function tryRunGit(args, { cwd, trim = true }) {
    const res = spawnSync("git", args, {
        cwd,
        encoding: "utf8",
        shell: false,
    });
    if (res.error) throw res.error;
    const stdout = String(res.stdout ?? "");
    const stderr = String(res.stderr ?? "");
    return {
        ok: res.status === 0,
        status: res.status,
        stdout: trim ? stdout.trim() : stdout,
        stderr: trim ? stderr.trim() : stderr,
    };
}

/**
 * Check whether a path is tracked in a given git ref (`HEAD` by default).
 *
 * @param {string} repoRoot
 * @param {string} relPath
 * @param {string} [ref]
 * @returns {boolean}
 */
export function isTrackedInGitRef(repoRoot, relPath, ref = "HEAD") {
    const res = spawnSync("git", ["cat-file", "-e", `${ref}:${relPath}`], {
        cwd: repoRoot,
        encoding: "utf8",
        shell: false,
    });
    return res.status === 0;
}

/**
 * @param {unknown} relPath
 * @returns {string | null}
 */
export function normalizeRepoPath(relPath) {
    if (typeof relPath !== "string" || relPath.length === 0) {
        return null;
    }
    if (
        relPath.includes("\\") ||
        relPath.includes("\0") ||
        relPath.startsWith("/")
    ) {
        return null;
    }
    const normalized = posix.normalize(relPath);
    if (
        normalized !== relPath ||
        normalized === "." ||
        normalized.startsWith("../") ||
        normalized.includes("/../")
    ) {
        return null;
    }
    return normalized;
}

/**
 * @param {unknown} relPath
 * @returns {boolean}
 */
export function isAutoChangesetPath(relPath) {
    const p = normalizeRepoPath(relPath);
    return p !== null && AUTO_CHANGESET_PATH_PATTERN.test(p);
}

/**
 * @param {string} relPath
 * @returns {boolean}
 */
export function isAllowedDeletionPath(relPath) {
    const p = normalizeRepoPath(relPath);
    if (!p) return false;
    const match = /^src\/(trading|market-data)\/(apis|models)\/([^/]+)$/.exec(
        p,
    );
    if (!match) return false;
    const filename = match[3] ?? "";
    if (filename === "runtime.ts" || filename === "index.ts") return false;
    return SAFE_TS_FILENAME.test(filename);
}

/**
 * @param {string} relPath
 * @param {{ allowChangeset?: boolean }} [opts]
 * @returns {boolean}
 */
export function isAllowedStagedPath(relPath, { allowChangeset = false } = {}) {
    const p = normalizeRepoPath(relPath);
    if (!p) return false;
    if (
        p === "tooling/specs/trading-api.json" ||
        p === "tooling/specs/market-data-api.json"
    ) {
        return true;
    }
    if (
        p === "src/trading/index.ts" ||
        p === "src/market-data/index.ts" ||
        p === "src/trading/.openapi-generator/FILES" ||
        p === "src/market-data/.openapi-generator/FILES"
    ) {
        return true;
    }
    if (AUTO_CHANGESET_PATH_PATTERN.test(p)) {
        return allowChangeset;
    }
    const match = /^src\/(trading|market-data)\/(apis|models)\/([^/]+)$/.exec(
        p,
    );
    if (!match) return false;
    const filename = match[3] ?? "";
    if (filename === "runtime.ts") return false;
    return SAFE_TS_FILENAME.test(filename);
}

/**
 * Compute deterministic content-addressed changeset path candidates so
 * `treeDigest` stays invariant across unrelated `master` commits while never
 * colliding with a pending changeset already merged on `master`.
 *
 * @param {string} sourceDigest
 * @param {string} baseCommit
 * @returns {{ primary: string; fallback: string }}
 */
export function computeAutoChangesetPaths(sourceDigest, baseCommit) {
    const primary = `.changeset/openapi-adopt-${sourceDigest.slice(0, 12)}.md`;
    const fallbackHash = createHash("sha256")
        .update(`${sourceDigest}:${baseCommit}`)
        .digest("hex")
        .slice(0, 12);
    const fallback = `.changeset/openapi-adopt-${fallbackHash}.md`;
    return { primary, fallback };
}

/**
 * @param {string} fullPath
 * @param {number} maxBytes
 * @returns {Buffer}
 */
export function readRegularFileBuffer(fullPath, maxBytes) {
    /** @type {number} */
    let fd;
    try {
        fd = openSync(
            fullPath,
            fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
        );
    } catch (err) {
        const code =
            err && typeof err === "object" && "code" in err
                ? err.code
                : undefined;
        if (code === "ELOOP" || code === "EFTYPE" || code === "EISDIR") {
            throw new Error(`Refusing non-regular file or symlink: ${fullPath}`);
        }
        throw err;
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
            throw new Error(`Refusing non-regular file or symlink: ${fullPath}`);
        }
        if (stat.size > maxBytes) {
            throw new Error(
                `File ${fullPath} (${stat.size} bytes) exceeds max allowed ${maxBytes} bytes.`,
            );
        }
        const buf = readFileSync(fd);
        if (buf.byteLength > maxBytes) {
            throw new Error(
                `File ${fullPath} (${buf.byteLength} bytes) exceeds max allowed ${maxBytes} bytes.`,
            );
        }
        return buf;
    } finally {
        closeSync(fd);
    }
}

/**
 * @param {string} fullPath
 * @param {number} maxBytes
 * @returns {string}
 */
export function readRegularFileText(fullPath, maxBytes) {
    return readRegularFileBuffer(fullPath, maxBytes).toString("utf8");
}

/**
 * @param {string} filePath
 * @returns {Record<string, unknown> | null}
 */
export function readJsonIfExists(filePath) {
    try {
        const parsed = JSON.parse(
            readRegularFileText(filePath, 2 * 1024 * 1024),
        );
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? /** @type {Record<string, unknown>} */ (parsed)
            : null;
    } catch (err) {
        if (
            err &&
            typeof err === "object" &&
            "code" in err &&
            err.code === "ENOENT"
        ) {
            return null;
        }
        throw err;
    }
}

/**
 * @param {string} filePath
 * @param {number} [maxBytes]
 * @returns {string}
 */
export function readTextIfExists(filePath, maxBytes = 2 * 1024 * 1024) {
    try {
        return readRegularFileText(filePath, maxBytes);
    } catch (err) {
        if (
            err &&
            typeof err === "object" &&
            "code" in err &&
            err.code === "ENOENT"
        ) {
            return "";
        }
        throw err;
    }
}

/**
 * @param {string} raw
 * @param {string} [expectedBump]
 * @returns {{ bump: string; body: string }}
 */
export function validateAutoChangeset(raw, expectedBump) {
    if (
        typeof raw !== "string" ||
        raw.length === 0 ||
        raw.length > MAX_CHANGESET_BYTES
    ) {
        throw new Error("Invalid auto-changeset size.");
    }
    if (UNSAFE_CONTROL_OR_BIDI.test(raw)) {
        throw new Error(
            "Auto-changeset contains disallowed control or BiDi character.",
        );
    }
    const normalized = raw.replace(/\r\n/g, "\n");
    const match =
        /^---\n"@alpacahq\/alpaca-trade-api": (minor|patch)\n---\n\n([\s\S]+)\n$/.exec(
            normalized,
        );
    if (!match) {
        throw new Error(
            "Auto-changeset failed strict frontmatter validation (only minor/patch for @alpacahq/alpaca-trade-api allowed).",
        );
    }
    const bump = match[1] ?? "";
    const body = (match[2] ?? "").trim();
    if (expectedBump && bump !== expectedBump) {
        throw new Error(
            `Auto-changeset bump "${bump}" does not match classified semver "${expectedBump}".`,
        );
    }
    const lines = body.split("\n");
    if (lines.length === 0 || lines.length > 20) {
        throw new Error("Auto-changeset body must be 1 to 20 lines.");
    }
    for (const line of lines) {
        if (/^\s*#/.test(line)) {
            throw new Error(
                "Auto-changeset body must not contain Markdown headings (#).",
            );
        }
        if (/[<>@]/.test(line) || /\[[^\]]+\]\([^)]+\)/.test(line)) {
            throw new Error(
                "Auto-changeset body must not contain HTML, @mentions, or Markdown links.",
            );
        }
    }
    return { bump, body };
}

/**
 * @param {{
 *   changed: boolean;
 *   sdkBreaking: boolean | null;
 *   adoptFailed: boolean;
 *   sdkBuildFailed: boolean;
 *   openapiBreaking?: boolean;
 *   runtimeChanged?: boolean;
 *   unclassifiedRuntimeFiles?: readonly string[];
 * }} input
 * @returns {{ draft: boolean; compatIncomplete: boolean; unclassifiedRuntime: boolean }}
 */
export function computeDraftDecision({
    changed,
    sdkBreaking,
    adoptFailed,
    sdkBuildFailed,
    unclassifiedRuntimeFiles = [],
}) {
    const compatIncomplete =
        Boolean(changed) && typeof sdkBreaking !== "boolean";
    const unclassifiedRuntime =
        Array.isArray(unclassifiedRuntimeFiles) &&
        unclassifiedRuntimeFiles.length > 0;
    const draft =
        sdkBreaking === true ||
        Boolean(adoptFailed) ||
        Boolean(sdkBuildFailed) ||
        compatIncomplete ||
        unclassifiedRuntime;
    return { draft, compatIncomplete, unclassifiedRuntime };
}

/**
 * @param {readonly FileEntry[]} fileEntries
 * @param {readonly string[]} deletions
 * @returns {string}
 */
export function computeTreeDigest(fileEntries, deletions) {
    const hash = createHash("sha256");
    for (const { path: relPath, content } of [...fileEntries].sort((a, b) =>
        a.path.localeCompare(b.path),
    )) {
        hash.update(`F:${relPath}\0`);
        hash.update(content);
        hash.update("\0");
    }
    for (const delPath of [...deletions].sort()) {
        hash.update(`D:${delPath}\0`);
    }
    return hash.digest("hex");
}

/**
 * Shared digest computation across `stageBundle` and `validateBundle`.
 * When an adopt failed with zero staged file changes (`!changed && adoptFailed`),
 * digest the bounded adopt failure report so the scheduled closed-PR circuit
 * breaker and Draft PR reconciliation still have a deterministic marker.
 *
 * @param {string} bundleDir
 * @param {readonly FileEntry[]} fileEntries
 * @param {readonly string[]} deletions
 * @param {{ changed: boolean; adoptFailed: boolean }} flags
 * @returns {string}
 */
export function computeBundleDigest(
    bundleDir,
    fileEntries,
    deletions,
    { changed, adoptFailed },
) {
    if (!changed && adoptFailed) {
        const reportPath = resolve(
            bundleDir,
            "reports",
            "openapi-adopt-report.md",
        );
        const reportText = readTextIfExists(reportPath, 2 * 1024 * 1024);
        return createHash("sha256")
            .update(`failed-adopt:${reportText}`)
            .digest("hex");
    }
    return computeTreeDigest(fileEntries, deletions);
}

/**
 * @param {string} porcelain
 * @returns {{ modified: string[]; deleted: string[] }}
 */
function parsePorcelainStatus(porcelain) {
    /** @type {string[]} */
    const modified = [];
    /** @type {string[]} */
    const deleted = [];
    for (const rawLine of porcelain.split("\n")) {
        if (!rawLine) continue;
        const code = rawLine.slice(0, 2);
        let filePath = rawLine.slice(3);
        if (filePath.includes(" -> ")) {
            filePath = filePath.split(" -> ").at(-1) ?? filePath;
        }
        if (filePath.startsWith('"') && filePath.endsWith('"')) {
            filePath = JSON.parse(filePath);
        }
        if (code.includes("D")) {
            deleted.push(filePath);
        } else {
            modified.push(filePath);
        }
    }
    return { modified: modified.sort(), deleted: deleted.sort() };
}

/**
 * @param {string} relPath
 * @returns {"trading" | "market-data" | null}
 */
function targetOfGeneratedPath(relPath) {
    if (relPath.startsWith("src/trading/")) return "trading";
    if (relPath.startsWith("src/market-data/")) return "market-data";
    return null;
}

/**
 * Job 1 subcommand: stage only allowlisted files + reports into `<bundleDir>`.
 *
 * @param {{
 *   repoRoot: string;
 *   reportDir: string;
 *   bundleDir: string;
 *   adoptFailed?: boolean;
 *   sdkBuildFailed?: boolean;
 *   sdkCompatFailed?: boolean;
 * }} opts
 * @returns {BundleManifest}
 */
export function stageBundle({
    repoRoot,
    reportDir,
    bundleDir,
    adoptFailed,
    sdkBuildFailed,
    sdkCompatFailed,
}) {
    const adoptStatus = readJsonIfExists(
        resolve(reportDir, "openapi-adopt-status.json"),
    ) ?? {
        adoptFailed: Boolean(adoptFailed),
        breaking: false,
        changed: false,
        changedApis: [],
        auditedTargets: [],
    };
    const sdkCompatStatus = readJsonIfExists(
        resolve(reportDir, "sdk-api-compatibility-status.json"),
    );

    const effectiveAdoptFailed = Boolean(
        adoptFailed || adoptStatus.adoptFailed,
    );
    const effectiveSdkBuildFailed = Boolean(sdkBuildFailed);
    const effectiveSdkCompatFailed = Boolean(sdkCompatFailed);
    const sdkBreaking =
        !effectiveSdkCompatFailed &&
        typeof sdkCompatStatus?.breaking === "boolean"
            ? sdkCompatStatus.breaking
            : null;
    const runtimeChanged = Boolean(sdkCompatStatus?.runtimeChanged);
    const unclassifiedRuntimeFiles = Array.isArray(
        sdkCompatStatus?.unclassifiedRuntimeFiles,
    )
        ? sdkCompatStatus.unclassifiedRuntimeFiles.filter(
              (f) => typeof f === "string",
          )
        : [];
    const semver =
        !effectiveSdkCompatFailed &&
        typeof sdkCompatStatus?.semver === "string"
            ? sdkCompatStatus.semver
            : "none";

    const porcelain = runGit(
        [
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--",
            "tooling/specs",
            "src/trading",
            "src/market-data",
            ".changeset",
        ],
        { cwd: repoRoot, trim: false },
    );
    const { modified, deleted } = parsePorcelainStatus(porcelain);

    rmSync(bundleDir, { recursive: true, force: true });
    mkdirSync(resolve(bundleDir, "files"), { recursive: true });
    mkdirSync(resolve(bundleDir, "reports"), { recursive: true });

    // Working-tree `.changeset/*` mutations are disallowed: auto-changesets
    // enter the bundle strictly from `${reportDir}/candidate-changeset.md`.
    /** @type {string[]} */
    let stagedFiles = [];
    /** @type {FileEntry[]} */
    let fileEntries = [];
    for (const relPath of modified) {
        if (!isAllowedStagedPath(relPath, { allowChangeset: false })) {
            throw new Error(
                `Refusing to stage disallowed modified path: ${relPath}`,
            );
        }
        const srcFull = resolve(repoRoot, relPath);
        const maxBytes = relPath.endsWith(".json")
            ? MAX_SPEC_BYTES
            : MAX_TS_BYTES;
        const content = readRegularFileBuffer(srcFull, maxBytes);
        const dstFull = resolve(bundleDir, "files", relPath);
        mkdirSync(dirname(dstFull), { recursive: true });
        writeFileSync(dstFull, content);
        stagedFiles.push(relPath);
        fileEntries.push({ path: relPath, content });
    }

    /** @type {string[]} */
    let stagedDeletions = [];
    for (const relPath of deleted) {
        if (!isAllowedDeletionPath(relPath)) {
            throw new Error(
                `Refusing to stage disallowed deleted path: ${relPath}`,
            );
        }
        stagedDeletions.push(relPath);
    }

    for (const reportName of [
        "openapi-adopt-status.json",
        "openapi-adopt-report.md",
        "sdk-api-compatibility-status.json",
        "sdk-api-compatibility-report.md",
        "sdk-build-report.md",
    ]) {
        const src = resolve(reportDir, reportName);
        try {
            const reportBuf = readRegularFileBuffer(src, 2 * 1024 * 1024);
            writeFileSync(resolve(bundleDir, "reports", reportName), reportBuf);
        } catch (err) {
            if (
                !(
                    err &&
                    typeof err === "object" &&
                    "code" in err &&
                    err.code === "ENOENT"
                )
            ) {
                throw err;
            }
        }
    }

    if (effectiveAdoptFailed) {
        /** @type {Set<string>} */
        const auditedTargets = new Set(
            Array.isArray(adoptStatus.auditedTargets)
                ? adoptStatus.auditedTargets.filter(
                      (t) => t === "trading" || t === "market-data",
                  )
                : [],
        );

        /** @type {string[]} */
        const dropReasons = [];
        /** @type {Set<string>} */
        const targetsToDrop = new Set();

        for (const relPath of [...stagedFiles, ...stagedDeletions]) {
            const target = targetOfGeneratedPath(relPath);
            if (target && !auditedTargets.has(target)) {
                targetsToDrop.add(target);
            }
        }
        if (targetsToDrop.size > 0) {
            dropReasons.push(
                `targets [${[...targetsToDrop].sort().join(", ")}] did not complete AST auditGeneratedTrees`,
            );
        }

        // Defense-in-depth: also verify remaining generated files against the
        // zero-dependency lexical auditor and manifest validator.
        for (const entry of fileEntries) {
            const target = targetOfGeneratedPath(entry.path);
            if (!target || targetsToDrop.has(target)) continue;
            const text = entry.content.toString("utf8");
            try {
                if (entry.path.endsWith(".ts")) {
                    lexicalAuditTypeScript(entry.path, text);
                } else if (entry.path.endsWith("/.openapi-generator/FILES")) {
                    validateGeneratorManifest(entry.path, text);
                }
            } catch (err) {
                targetsToDrop.add(target);
                dropReasons.push(
                    err instanceof Error ? err.message : String(err),
                );
            }
        }

        if (targetsToDrop.size > 0) {
            /** @param {string} relPath */
            const shouldDrop = (relPath) => {
                const target = targetOfGeneratedPath(relPath);
                return target !== null && targetsToDrop.has(target);
            };
            for (const entry of fileEntries) {
                if (shouldDrop(entry.path)) {
                    rmSync(resolve(bundleDir, "files", entry.path), {
                        force: true,
                    });
                }
            }
            stagedFiles = stagedFiles.filter((p) => !shouldDrop(p));
            fileEntries = fileEntries.filter((e) => !shouldDrop(e.path));
            stagedDeletions = stagedDeletions.filter((p) => !shouldDrop(p));

            const adoptReportPath = resolve(
                bundleDir,
                "reports",
                "openapi-adopt-report.md",
            );
            const existingReport = readTextIfExists(adoptReportPath);
            const note = [
                "",
                "### Partial generated TypeScript omitted from staged bundle",
                "",
                `One or more partially generated files under \`src/trading/\` or \`src/market-data/\` were omitted during a failed adopt (${dropReasons.join("; ")}). Unaudited generated TypeScript changes were dropped from the staged bundle while retaining validated candidate spec pins and diagnostic reports for repair.`,
                "",
            ].join("\n");
            writeFileSync(
                adoptReportPath,
                `${existingReport.trimEnd()}${note}`,
                "utf8",
            );
        }
    }

    const baseCommit = runGit(["rev-parse", "HEAD"], { cwd: repoRoot });
    if (!GIT_COMMIT_SHA.test(baseCommit)) {
        throw new Error(
            `Unable to resolve valid 40-hex HEAD commit SHA (got "${baseCommit}").`,
        );
    }

    const hasSourceChanges =
        stagedFiles.length > 0 || stagedDeletions.length > 0;
    const openapiBreaking = Boolean(adoptStatus.breaking);
    const { draft } = computeDraftDecision({
        changed: hasSourceChanges,
        sdkBreaking,
        adoptFailed: effectiveAdoptFailed,
        sdkBuildFailed: effectiveSdkBuildFailed,
        openapiBreaking,
        runtimeChanged,
        unclassifiedRuntimeFiles,
    });
    const allowChangeset = !draft && (semver === "minor" || semver === "patch");

    if (allowChangeset && hasSourceChanges) {
        const candidateText = readTextIfExists(
            resolve(reportDir, "candidate-changeset.md"),
            MAX_CHANGESET_BYTES,
        );
        if (candidateText.length > 0) {
            validateAutoChangeset(candidateText, semver);
            const sourceDigest = computeTreeDigest(
                fileEntries,
                stagedDeletions,
            );
            const { primary, fallback } = computeAutoChangesetPaths(
                sourceDigest,
                baseCommit,
            );
            let changesetPath = primary;
            if (
                existsSync(resolve(repoRoot, primary)) ||
                isTrackedInGitRef(repoRoot, primary, "HEAD")
            ) {
                if (
                    existsSync(resolve(repoRoot, fallback)) ||
                    isTrackedInGitRef(repoRoot, fallback, "HEAD")
                ) {
                    throw new Error(
                        `Refusing to overwrite existing changeset at both ${primary} and ${fallback}.`,
                    );
                }
                changesetPath = fallback;
            }
            const content = Buffer.from(candidateText, "utf8");
            const dstFull = resolve(bundleDir, "files", changesetPath);
            mkdirSync(dirname(dstFull), { recursive: true });
            writeFileSync(dstFull, content);
            stagedFiles.push(changesetPath);
            stagedFiles.sort();
            fileEntries.push({ path: changesetPath, content });
        }
    }

    const finalChanged = stagedFiles.length > 0 || stagedDeletions.length > 0;
    const treeDigest = computeBundleDigest(
        bundleDir,
        fileEntries,
        stagedDeletions,
        { changed: finalChanged, adoptFailed: effectiveAdoptFailed },
    );
    /** @type {BundleManifest} */
    const manifest = {
        schemaVersion: 1,
        baseCommit,
        changed: finalChanged,
        adoptFailed: effectiveAdoptFailed,
        sdkBuildFailed: effectiveSdkBuildFailed,
        openapiBreaking,
        sdkBreaking,
        runtimeChanged,
        unclassifiedRuntimeFiles,
        semver,
        changedApis: Array.isArray(adoptStatus.changedApis)
            ? adoptStatus.changedApis.filter((a) => typeof a === "string")
            : [],
        files: stagedFiles,
        deletions: stagedDeletions,
        treeDigest,
    };
    writeFileSync(
        resolve(bundleDir, "bundle-manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8",
    );
    // Run the exact Job 2 validator before uploading so Job 1 fails fast on any parity gap.
    validateBundle(bundleDir);
    return manifest;
}

/**
 * Validate every staged file and deletion inside `<bundleDir>` before Job 2
 * writes a single byte into the repository worktree.
 *
 * @param {string} bundleDir
 */
export function validateBundle(bundleDir) {
    const rawManifest = readJsonIfExists(
        resolve(bundleDir, "bundle-manifest.json"),
    );
    if (rawManifest?.schemaVersion !== 1) {
        throw new Error(
            "Missing or invalid bundle-manifest.json (expected schemaVersion 1).",
        );
    }
    const manifest = /** @type {BundleManifest} */ (
        /** @type {unknown} */ (rawManifest)
    );
    const {
        baseCommit,
        changed,
        adoptFailed,
        sdkBuildFailed,
        openapiBreaking,
        sdkBreaking,
        runtimeChanged,
        unclassifiedRuntimeFiles,
        semver,
        files,
        deletions,
    } = manifest;

    if (typeof baseCommit !== "string" || !GIT_COMMIT_SHA.test(baseCommit)) {
        throw new Error(
            `bundle-manifest.json must include a valid 40-hex baseCommit (got ${JSON.stringify(baseCommit)}).`,
        );
    }
    if (!Array.isArray(files) || !Array.isArray(deletions)) {
        throw new Error(
            "bundle-manifest.json must include files and deletions arrays.",
        );
    }
    if (changed && files.length === 0 && deletions.length === 0) {
        throw new Error(
            "bundle-manifest.json reports changed=true but contains no staged files or deletions.",
        );
    }

    const { draft, compatIncomplete, unclassifiedRuntime } =
        computeDraftDecision({
            changed,
            sdkBreaking,
            adoptFailed,
            sdkBuildFailed,
            openapiBreaking: Boolean(openapiBreaking),
            runtimeChanged: Boolean(runtimeChanged),
            unclassifiedRuntimeFiles: Array.isArray(unclassifiedRuntimeFiles)
                ? unclassifiedRuntimeFiles
                : [],
        });
    const allowChangeset = !draft && (semver === "minor" || semver === "patch");

    /** @type {FileEntry[]} */
    const fileEntries = [];
    /** @type {FileEntry[]} */
    const nonChangesetEntries = [];
    /** @type {string[]} */
    const changesetPaths = [];

    for (const rawRel of files) {
        const relPath = normalizeRepoPath(rawRel);
        if (!relPath || !isAllowedStagedPath(relPath, { allowChangeset })) {
            throw new Error(
                `Bundle contains disallowed file path "${String(rawRel)}" (allowChangeset=${allowChangeset}).`,
            );
        }
        const fullPath = resolve(bundleDir, "files", relPath);
        const maxBytes = relPath.endsWith(".json")
            ? MAX_SPEC_BYTES
            : relPath.endsWith(".md")
              ? MAX_CHANGESET_BYTES
              : MAX_TS_BYTES;
        const content = readRegularFileBuffer(fullPath, maxBytes);
        const text = content.toString("utf8");

        if (relPath.endsWith(".ts")) {
            lexicalAuditTypeScript(relPath, text);
            nonChangesetEntries.push({ path: relPath, content });
        } else if (relPath.endsWith(".json")) {
            validatePinnedSpecJson(relPath, text);
            nonChangesetEntries.push({ path: relPath, content });
        } else if (isAutoChangesetPath(relPath)) {
            validateAutoChangeset(text, semver);
            changesetPaths.push(relPath);
        } else if (relPath.endsWith("/.openapi-generator/FILES")) {
            validateGeneratorManifest(relPath, text);
            nonChangesetEntries.push({ path: relPath, content });
        }
        fileEntries.push({ path: relPath, content });
    }

    /** @type {string[]} */
    const validatedDeletions = [];
    for (const rawRel of deletions) {
        const relPath = normalizeRepoPath(rawRel);
        if (!relPath || !isAllowedDeletionPath(relPath)) {
            throw new Error(
                `Bundle contains disallowed deletion path "${String(rawRel)}".`,
            );
        }
        validatedDeletions.push(relPath);
    }

    if (changesetPaths.length > 1) {
        throw new Error(
            `Bundle contains multiple auto-changesets (${changesetPaths.join(", ")}); at most one is allowed.`,
        );
    }
    if (changesetPaths.length === 1) {
        const csPath = changesetPaths[0] ?? "";
        const sourceDigest = computeTreeDigest(
            nonChangesetEntries,
            validatedDeletions,
        );
        const { primary, fallback } = computeAutoChangesetPaths(
            sourceDigest,
            baseCommit,
        );
        if (csPath !== primary && csPath !== fallback) {
            throw new Error(
                `Bundle changeset path "${csPath}" does not match expected content-addressed path "${primary}" (or fallback "${fallback}").`,
            );
        }
    }

    const recomputedDigest = computeBundleDigest(
        bundleDir,
        fileEntries,
        validatedDeletions,
        { changed, adoptFailed },
    );
    if (recomputedDigest !== manifest.treeDigest) {
        throw new Error(
            `Bundle treeDigest mismatch: manifest=${String(manifest.treeDigest)} actual=${recomputedDigest}`,
        );
    }

    return {
        manifest,
        draft,
        compatIncomplete,
        unclassifiedRuntime,
        allowChangeset,
        fileEntries,
        deletions: validatedDeletions,
    };
}

/**
 * Fast zero-dependency audit of committed generated TypeScript trees and pinned
 * OpenAPI specs. Designed to run before `npm ci` in CI jobs so tampered trees
 * fail closed in ~300ms before tests or docs builds can import them.
 *
 * @param {string} repoRoot
 * @returns {{ tsFilesChecked: number; specsChecked: number }}
 */
export function auditCommittedTrees(repoRoot) {
    let tsFilesChecked = 0;
    let specsChecked = 0;

    for (const specFile of [
        "tooling/specs/trading-api.json",
        "tooling/specs/market-data-api.json",
    ]) {
        const full = resolve(repoRoot, specFile);
        validatePinnedSpecJson(
            specFile,
            readRegularFileText(full, MAX_SPEC_BYTES),
        );
        specsChecked += 1;
    }

    /**
     * @param {string} dir
     * @param {string} relBase
     */
    const walk = (dir, relBase) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const rel = `${relBase}/${entry.name}`;
            const full = resolve(dir, entry.name);
            if (entry.isSymbolicLink()) {
                throw new Error(`Refusing symlink in generated tree: ${rel}`);
            }
            if (entry.isDirectory()) {
                if (entry.name === ".openapi-generator") continue;
                walk(full, rel);
            } else if (entry.isFile() && entry.name.endsWith(".ts")) {
                if (
                    rel === "src/trading/runtime.ts" ||
                    rel === "src/market-data/runtime.ts"
                ) {
                    continue;
                }
                lexicalAuditTypeScript(
                    rel,
                    readRegularFileText(full, MAX_TS_BYTES),
                );
                tsFilesChecked += 1;
            }
        }
    };

    for (const target of ["trading", "market-data"]) {
        const manifestRel = `src/${target}/.openapi-generator/FILES`;
        const manifestFull = resolve(repoRoot, manifestRel);
        try {
            validateGeneratorManifest(
                manifestRel,
                readRegularFileText(manifestFull, MAX_TS_BYTES),
            );
        } catch (err) {
            if (
                !(
                    err &&
                    typeof err === "object" &&
                    "code" in err &&
                    err.code === "ENOENT"
                )
            ) {
                throw err;
            }
        }
        walk(resolve(repoRoot, "src", target), `src/${target}`);
    }

    return { tsFilesChecked, specsChecked };
}
