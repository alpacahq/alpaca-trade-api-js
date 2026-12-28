import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { auditCommittedTrees, stageBundle } from "./openapi-drift/bundle.mjs";
import { publishPr } from "./openapi-drift/publish.mjs";

export {
    auditCommittedTrees,
    computeAutoChangesetPaths,
    computeBundleDigest,
    computeDraftDecision,
    computeTreeDigest,
    isAllowedDeletionPath,
    isAllowedStagedPath,
    isAutoChangesetPath,
    stageBundle,
    validateAutoChangeset,
    validateBundle,
} from "./openapi-drift/bundle.mjs";
export {
    ADOPT_BRANCH,
    ALLOWED_ALPACA_HOSTS,
    AUTO_CHANGESET_PATH_PATTERN,
    BASE_BRANCH,
    BOT_EMAIL,
    BOT_NAME,
} from "./openapi-drift/constants.mjs";
export {
    buildPrBody,
    extractTreeDigestMarker,
    formatPrTitle,
    hasHumanCommitsOnBranch,
    publishPr,
} from "./openapi-drift/publish.mjs";
export {
    assertNoDuplicateJsonKeys,
    assertSafeOpenApiSpec,
    SpecSecurityError,
    validatePinnedSpecJson,
} from "./openapi-drift/spec-security.mjs";
export {
    lexicalAuditTypeScript,
    validateGeneratorManifest,
} from "./openapi-drift/ts-lexical-audit.mjs";

async function main() {
    const command = process.argv[2];
    const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

    if (command === "audit-trees") {
        const { tsFilesChecked, specsChecked } = auditCommittedTrees(repoRoot);
        console.log(
            `Zero-dep security audit passed (${tsFilesChecked} generated .ts files, ${specsChecked} pinned specs).`,
        );
        return;
    }

    if (command === "stage-bundle") {
        const reportDir = resolve(
            repoRoot,
            process.env.REPORT_DIR || ".work/adopt",
        );
        const bundleDir = resolve(
            repoRoot,
            process.env.BUNDLE_DIR || ".work/adopt-bundle",
        );
        const manifest = stageBundle({
            repoRoot,
            reportDir,
            bundleDir,
            adoptFailed: process.env.ADOPT_FAILED === "true",
            sdkBuildFailed: process.env.SDK_BUILD_FAILED === "true",
            sdkCompatFailed: process.env.SDK_COMPAT_FAILED === "true",
        });
        console.log(
            `Staged adopt bundle: changed=${manifest.changed} files=${manifest.files.length} deletions=${manifest.deletions.length} semver=${manifest.semver}`,
        );
        return;
    }

    if (command === "publish-pr") {
        const bundleDir = process.env.BUNDLE_DIR;
        if (!bundleDir) {
            throw new Error("Missing BUNDLE_DIR environment variable.");
        }
        await publishPr({
            repoRoot,
            bundleDir: resolve(bundleDir),
            repository: process.env.REPO,
            githubToken: process.env.GH_TOKEN,
            eventName: process.env.GITHUB_EVENT_NAME || "workflow_dispatch",
            runUrl: process.env.RUN_URL || "",
            forceResetBranch: process.env.FORCE_RESET_BRANCH === "true",
        });
        return;
    }

    throw new Error(
        `Unknown command "${String(command ?? "")}". Expected "audit-trees", "stage-bundle", or "publish-pr".`,
    );
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    main().catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
    });
}
