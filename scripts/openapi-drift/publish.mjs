import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
    isAllowedDeletionPath,
    isAllowedStagedPath,
    isAutoChangesetPath,
    isTrackedInGitRef,
    readTextIfExists,
    runGit,
    tryRunGit,
    validateBundle,
} from "./bundle.mjs";
import {
    ADOPT_BRANCH,
    BASE_BRANCH,
    BOT_EMAIL,
    BOT_NAME,
    GIT_COMMIT_SHA,
    MAX_PR_BODY_CHARS,
    REQUEST_TIMEOUT_MS,
    SAFE_PATH_SEGMENT,
    TRIAGE_LABELS,
    UNSAFE_CONTROL_OR_BIDI,
} from "./constants.mjs";

/**
 * @param {unknown} repository
 * @returns {{ owner: string; repo: string }}
 */
function parseRepository(repository) {
    if (typeof repository !== "string") {
        throw new Error(
            "Missing GitHub repository identifier (expected owner/repo).",
        );
    }
    const parts = repository.trim().split("/");
    if (
        parts.length !== 2 ||
        !SAFE_PATH_SEGMENT.test(parts[0] ?? "") ||
        !SAFE_PATH_SEGMENT.test(parts[1] ?? "")
    ) {
        throw new Error(
            `Invalid GitHub repository identifier "${repository}" (expected owner/repo).`,
        );
    }
    return { owner: parts[0] ?? "", repo: parts[1] ?? "" };
}

/**
 * @param {string} text
 * @returns {string}
 */
function sanitizePrMarkdown(text) {
    return String(text ?? "")
        .replace(UNSAFE_CONTROL_OR_BIDI, "")
        .replace(/(^|[^A-Za-z0-9_])@([A-Za-z0-9-]+)/g, "$1@\\$2");
}

/**
 * @param {unknown} body
 * @returns {string | null}
 */
export function extractTreeDigestMarker(body) {
    if (typeof body !== "string") return null;
    const match = /<!--\s*openapi-adopt-tree:([0-9a-f]{64})\s*-->/.exec(body);
    return match ? (match[1] ?? null) : null;
}

/**
 * @param {{ adoptFailed: boolean; sdkBuildFailed?: boolean; draft: boolean }} opts
 * @returns {string}
 */
export function formatPrTitle({ adoptFailed, sdkBuildFailed = false, draft }) {
    if (adoptFailed || sdkBuildFailed) {
        return "chore(openapi): adopt upstream OpenAPI specs (broken: needs repair)";
    }
    if (draft) {
        return "chore(openapi): adopt upstream OpenAPI specs (draft: needs review)";
    }
    return "chore(openapi): adopt upstream OpenAPI specs";
}

/**
 * @param {{
 *   changed: boolean;
 *   sdkBreaking: boolean | null;
 *   openapiBreaking: boolean;
 *   adoptFailed: boolean;
 *   sdkBuildFailed: boolean;
 *   compatIncomplete: boolean;
 *   unclassifiedRuntime?: boolean;
 *   draft: boolean;
 *   semver: string;
 *   hasChangeset: boolean;
 *   changesetPath?: string | null;
 *   sdkBuildReport?: string;
 *   adoptReport?: string;
 *   sdkCompatReport?: string;
 *   treeDigest: string;
 *   runUrl?: string;
 * }} opts
 * @returns {string}
 */
export function buildPrBody({
    changed,
    sdkBreaking,
    openapiBreaking,
    adoptFailed,
    compatIncomplete,
    unclassifiedRuntime = false,
    draft,
    semver,
    hasChangeset,
    changesetPath,
    sdkBuildReport,
    adoptReport,
    sdkCompatReport,
    treeDigest,
    runUrl,
}) {
    /** @type {string[]} */
    const lines = [];
    if (sdkBreaking === true) {
        lines.push(
            "Automated OpenAPI adopt with **breaking TypeScript SDK compatibility changes**.",
        );
    } else if (sdkBreaking === false) {
        lines.push(
            "Automated OpenAPI adopt with no breaking TypeScript SDK compatibility changes.",
        );
    } else if (compatIncomplete) {
        lines.push(
            "Automated OpenAPI adopt; TypeScript SDK compatibility classification **did not complete**.",
        );
    } else {
        lines.push(
            "Automated OpenAPI adopt with no spec or generated TypeScript changes to classify.",
        );
    }
    lines.push("");

    if (openapiBreaking) {
        lines.push(
            "The upstream OpenAPI classifier also found contract changes; they are included below as diagnostic context.",
            "",
        );
    }

    if (unclassifiedRuntime) {
        lines.push(
            "> [!WARNING]",
            "> Shipped runtime JavaScript changed in files with unclassified runtime diffs. Held as a **draft** for manual review without an auto-changeset.",
            "",
        );
    }

    if (adoptFailed) {
        lines.push(
            "> [!WARNING]",
            "> OpenAPI regeneration failed during adopt (overlay drift, custom contract failure, or generator error).",
            changed
                ? "> Candidate pins and any audited generated output have been retained on this branch for repair."
                : "> No spec pins or generated files passed validation; this empty-commit draft PR surfaces the failure report for triage.",
            "",
        );
    }

    const displayChangeset =
        changesetPath || ".changeset/openapi-adopt-<digest>.md";
    if (hasChangeset) {
        lines.push(
            `Included \`${displayChangeset}\` (\`${semver}\`). Merging this PR will propose a release through \`.github/workflows/release.yaml\`.`,
            "",
        );
    } else if (!draft && changed && semver === "none") {
        lines.push(
            "No auto-changeset was generated because shipped runtime JS and public TypeScript declarations did not change (pin or documentation catch-up only).",
            "",
        );
    } else if (draft) {
        lines.push(
            "No auto-changeset was generated because this PR is a **draft**. Add a changeset after reviewing or wiring any breaking or build changes.",
            "",
        );
    }

    if (sdkBuildReport) {
        lines.push(sanitizePrMarkdown(sdkBuildReport.trim()), "");
    }

    if (draft) {
        lines.push(
            "Opened as a **draft**. Review the reports and generated diff carefully. Clicking **Ready for review** automatically triggers `CI` (`ready_for_review`), or you can dispatch `CI` manually via **Actions -> CI -> Run workflow** (branch `bot/openapi-adopt`).",
            "",
        );
    } else {
        lines.push(
            "Because this PR was created with `GITHUB_TOKEN`, CI does not trigger automatically on push. A maintainer must trigger CI via **Actions -> CI -> Run workflow** (branch `bot/openapi-adopt`) or by closing and reopening this PR, then complete CODEOWNERS review before merging.",
            "",
        );
    }

    if (runUrl) {
        lines.push(`Workflow run: ${runUrl}`, "");
    }

    if (sdkCompatReport) {
        lines.push(sanitizePrMarkdown(sdkCompatReport.trim()), "");
    }
    if (adoptReport) {
        lines.push(sanitizePrMarkdown(adoptReport.trim()), "");
    }

    let body = lines.join("\n").trimEnd();
    const marker = `\n\n<!-- openapi-adopt-tree:${treeDigest} -->\n`;
    const budget = MAX_PR_BODY_CHARS - marker.length - 80;
    if (body.length > budget) {
        body = `${body.slice(0, budget)}\n\n_(Report truncated; see the workflow run for full details.)_`;
    }
    return `${body}${marker}`;
}

/**
 * Inspect commits on an existing `bot/openapi-adopt` branch and return true if
 * any commit was authored/committed by a human or modified files outside the
 * bot allowlist. Protects maintainer repair commits from Monday force-pushes.
 *
 * @param {readonly string[]} commitLines
 * @param {readonly string[]} touchedFiles
 * @returns {boolean}
 */
export function hasHumanCommitsOnBranch(commitLines, touchedFiles) {
    for (const line of commitLines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [authorEmail, committerEmail] = trimmed.split("|");
        if (authorEmail !== BOT_EMAIL || committerEmail !== BOT_EMAIL) {
            return true;
        }
    }
    for (const file of touchedFiles) {
        const trimmed = file.trim();
        if (!trimmed) continue;
        if (!isAllowedStagedPath(trimmed, { allowChangeset: true })) {
            return true;
        }
    }
    return false;
}

/**
 * Detect a pure, conflict-free merge commit that only brings in commits from
 * `HEAD` (`master`), such as clicking GitHub's "Update branch" button. Any
 * conflict resolution or manual edit produces a different tree SHA than
 * `git merge-tree --write-tree` and remains protected as a human commit.
 *
 * @param {string} repoRoot
 * @param {string} commitSha
 * @param {readonly string[]} parents
 * @returns {boolean}
 */
function isCleanMasterSyncMerge(repoRoot, commitSha, parents) {
    if (parents.length !== 2) return false;
    const p1 = parents[0] ?? "";
    const p2 = parents[1] ?? "";
    if (!GIT_COMMIT_SHA.test(p1) || !GIT_COMMIT_SHA.test(p2)) return false;

    const p1InMaster = tryRunGit(["merge-base", "--is-ancestor", p1, "HEAD"], {
        cwd: repoRoot,
    }).ok;
    const p2InMaster = tryRunGit(["merge-base", "--is-ancestor", p2, "HEAD"], {
        cwd: repoRoot,
    }).ok;
    if (!p1InMaster && !p2InMaster) return false;

    const mergeTree = tryRunGit(["merge-tree", "--write-tree", p1, p2], {
        cwd: repoRoot,
    });
    if (!mergeTree.ok) return false;
    const expectedTree = (mergeTree.stdout.split("\n")[0] ?? "").trim();
    if (!GIT_COMMIT_SHA.test(expectedTree)) return false;

    const actualTree = tryRunGit(["rev-parse", `${commitSha}^{tree}`], {
        cwd: repoRoot,
    });
    return actualTree.ok && actualTree.stdout === expectedTree;
}

/**
 * Collect `authorEmail|committerEmail` lines for `HEAD..<remoteRef>`, excluding
 * pure conflict-free `master`-sync merge commits.
 *
 * @param {string} repoRoot
 * @param {string} remoteRef
 * @returns {string[]}
 */
function collectBranchCommitLines(repoRoot, remoteRef) {
    const rawLines = runGit(
        ["log", "--format=%H|%P|%ae|%ce", `HEAD..${remoteRef}`],
        { cwd: repoRoot },
    )
        .split("\n")
        .filter(Boolean);

    /** @type {string[]} */
    const commitLines = [];
    for (const line of rawLines) {
        const [sha = "", parentsStr = "", authorEmail = "", committerEmail = ""] =
            line.split("|");
        const parents = parentsStr.split(" ").filter(Boolean);
        const isBotCommit =
            authorEmail === BOT_EMAIL && committerEmail === BOT_EMAIL;
        if (
            !isBotCommit &&
            GIT_COMMIT_SHA.test(sha) &&
            isCleanMasterSyncMerge(repoRoot, sha, parents)
        ) {
            continue;
        }
        commitLines.push(`${authorEmail}|${committerEmail}`);
    }
    return commitLines;
}

/**
 * Check whether any staged spec file differs from `<remoteRef>` without
 * mutating the working tree.
 *
 * @param {string} repoRoot
 * @param {string} remoteRef
 * @param {readonly { path: string; content: Buffer }[]} fileEntries
 * @returns {boolean}
 */
function candidateDiffersFromRemote(repoRoot, remoteRef, fileEntries) {
    for (const entry of fileEntries) {
        if (!entry.path.startsWith("tooling/specs/")) continue;
        const remoteFile = tryRunGit(["show", `${remoteRef}:${entry.path}`], {
            cwd: repoRoot,
            trim: false,
        });
        if (!remoteFile.ok) return true;
        if (remoteFile.stdout !== entry.content.toString("utf8")) {
            return true;
        }
    }
    return false;
}

/**
 * Fail visibly whenever adopt, SDK build, or compatibility classification
 * failed, even on paths that preserve a branch or skip PR creation.
 *
 * @param {{ adoptFailed: boolean; sdkBuildFailed: boolean; compatIncomplete: boolean }} flags
 * @param {string} context
 */
function throwIfVerificationFailed(
    { adoptFailed, sdkBuildFailed, compatIncomplete },
    context,
) {
    if (adoptFailed || sdkBuildFailed) {
        throw new Error(`Adopt or SDK build failed; ${context}`);
    }
    if (compatIncomplete) {
        throw new Error(
            `SDK compatibility classification did not complete; ${context}`,
        );
    }
}

/**
 * @param {string} token
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
function githubHeaders(token, extra = {}) {
    return {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "@alpacahq/alpaca-trade-api-openapi-drift",
        "X-GitHub-Api-Version": "2022-11-28",
        ...extra,
    };
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {string} token
 * @param {{ method?: string; body?: unknown; allowStatuses?: number[] }} [opts]
 * @returns {Promise<{ status: number; ok: boolean; json: any; text: string }>}
 */
async function githubRequest(
    fetchImpl,
    url,
    token,
    { method = "GET", body, allowStatuses = [] } = {},
) {
    /** @type {RequestInit} */
    const init = {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: githubHeaders(
            token,
            body !== undefined ? { "Content-Type": "application/json" } : {},
        ),
    };
    if (body !== undefined) {
        init.body = JSON.stringify(body);
    }
    const res = await fetchImpl(url, init);
    const text = await res.text();
    /** @type {any} */
    let json = null;
    if (text.length > 0) {
        try {
            json = JSON.parse(text);
        } catch {
            json = null;
        }
    }
    if (!res.ok && !allowStatuses.includes(res.status)) {
        throw new Error(
            `GitHub API ${method} ${url} failed (${res.status}): ${text.slice(0, 500)}`,
        );
    }
    return { status: res.status, ok: res.ok, json, text };
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} token
 * @param {string} nodeId
 * @param {boolean} wantDraft
 * @returns {Promise<void>}
 */
async function setPrDraftState(fetchImpl, token, nodeId, wantDraft) {
    const mutation = wantDraft
        ? `mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`
        : `mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`;
    const res = await githubRequest(
        fetchImpl,
        "https://api.github.com/graphql",
        token,
        {
            method: "POST",
            body: { query: mutation, variables: { id: nodeId } },
        },
    );
    if (Array.isArray(res.json?.errors) && res.json.errors.length > 0) {
        throw new Error(
            `GraphQL draft toggle failed: ${JSON.stringify(res.json.errors)}`,
        );
    }
}

/**
 * @param {{ adoptFailed: boolean; sdkBreaking: boolean | null; sdkBuildFailed: boolean }} flags
 * @returns {{ desired: string[]; remove: string[] }}
 */
function computeDesiredTriageLabels({
    adoptFailed,
    sdkBreaking,
    sdkBuildFailed,
}) {
    const desired = ["openapi-drift", "openapi-adopt"];
    /** @type {string[]} */
    const remove = [];
    if (adoptFailed) desired.push("openapi-adopt-failed");
    else remove.push("openapi-adopt-failed");

    if (sdkBreaking === true) desired.push("breaking");
    else remove.push("breaking");

    if (sdkBuildFailed) desired.push("sdk-build-failure");
    else remove.push("sdk-build-failure");

    return { desired, remove };
}

/**
 * @param {unknown} prLabels
 * @param {readonly string[]} desired
 * @param {readonly string[]} remove
 * @returns {boolean}
 */
function prLabelsAlreadyMatch(prLabels, desired, remove) {
    if (!Array.isArray(prLabels)) return false;
    const present = new Set(
        prLabels
            .map((lbl) =>
                typeof lbl === "string"
                    ? lbl
                    : lbl && typeof lbl === "object" && "name" in lbl
                      ? lbl.name
                      : undefined,
            )
            .filter((name) => typeof name === "string"),
    );
    return (
        desired.every((name) => present.has(name)) &&
        remove.every((name) => !present.has(name))
    );
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} repoApiBase
 * @param {string} token
 * @param {number} prNumber
 * @param {{ adoptFailed: boolean; sdkBreaking: boolean | null; sdkBuildFailed: boolean }} triageFlags
 * @returns {Promise<void>}
 */
async function reconcileLabels(
    fetchImpl,
    repoApiBase,
    token,
    prNumber,
    triageFlags,
) {
    for (const label of TRIAGE_LABELS) {
        await githubRequest(fetchImpl, `${repoApiBase}/labels`, token, {
            method: "POST",
            body: label,
            allowStatuses: [422],
        });
    }

    const { desired, remove } = computeDesiredTriageLabels(triageFlags);

    await githubRequest(
        fetchImpl,
        `${repoApiBase}/issues/${prNumber}/labels`,
        token,
        {
            method: "POST",
            body: { labels: desired },
        },
    );

    for (const name of remove) {
        await githubRequest(
            fetchImpl,
            `${repoApiBase}/issues/${prNumber}/labels/${encodeURIComponent(name)}`,
            token,
            {
                method: "DELETE",
                allowStatuses: [404],
            },
        );
    }
}

/**
 * Job 2 subcommand: validate artifact, protect human commits, avoid churn on
 * unchanged trees or closed snapshots, push `bot/openapi-adopt`, and reconcile
 * the single rolling PR.
 *
 * @param {{
 *   repoRoot: string;
 *   bundleDir: string;
 *   repository?: string;
 *   githubToken?: string;
 *   eventName?: string;
 *   runUrl?: string;
 *   forceResetBranch?: boolean;
 *   fetchImpl?: typeof fetch;
 *   logger?: (msg: string) => void;
 * }} opts
 */
export async function publishPr({
    repoRoot,
    bundleDir,
    repository,
    githubToken,
    eventName = "workflow_dispatch",
    runUrl = "",
    forceResetBranch = false,
    fetchImpl = fetch,
    logger = console.log,
}) {
    const { owner, repo } = parseRepository(repository);
    if (typeof githubToken !== "string" || githubToken.trim().length === 0) {
        throw new Error("Missing GH_TOKEN for publish-pr.");
    }

    const validated = validateBundle(bundleDir);
    const {
        manifest,
        draft,
        compatIncomplete,
        unclassifiedRuntime,
        fileEntries,
        deletions,
    } = validated;

    const verificationFlags = {
        adoptFailed: manifest.adoptFailed,
        sdkBuildFailed: manifest.sdkBuildFailed,
        compatIncomplete,
    };
    const isEmptyFailedAdopt = !manifest.changed && manifest.adoptFailed;
    const isCleanNoop = !manifest.changed && !manifest.adoptFailed;

    const currentHead = runGit(["rev-parse", "HEAD"], { cwd: repoRoot });
    if (currentHead !== manifest.baseCommit) {
        const msg = `Publication base mismatch: bundle was verified against ${manifest.baseCommit}, but ${BASE_BRANCH} HEAD is now ${currentHead}. Re-run Actions -> OpenAPI Drift -> Run workflow (or \`gh workflow run openapi-drift.yaml\`) against current ${BASE_BRANCH}.`;
        logger(`::error::${msg}`);
        throw new Error(msg);
    }

    const changesetEntry =
        fileEntries.find((f) => isAutoChangesetPath(f.path)) ?? null;
    if (changesetEntry && isTrackedInGitRef(repoRoot, changesetEntry.path)) {
        throw new Error(
            `Refusing to overwrite existing changeset tracked in ${BASE_BRANCH}: ${changesetEntry.path}`,
        );
    }

    const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

    const openPrRes = await githubRequest(
        fetchImpl,
        `${repoApiBase}/pulls?state=open&head=${encodeURIComponent(`${owner}:${ADOPT_BRANCH}`)}&base=${encodeURIComponent(BASE_BRANCH)}&per_page=10`,
        githubToken,
    );
    /** @type {any} */
    let openPr = Array.isArray(openPrRes.json)
        ? (openPrRes.json[0] ?? null)
        : null;
    /** @type {boolean | null} */
    let currentDraft = openPr ? Boolean(openPr.draft) : null;

    if (isCleanNoop && !openPr) {
        throwIfVerificationFailed(
            verificationFlags,
            "no OpenAPI changes were staged to publish.",
        );
        logger("No OpenAPI changes to publish.");
        return { action: "noop" };
    }

    // 1. Inspect remote bot/openapi-adopt ref upfront so pushes use an explicit
    //    --force-with-lease tied to the exact commit we audited for human edits.
    const lsRemoteOut = runGit(
        ["ls-remote", "--heads", "origin", `refs/heads/${ADOPT_BRANCH}`],
        { cwd: repoRoot, token: githubToken },
    );
    const lsRemoteLine = lsRemoteOut
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.endsWith(`\trefs/heads/${ADOPT_BRANCH}`));
    let inspectedRemoteSha = "";
    if (lsRemoteLine) {
        const remoteSha = lsRemoteLine.split(/\s+/)[0] ?? "";
        if (!GIT_COMMIT_SHA.test(remoteSha)) {
            throw new Error(
                `Unexpected remote SHA from ls-remote for ${ADOPT_BRANCH}: ${remoteSha}`,
            );
        }
        runGit(
            [
                "fetch",
                "origin",
                `refs/heads/${ADOPT_BRANCH}:refs/remotes/origin/${ADOPT_BRANCH}`,
            ],
            { cwd: repoRoot, token: githubToken },
        );
        inspectedRemoteSha = runGit(["rev-parse", `origin/${ADOPT_BRANCH}`], {
            cwd: repoRoot,
        });
    }

    if (openPr && !inspectedRemoteSha) {
        throw new Error(
            `Open PR #${openPr.number} exists for ${ADOPT_BRANCH}, but remote branch refs/heads/${ADOPT_BRANCH} was not found on origin.`,
        );
    }

    /** @type {any[] | null} */
    let cachedClosedPrs = null;
    const fetchClosedPrs = async () => {
        if (cachedClosedPrs !== null) return cachedClosedPrs;
        const closedRes = await githubRequest(
            fetchImpl,
            `${repoApiBase}/pulls?state=closed&head=${encodeURIComponent(`${owner}:${ADOPT_BRANCH}`)}&base=${encodeURIComponent(BASE_BRANCH)}&sort=updated&direction=desc&per_page=30`,
            githubToken,
        );
        const rawList = Array.isArray(closedRes.json) ? closedRes.json : [];
        // Sort by `closed_at` descending rather than GitHub's `updated_at` order so a
        // later comment on an older merged PR cannot mask a newer closed unmerged PR.
        cachedClosedPrs = [...rawList].sort((a, b) => {
            const aTime = Date.parse(String(a?.closed_at ?? ""));
            const bTime = Date.parse(String(b?.closed_at ?? ""));
            const aNum = Number.isFinite(aTime) ? aTime : -1;
            const bNum = Number.isFinite(bTime) ? bTime : -1;
            return bNum - aNum;
        });
        return cachedClosedPrs;
    };

    let remoteHasHumanCommits = false;
    let remoteHasChanges = false;
    if (inspectedRemoteSha) {
        const commitLines = collectBranchCommitLines(
            repoRoot,
            `origin/${ADOPT_BRANCH}`,
        );
        const touchedFiles = runGit(
            ["diff", "--name-only", `HEAD...origin/${ADOPT_BRANCH}`],
            { cwd: repoRoot },
        )
            .split("\n")
            .filter(Boolean);
        remoteHasChanges = touchedFiles.length > 0;
        remoteHasHumanCommits = hasHumanCommitsOnBranch(
            commitLines,
            touchedFiles,
        );
    }

    // Auto-close a stale untouched bot PR when upstream specs cleanly match master again.
    if (isCleanNoop && openPr) {
        throwIfVerificationFailed(
            verificationFlags,
            `preserving open PR #${openPr.number} untouched.`,
        );
        if (remoteHasHumanCommits) {
            logger(
                `::warning::Open PR #${openPr.number} on ${ADOPT_BRANCH} contains maintainer commits; leaving open on clean recovery run even though upstream specs now match ${BASE_BRANCH}.`,
            );
            return {
                action: "skipped-human-commits",
                prNumber: openPr.number,
            };
        }
        // Delete the remote branch with --force-with-lease FIRST so a concurrent
        // maintainer push arriving after fetch aborts atomically before we post
        // a closing comment or mark the PR closed via the GitHub API.
        runGit(
            [
                "push",
                "origin",
                `:refs/heads/${ADOPT_BRANCH}`,
                `--force-with-lease=refs/heads/${ADOPT_BRANCH}:${inspectedRemoteSha}`,
            ],
            { cwd: repoRoot, token: githubToken },
        );
        await githubRequest(
            fetchImpl,
            `${repoApiBase}/issues/${openPr.number}/comments`,
            githubToken,
            {
                method: "POST",
                body: {
                    body: `Closing this automated PR because upstream OpenAPI specs now match \`${BASE_BRANCH}\` with zero drift.`,
                },
            },
        );
        await githubRequest(
            fetchImpl,
            `${repoApiBase}/pulls/${openPr.number}`,
            githubToken,
            {
                method: "PATCH",
                body: { state: "closed" },
            },
        );
        logger(
            `Closed stale bot PR #${openPr.number} and deleted ${ADOPT_BRANCH} after clean recovery.`,
        );
        return {
            action: "closed-stale-pr",
            prNumber: openPr.number,
        };
    }

    const remoteTree = inspectedRemoteSha
        ? runGit(["rev-parse", `origin/${ADOPT_BRANCH}^{tree}`], {
              cwd: repoRoot,
          })
        : null;

    // Never demote or overwrite an open PR with real file changes or human commits
    // on a pre-write failure (changed === false, adoptFailed === true). Use 3-dot
    // merge-base diff (`remoteHasChanges`) rather than `remoteTree !== headTree` so
    // an existing `--allow-empty` diagnostic PR is still recognized after `master` advances.
    if (
        isEmptyFailedAdopt &&
        openPr &&
        (remoteHasHumanCommits || remoteHasChanges)
    ) {
        throw new Error(
            `Adopt failed with no staged changes; preserving open PR #${openPr.number} untouched.`,
        );
    }

    if (inspectedRemoteSha && remoteHasHumanCommits) {
        if (openPr) {
            const candidateChanged =
                extractTreeDigestMarker(openPr.body) !== manifest.treeDigest ||
                candidateDiffersFromRemote(
                    repoRoot,
                    `origin/${ADOPT_BRANCH}`,
                    fileEntries,
                );
            if (candidateChanged) {
                logger(
                    `::warning::Open PR #${openPr.number} on ${ADOPT_BRANCH} contains maintainer commits; skipping automated force-push even though new upstream drift (${manifest.treeDigest.slice(0, 12)}) differs from the open PR.`,
                );
            } else {
                logger(
                    `::warning::Open PR #${openPr.number} on ${ADOPT_BRANCH} contains maintainer commits; skipping automated force-push.`,
                );
            }
            throwIfVerificationFailed(
                verificationFlags,
                `preserving open PR #${openPr.number} with maintainer commits untouched.`,
            );
            return {
                action: "skipped-human-commits",
                prNumber: openPr.number,
            };
        }
        const closedPrs = await fetchClosedPrs();
        const matchingClosedPr = closedPrs.find(
            (pr) => pr?.head?.sha === inspectedRemoteSha,
        );
        if (matchingClosedPr) {
            logger(
                `Remote branch ${ADOPT_BRANCH} (${inspectedRemoteSha.slice(0, 12)}) is an orphaned branch from closed PR #${matchingClosedPr.number}; recycling branch via --force-with-lease.`,
            );
        } else if (forceResetBranch) {
            logger(
                `Remote branch ${ADOPT_BRANCH} (${inspectedRemoteSha.slice(0, 12)}) contains unmatched commits; force_reset_branch=true enabled, recycling branch via --force-with-lease.`,
            );
        } else {
            const msg = `Remote branch ${ADOPT_BRANCH} contains maintainer commits with no closed PR matching ${inspectedRemoteSha.slice(0, 12)}; skipping automated force-push. Re-run workflow_dispatch with force_reset_branch=true to recycle the branch.`;
            logger(`::warning::${msg}`);
            if (eventName === "workflow_dispatch" || isEmptyFailedAdopt) {
                throw new Error(msg);
            }
            throwIfVerificationFailed(verificationFlags, msg);
            return { action: "skipped-human-commits" };
        }
    }

    if (!openPr && eventName === "schedule") {
        // 2. Closed-PR circuit breaker on scheduled runs.
        const closedPrs = await fetchClosedPrs();
        const latestClosed = closedPrs[0] ?? null;
        if (
            latestClosed &&
            latestClosed.merged_at === null &&
            extractTreeDigestMarker(latestClosed.body) === manifest.treeDigest
        ) {
            logger(
                `Candidate tree matches most recently closed unmerged PR #${latestClosed.number}; skipping duplicate scheduled PR.`,
            );
            if (isEmptyFailedAdopt) {
                throw new Error(
                    `Adopt failed with no staged changes; matches closed PR #${latestClosed.number}, skipping duplicate scheduled PR.`,
                );
            }
            throwIfVerificationFailed(
                verificationFlags,
                `matches closed PR #${latestClosed.number}, skipping duplicate scheduled PR.`,
            );
            return {
                action: "skipped-closed-snapshot",
                prNumber: latestClosed.number,
            };
        }
    }

    // 3. Apply candidate files & deletions onto bot/openapi-adopt (or create an
    //    --allow-empty commit when surfacing a pre-write failure with no open PR).
    runGit(["config", "user.name", BOT_NAME], { cwd: repoRoot });
    runGit(["config", "user.email", BOT_EMAIL], { cwd: repoRoot });

    let pushed = false;
    runGit(["checkout", "-B", ADOPT_BRANCH], { cwd: repoRoot });

    if (isEmptyFailedAdopt) {
        if (openPr && !remoteHasChanges) {
            logger(
                `Empty-commit failure PR #${openPr.number} already has zero file diff against ${BASE_BRANCH}; skipping redundant force-push.`,
            );
        } else {
            runGit(
                [
                    "commit",
                    "--allow-empty",
                    "--no-gpg-sign",
                    "-m",
                    "chore(openapi): record failed OpenAPI adopt",
                ],
                { cwd: repoRoot },
            );
            runGit(
                [
                    "push",
                    "origin",
                    `HEAD:refs/heads/${ADOPT_BRANCH}`,
                    `--force-with-lease=refs/heads/${ADOPT_BRANCH}:${inspectedRemoteSha}`,
                ],
                {
                    cwd: repoRoot,
                    token: githubToken,
                },
            );
            pushed = true;
        }
    } else {
        for (const relPath of deletions) {
            const dst = resolve(repoRoot, relPath);
            rmSync(dst, { force: true });
        }
        for (const { path: relPath, content } of fileEntries) {
            const dst = resolve(repoRoot, relPath);
            mkdirSync(dirname(dst), { recursive: true });
            writeFileSync(dst, content);
        }

        const pathsToStage = [...fileEntries.map((f) => f.path), ...deletions];
        if (pathsToStage.length > 0) {
            runGit(["add", "-A", "--", ...pathsToStage], { cwd: repoRoot });
        }

        const cachedNames = runGit(["diff", "--cached", "--name-only"], {
            cwd: repoRoot,
        })
            .split("\n")
            .filter(Boolean);
        if (cachedNames.length === 0) {
            throw new Error(
                "Manifest reported changes, but no staged diff remained to commit.",
            );
        }
        for (const stagedPath of cachedNames) {
            if (
                !isAllowedStagedPath(stagedPath, {
                    allowChangeset: validated.allowChangeset,
                }) &&
                !isAllowedDeletionPath(stagedPath)
            ) {
                throw new Error(
                    `Refusing commit containing disallowed staged path: ${stagedPath}`,
                );
            }
        }

        const candidateTree = runGit(["write-tree"], { cwd: repoRoot });
        if (openPr && remoteTree && candidateTree === remoteTree) {
            logger(
                `PR #${openPr.number} already has identical tree ${candidateTree}; skipping force-push to preserve CI status and reviews.`,
            );
        } else {
            // Convert an existing Ready PR to Draft BEFORE pushing a failing or
            // breaking candidate so a broken commit can never sit on a Ready PR.
            if (openPr && draft && !currentDraft) {
                if (
                    typeof openPr.node_id !== "string" ||
                    openPr.node_id.length === 0
                ) {
                    throw new Error(
                        `Cannot demote Ready PR #${openPr.number} to Draft before push: missing node_id.`,
                    );
                }
                await setPrDraftState(
                    fetchImpl,
                    githubToken,
                    openPr.node_id,
                    true,
                );
                currentDraft = true;
                openPr = { ...openPr, draft: true };
            }
            runGit(
                [
                    "commit",
                    "--no-gpg-sign",
                    "-m",
                    "chore(openapi): adopt upstream OpenAPI specs",
                ],
                { cwd: repoRoot },
            );
            runGit(
                [
                    "push",
                    "origin",
                    `HEAD:refs/heads/${ADOPT_BRANCH}`,
                    `--force-with-lease=refs/heads/${ADOPT_BRANCH}:${inspectedRemoteSha}`,
                ],
                {
                    cwd: repoRoot,
                    token: githubToken,
                },
            );
            pushed = true;
        }
    }

    // 4. Create or update the single rolling PR.
    const reportsDir = resolve(bundleDir, "reports");
    const hasChangeset = changesetEntry !== null;
    const title = formatPrTitle({
        adoptFailed: manifest.adoptFailed,
        sdkBuildFailed: manifest.sdkBuildFailed,
        draft,
    });
    const body = buildPrBody({
        changed: manifest.changed,
        sdkBreaking: manifest.sdkBreaking,
        openapiBreaking: manifest.openapiBreaking,
        adoptFailed: manifest.adoptFailed,
        sdkBuildFailed: manifest.sdkBuildFailed,
        compatIncomplete,
        unclassifiedRuntime,
        draft,
        semver: manifest.semver,
        hasChangeset,
        changesetPath: changesetEntry?.path ?? null,
        sdkBuildReport: readTextIfExists(
            resolve(reportsDir, "sdk-build-report.md"),
        ),
        adoptReport: readTextIfExists(
            resolve(reportsDir, "openapi-adopt-report.md"),
        ),
        sdkCompatReport: readTextIfExists(
            resolve(reportsDir, "sdk-api-compatibility-report.md"),
        ),
        treeDigest: manifest.treeDigest,
        runUrl,
    });

    const triageFlags = {
        adoptFailed: manifest.adoptFailed,
        sdkBreaking: manifest.sdkBreaking,
        sdkBuildFailed: manifest.sdkBuildFailed,
    };
    const { desired: desiredLabels, remove: removeLabels } =
        computeDesiredTriageLabels(triageFlags);

    if (
        openPr &&
        !pushed &&
        eventName === "schedule" &&
        openPr.title === title &&
        currentDraft === draft &&
        extractTreeDigestMarker(openPr.body) === manifest.treeDigest &&
        prLabelsAlreadyMatch(openPr.labels, desiredLabels, removeLabels)
    ) {
        logger(
            `Open PR #${openPr.number} already matches scheduled snapshot (${manifest.treeDigest}); skipping redundant PR body and label updates.`,
        );
        throwIfVerificationFailed(
            verificationFlags,
            `PR #${openPr.number} holds the result for review.`,
        );
        return {
            action: "noop-unchanged-pr",
            prNumber: openPr.number,
            draft,
        };
    }

    if (openPr) {
        if (draft && !currentDraft) {
            if (
                typeof openPr.node_id !== "string" ||
                openPr.node_id.length === 0
            ) {
                throw new Error(
                    `Cannot demote Ready PR #${openPr.number} to Draft: missing node_id.`,
                );
            }
            await setPrDraftState(fetchImpl, githubToken, openPr.node_id, true);
            currentDraft = true;
            openPr = { ...openPr, draft: true };
        }
        if (pushed || openPr.title !== title || openPr.body !== body) {
            const updated = await githubRequest(
                fetchImpl,
                `${repoApiBase}/pulls/${openPr.number}`,
                githubToken,
                {
                    method: "PATCH",
                    body: { title, body },
                },
            );
            if (updated.json) {
                openPr = {
                    ...openPr,
                    ...updated.json,
                    draft: currentDraft,
                };
            }
        }
    } else {
        const created = await githubRequest(
            fetchImpl,
            `${repoApiBase}/pulls`,
            githubToken,
            {
                method: "POST",
                body: {
                    title,
                    head: ADOPT_BRANCH,
                    base: BASE_BRANCH,
                    body,
                    draft,
                },
                allowStatuses: [422],
            },
        );
        if (created.status === 422) {
            const retryRes = await githubRequest(
                fetchImpl,
                `${repoApiBase}/pulls?state=open&head=${encodeURIComponent(`${owner}:${ADOPT_BRANCH}`)}&base=${encodeURIComponent(BASE_BRANCH)}&per_page=10`,
                githubToken,
            );
            openPr = Array.isArray(retryRes.json)
                ? (retryRes.json[0] ?? null)
                : null;
            if (!openPr) {
                throw new Error(
                    `Failed to create PR (HTTP 422) and no open PR was found: ${created.text.slice(0, 500)}`,
                );
            }
            currentDraft = Boolean(openPr.draft);
            if (draft && !currentDraft) {
                if (
                    typeof openPr.node_id !== "string" ||
                    openPr.node_id.length === 0
                ) {
                    throw new Error(
                        `Cannot demote Ready PR #${openPr.number} to Draft: missing node_id.`,
                    );
                }
                await setPrDraftState(
                    fetchImpl,
                    githubToken,
                    openPr.node_id,
                    true,
                );
                currentDraft = true;
                openPr = { ...openPr, draft: true };
            }
            const updated = await githubRequest(
                fetchImpl,
                `${repoApiBase}/pulls/${openPr.number}`,
                githubToken,
                {
                    method: "PATCH",
                    body: { title, body },
                },
            );
            if (updated.json) {
                openPr = {
                    ...openPr,
                    ...updated.json,
                    draft: currentDraft,
                };
            }
        } else {
            openPr = created.json;
            currentDraft = Boolean(openPr?.draft);
        }
    }

    if (typeof openPr?.number !== "number") {
        throw new Error(
            "Could not resolve pull request number after create/update.",
        );
    }

    if (currentDraft !== draft) {
        if (typeof openPr.node_id !== "string" || openPr.node_id.length === 0) {
            throw new Error(
                `Cannot update Draft state of PR #${openPr.number} to ${draft}: missing node_id.`,
            );
        }
        await setPrDraftState(fetchImpl, githubToken, openPr.node_id, draft);
        currentDraft = draft;
    }

    await reconcileLabels(
        fetchImpl,
        repoApiBase,
        githubToken,
        openPr.number,
        triageFlags,
    );

    logger(
        `Reconciled PR #${openPr.number} (${draft ? "draft" : "ready"}, pushed=${pushed}).`,
    );

    throwIfVerificationFailed(
        verificationFlags,
        `PR #${openPr.number} holds the result for review.`,
    );

    return {
        action: pushed ? "published" : "updated",
        prNumber: openPr.number,
        draft,
    };
}
