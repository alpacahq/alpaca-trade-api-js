import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SAFE_PATH_SEGMENT_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
const SEMVER_PATTERN =
    /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const ZERO_SHA = "0000000000000000000000000000000000000000";
const SLSA_PROVENANCE_PREDICATE = "https://slsa.dev/provenance/v1";
const DEFAULT_RELEASE_WORKFLOW_PATH = ".github/workflows/release.yaml";
const REQUEST_TIMEOUT_MS = 15_000;
// npm scans newly published versions before making them visible (typically ~5m, up to 15m+).
// Keep combined npm polling within a 20m wall-clock budget inside the 25m reconcile job.
const DEFAULT_NPM_POLL_TIMEOUT_MS = 20 * 60 * 1_000;
const DEFAULT_NPM_PROPAGATION_RETRIES = 80;
const DEFAULT_NPM_PROPAGATION_DELAY_MS = 5_000;
const MAX_NPM_PROPAGATION_STEP_DELAY_MS = 15_000;
const DEFAULT_NPM_ATTESTATION_RETRIES = 12;

function parseRepository(repository) {
    if (typeof repository !== "string") {
        throw new Error(
            "Missing GitHub repository identifier (expected owner/repo).",
        );
    }
    const parts = repository.trim().split("/");
    if (
        parts.length !== 2 ||
        !SAFE_PATH_SEGMENT_PATTERN.test(parts[0]) ||
        !SAFE_PATH_SEGMENT_PATTERN.test(parts[1])
    ) {
        throw new Error(
            `Invalid GitHub repository identifier "${repository}" (expected owner/repo).`,
        );
    }
    return { owner: parts[0], repo: parts[1] };
}

function parseSemver(version) {
    if (typeof version !== "string") {
        return null;
    }
    const match = SEMVER_PATTERN.exec(version.trim());
    if (!match) {
        return null;
    }
    return {
        major: BigInt(match[1]),
        minor: BigInt(match[2]),
        patch: BigInt(match[3]),
        prerelease: match[4] ? match[4].split(".") : [],
    };
}

export function compareSemver(left, right) {
    const a = parseSemver(left);
    const b = parseSemver(right);
    if (!a) {
        throw new Error(`Invalid semver version "${String(left)}".`);
    }
    if (!b) {
        throw new Error(`Invalid semver version "${String(right)}".`);
    }

    for (const key of ["major", "minor", "patch"]) {
        if (a[key] !== b[key]) {
            return a[key] > b[key] ? 1 : -1;
        }
    }

    if (a.prerelease.length === 0 && b.prerelease.length === 0) {
        return 0;
    }
    if (a.prerelease.length === 0) {
        return 1;
    }
    if (b.prerelease.length === 0) {
        return -1;
    }

    const len = Math.max(a.prerelease.length, b.prerelease.length);
    for (let i = 0; i < len; i += 1) {
        if (i >= a.prerelease.length) {
            return -1;
        }
        if (i >= b.prerelease.length) {
            return 1;
        }
        const idA = a.prerelease[i];
        const idB = b.prerelease[i];
        if (idA === idB) {
            continue;
        }
        const numA = /^[0-9]+$/.test(idA);
        const numB = /^[0-9]+$/.test(idB);
        if (numA && numB) {
            const bigA = BigInt(idA);
            const bigB = BigInt(idB);
            return bigA > bigB ? 1 : -1;
        }
        if (numA !== numB) {
            return numA ? -1 : 1;
        }
        return idA > idB ? 1 : -1;
    }

    return 0;
}

function escapeNpmPackageName(packageName) {
    if (typeof packageName !== "string" || packageName.trim().length === 0) {
        throw new Error("Missing npm package name.");
    }
    const trimmed = packageName.trim();
    if (trimmed.startsWith("@")) {
        const slashIndex = trimmed.indexOf("/");
        if (slashIndex <= 1 || slashIndex === trimmed.length - 1) {
            throw new Error(`Invalid scoped npm package name "${packageName}".`);
        }
        return `@${encodeURIComponent(trimmed.slice(1, slashIndex))}%2F${encodeURIComponent(trimmed.slice(slashIndex + 1))}`;
    }
    return encodeURIComponent(trimmed);
}

function githubHeaders(githubToken, extra = {}) {
    const headers = {
        Accept: "application/vnd.github+json",
        "User-Agent": "@alpacahq/alpaca-trade-api-release-guards",
        "X-GitHub-Api-Version": "2022-11-28",
        ...extra,
    };
    if (githubToken) {
        headers.Authorization = `Bearer ${githubToken}`;
    }
    return headers;
}

async function safeReadText(response) {
    try {
        const text = await response.text();
        return text.slice(0, 500);
    } catch {
        return "<unreadable response body>";
    }
}

function sleep(ms) {
    if (ms <= 0) {
        return Promise.resolve();
    }
    return new Promise((resolvePromise) => {
        setTimeout(resolvePromise, ms);
    });
}

async function fetchWithRetry(
    fetchImpl,
    url,
    init = {},
    {
        retries = 2,
        retryDelayMs = 500,
        maxRetryDelayMs = Number.POSITIVE_INFINITY,
        retryOn404 = false,
        timeoutMs = REQUEST_TIMEOUT_MS,
        deadlineMs = Number.POSITIVE_INFINITY,
        now = Date.now,
        sleepImpl = sleep,
        onRetry,
    } = {},
) {
    const method = (init.method ?? "GET").toUpperCase();
    const canRetry = method === "GET" || method === "HEAD";
    const maxAttempts = canRetry ? retries + 1 : 1;
    let lastResponse;
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        let requestTimeoutMs = timeoutMs;
        if (attempt > 1 && Number.isFinite(deadlineMs)) {
            const remainingForRequestMs = deadlineMs - now();
            if (remainingForRequestMs <= 0) {
                if (lastError) {
                    throw lastError;
                }
                return lastResponse;
            }
            requestTimeoutMs = Math.min(timeoutMs, remainingForRequestMs);
        }

        try {
            const response = await fetchImpl(url, {
                ...init,
                redirect: init.redirect ?? "error",
                signal: init.signal ?? AbortSignal.timeout(requestTimeoutMs),
            });
            lastResponse = response;
            lastError = undefined;
            if (
                canRetry &&
                attempt < maxAttempts &&
                (response.status === 429 ||
                    response.status >= 500 ||
                    (retryOn404 && response.status === 404))
            ) {
                const waitMs = Math.min(retryDelayMs * attempt, maxRetryDelayMs);
                if (Number.isFinite(deadlineMs) && deadlineMs - now() <= waitMs) {
                    return response;
                }
                onRetry?.({
                    attempt,
                    retries,
                    status: response.status,
                    waitMs,
                });
                await sleepImpl(waitMs);
                continue;
            }
            return response;
        } catch (error) {
            lastError = error;
            if (!canRetry || attempt >= maxAttempts) {
                throw error;
            }
            const waitMs = Math.min(retryDelayMs * attempt, maxRetryDelayMs);
            if (Number.isFinite(deadlineMs) && deadlineMs - now() <= waitMs) {
                throw error;
            }
            onRetry?.({ attempt, retries, error, waitMs });
            await sleepImpl(waitMs);
        }
    }

    throw new Error(`Exhausted retries for ${method} ${url}`);
}

function decodeSriSha512Hex(integrity) {
    if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
        return null;
    }
    const base64Part = integrity.slice("sha512-".length).trim();
    if (base64Part.length === 0 || !/^[A-Za-z0-9+/]+=*$/.test(base64Part)) {
        return null;
    }
    const hex = Buffer.from(base64Part, "base64").toString("hex").toLowerCase();
    return hex.length === 128 ? hex : null;
}

async function resolveTagCommitSha({
    fetchImpl,
    repoBaseUrl,
    tag,
    tagRefData,
    githubToken,
    retryDelayMs,
}) {
    const objectType = tagRefData?.object?.type;
    const objectSha = tagRefData?.object?.sha;

    if (objectType === "commit" && typeof objectSha === "string") {
        return objectSha;
    }
    if (objectType === "tag" && typeof objectSha === "string") {
        const annotatedTagResponse = await fetchWithRetry(
            fetchImpl,
            `${repoBaseUrl}/git/tags/${encodeURIComponent(objectSha)}`,
            { headers: githubHeaders(githubToken) },
            { retryDelayMs },
        );
        if (!annotatedTagResponse.ok) {
            throw new Error(
                `Failed to dereference annotated tag ${tag} (${annotatedTagResponse.status}): ${await safeReadText(annotatedTagResponse)}`,
            );
        }
        const annotatedTagData = await annotatedTagResponse.json();
        if (typeof annotatedTagData?.object?.sha !== "string") {
            throw new Error(
                `Annotated tag ${tag} did not resolve to a commit SHA.`,
            );
        }
        return annotatedTagData.object.sha;
    }

    throw new Error(
        `Unexpected git ref object for ${tag}: type=${String(objectType)} sha=${String(objectSha)}.`,
    );
}

async function verifyNpmProvenanceAttestation({
    fetchImpl,
    escapedPkg,
    packageName,
    normalizedVersion,
    normalizedSha,
    owner,
    repo,
    expectedBranch,
    expectedWorkflowPath,
    npmData,
    npmPropagationRetries,
    npmPropagationDelayMs,
    npmPollDeadlineMs,
    now,
    sleepImpl,
    logger,
}) {
    const expectedSha512 = decodeSriSha512Hex(npmData?.dist?.integrity);
    if (!expectedSha512) {
        throw new Error(
            `${packageName}@${normalizedVersion} on npm is missing a valid sha512 dist.integrity digest.`,
        );
    }

    const attestationRetries = Math.min(
        npmPropagationRetries,
        DEFAULT_NPM_ATTESTATION_RETRIES,
    );
    const attestationsUrl = `https://registry.npmjs.org/-/npm/v1/attestations/${escapedPkg}@${encodeURIComponent(normalizedVersion)}`;
    const attestationsResponse = await fetchWithRetry(
        fetchImpl,
        attestationsUrl,
        {
            headers: {
                Accept: "application/json",
                "Cache-Control": "no-cache",
            },
        },
        {
            retries: attestationRetries,
            retryDelayMs: npmPropagationDelayMs,
            maxRetryDelayMs: MAX_NPM_PROPAGATION_STEP_DELAY_MS,
            retryOn404: true,
            deadlineMs: npmPollDeadlineMs,
            now,
            sleepImpl,
            onRetry: ({ attempt, retries: maxRetries, status, waitMs }) => {
                if (typeof logger === "function") {
                    const waitSec = Math.round(waitMs / 1000);
                    logger(
                        `Waiting for ${packageName}@${normalizedVersion} provenance attestation on npm (HTTP ${status ?? "network error"}; retry ${attempt}/${maxRetries} in ${waitSec}s)...`,
                    );
                }
            },
        },
    );
    if (!attestationsResponse.ok) {
        throw new Error(
            `Failed to fetch npm provenance attestations for ${packageName}@${normalizedVersion} (${attestationsResponse.status}): ${await safeReadText(attestationsResponse)}`,
        );
    }

    const attestationsData = await attestationsResponse.json();
    const slsaEntry = Array.isArray(attestationsData?.attestations)
        ? attestationsData.attestations.find(
              (entry) => entry?.predicateType === SLSA_PROVENANCE_PREDICATE,
          )
        : undefined;
    const rawPayload = slsaEntry?.bundle?.dsseEnvelope?.payload;
    if (typeof rawPayload !== "string" || rawPayload.length === 0) {
        throw new Error(
            `${packageName}@${normalizedVersion} attestation bundle on npm does not contain a SLSA v1.0 DSSE payload.`,
        );
    }

    let statement;
    try {
        statement = JSON.parse(
            Buffer.from(rawPayload, "base64").toString("utf8"),
        );
    } catch {
        throw new Error(
            `${packageName}@${normalizedVersion} SLSA v1.0 DSSE payload on npm is not valid base64 JSON.`,
        );
    }

    if (statement?.predicateType !== SLSA_PROVENANCE_PREDICATE) {
        throw new Error(
            `${packageName}@${normalizedVersion} SLSA statement predicateType mismatch (${String(statement?.predicateType)}).`,
        );
    }

    const hasMatchingSubject =
        Array.isArray(statement?.subject) &&
        statement.subject.some(
            (sub) =>
                typeof sub?.digest?.sha512 === "string" &&
                sub.digest.sha512.toLowerCase() === expectedSha512,
        );
    if (!hasMatchingSubject) {
        throw new Error(
            `${packageName}@${normalizedVersion} SLSA provenance subject sha512 digest does not match npm dist.integrity.`,
        );
    }

    const expectedRepoUrl = `https://github.com/${owner}/${repo}`;
    const expectedRef = `refs/heads/${expectedBranch}`;
    const workflow =
        statement?.predicate?.buildDefinition?.externalParameters?.workflow;
    if (
        typeof workflow?.repository !== "string" ||
        workflow.repository.toLowerCase() !== expectedRepoUrl.toLowerCase() ||
        workflow?.path !== expectedWorkflowPath ||
        workflow?.ref !== expectedRef
    ) {
        throw new Error(
            `${packageName}@${normalizedVersion} SLSA provenance workflow mismatch (repository=${String(workflow?.repository)}, path=${String(workflow?.path)}, ref=${String(workflow?.ref)}; expected ${expectedRepoUrl} ${expectedWorkflowPath} ${expectedRef}).`,
        );
    }

    const resolvedDeps =
        statement?.predicate?.buildDefinition?.resolvedDependencies;
    const hasMatchingCommit =
        Array.isArray(resolvedDeps) &&
        resolvedDeps.some(
            (dep) =>
                typeof dep?.digest?.gitCommit === "string" &&
                dep.digest.gitCommit.toLowerCase() === normalizedSha,
        );
    if (!hasMatchingCommit) {
        throw new Error(
            `${packageName}@${normalizedVersion} SLSA provenance gitCommit does not match expected commit ${normalizedSha}.`,
        );
    }
}

export async function verifyPublishEnvironment({
    repository,
    environmentName = "npm-publish",
    expectedBranch = "master",
    githubToken,
    fetchImpl = fetch,
    retryDelayMs = 500,
}) {
    const { owner, repo } = parseRepository(repository);
    if (
        typeof environmentName !== "string" ||
        environmentName.trim().length === 0
    ) {
        throw new Error("Missing GitHub Environment name.");
    }
    const trimmedEnvironmentName = environmentName.trim();
    if (!SAFE_PATH_SEGMENT_PATTERN.test(trimmedEnvironmentName)) {
        throw new Error(`Invalid GitHub Environment name "${environmentName}".`);
    }
    const encodedEnv = encodeURIComponent(trimmedEnvironmentName);
    const baseEnvUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/environments/${encodedEnv}`;

    const envResponse = await fetchWithRetry(
        fetchImpl,
        baseEnvUrl,
        { headers: githubHeaders(githubToken) },
        { retryDelayMs },
    );

    if (envResponse.status === 404) {
        throw new Error(
            `GitHub Environment "${trimmedEnvironmentName}" does not exist in ${owner}/${repo}.`,
        );
    }
    if (!envResponse.ok) {
        throw new Error(
            `Failed to inspect GitHub Environment "${trimmedEnvironmentName}" in ${owner}/${repo} (${envResponse.status}): ${await safeReadText(envResponse)}`,
        );
    }

    const envData = await envResponse.json();
    const protectionRules = Array.isArray(envData?.protection_rules)
        ? envData.protection_rules
        : [];
    const hasBlockingWaitGate = protectionRules.some(
        (rule) =>
            rule?.type === "required_reviewers" ||
            (rule?.type === "wait_timer" &&
                typeof rule?.wait_timer === "number" &&
                rule.wait_timer > 0),
    );
    if (hasBlockingWaitGate) {
        throw new Error(
            `GitHub Environment "${trimmedEnvironmentName}" in ${owner}/${repo} must not configure required reviewers or a non-zero wait timer.`,
        );
    }

    const policy = envData?.deployment_branch_policy;
    if (
        policy?.custom_branch_policies !== true ||
        policy?.protected_branches !== false
    ) {
        throw new Error(
            `GitHub Environment "${trimmedEnvironmentName}" in ${owner}/${repo} must enforce custom deployment branch policies restricted to branch "${expectedBranch}".`,
        );
    }

    const policiesResponse = await fetchWithRetry(
        fetchImpl,
        `${baseEnvUrl}/deployment-branch-policies?per_page=100`,
        { headers: githubHeaders(githubToken) },
        { retryDelayMs },
    );
    if (!policiesResponse.ok) {
        throw new Error(
            `Failed to inspect deployment branch policies for "${trimmedEnvironmentName}" in ${owner}/${repo} (${policiesResponse.status}): ${await safeReadText(policiesResponse)}`,
        );
    }

    const policiesData = await policiesResponse.json();
    const branchPolicies = policiesData?.branch_policies;
    const totalCount = policiesData?.total_count;
    const validBranchOnly =
        typeof totalCount === "number" &&
        totalCount > 0 &&
        Array.isArray(branchPolicies) &&
        branchPolicies.length === totalCount &&
        branchPolicies.every(
            (entry) =>
                (entry?.type ?? "branch") === "branch" &&
                entry?.name === expectedBranch,
        );

    if (!validBranchOnly) {
        const observed = Array.isArray(branchPolicies)
            ? branchPolicies
                  .map(
                      (entry) =>
                          `${entry?.type ?? "branch"}:${String(entry?.name)}`,
                  )
                  .join(", ")
            : "none";
        throw new Error(
            `GitHub Environment "${trimmedEnvironmentName}" in ${owner}/${repo} must allow only branch:${expectedBranch} (observed total_count=${String(totalCount)}, policies=[${observed}]).`,
        );
    }

    return { environmentName: trimmedEnvironmentName, expectedBranch };
}

export async function extractChangelogSection(changelog, version) {
    if (typeof changelog !== "string") {
        throw new Error("Missing CHANGELOG.md content.");
    }
    if (!parseSemver(version)) {
        throw new Error(`Invalid semver version "${String(version)}".`);
    }

    const normalizedVersion = version.trim();
    const lines = changelog.replace(/\r\n/g, "\n").split("\n");
    const headings = [];
    let activeFence = null;

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];

        if (activeFence) {
            const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
            if (
                closeMatch &&
                closeMatch[1][0] === activeFence.char &&
                closeMatch[1].length >= activeFence.length
            ) {
                activeFence = null;
            }
            continue;
        }

        const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (openMatch) {
            const marker = openMatch[1];
            const info = openMatch[2];
            if (marker[0] !== "`" || !info.includes("`")) {
                activeFence = { char: marker[0], length: marker.length };
                continue;
            }
        }

        // Match unindented top-level ATX depth-2 headings outside fenced code blocks.
        const headingMatch = /^##[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
        if (headingMatch) {
            headings.push({ title: headingMatch[1].trim(), lineIndex: i });
        }
    }

    const index = headings.findIndex((h) => h.title === normalizedVersion);
    if (index === -1) {
        throw new Error(
            `Missing "## ${normalizedVersion}" section in CHANGELOG.md.`,
        );
    }

    const startLine = headings[index].lineIndex + 1;
    const endLine =
        index + 1 < headings.length ? headings[index + 1].lineIndex : lines.length;
    const section = lines.slice(startLine, endLine).join("\n").trim();
    return section.length > 0 ? section : `Release v${normalizedVersion}`;
}

export async function verifyReleasePreflight({
    repository,
    sha,
    beforeSha,
    version,
    changelog,
    packageName = "@alpacahq/alpaca-trade-api",
    githubToken,
    fetchImpl = fetch,
    retryDelayMs = 500,
}) {
    const { owner, repo } = parseRepository(repository);
    if (typeof sha !== "string" || !SHA_PATTERN.test(sha.trim())) {
        throw new Error(`Invalid 40-character commit SHA "${String(sha)}".`);
    }
    if (!parseSemver(version)) {
        throw new Error(
            `Invalid package.json semver version "${String(version)}".`,
        );
    }

    const normalizedSha = sha.trim().toLowerCase();
    const normalizedVersion = version.trim();
    const tag = `v${normalizedVersion}`;
    const repoBaseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

    await extractChangelogSection(changelog, normalizedVersion);

    let compareSha = null;
    if (
        typeof beforeSha === "string" &&
        SHA_PATTERN.test(beforeSha.trim()) &&
        beforeSha.trim().toLowerCase() !== ZERO_SHA &&
        beforeSha.trim().toLowerCase() !== normalizedSha
    ) {
        compareSha = beforeSha.trim().toLowerCase();
    } else if (typeof beforeSha !== "string" || beforeSha.trim() !== ZERO_SHA) {
        const commitResponse = await fetchWithRetry(
            fetchImpl,
            `${repoBaseUrl}/commits/${encodeURIComponent(normalizedSha)}`,
            { headers: githubHeaders(githubToken) },
            { retryDelayMs },
        );
        if (!commitResponse.ok) {
            throw new Error(
                `Failed to inspect commit ${normalizedSha} in ${owner}/${repo} (${commitResponse.status}): ${await safeReadText(commitResponse)}`,
            );
        }
        const commitData = await commitResponse.json();
        const firstParent = commitData?.parents?.[0]?.sha;
        if (typeof firstParent === "string" && SHA_PATTERN.test(firstParent)) {
            compareSha = firstParent.toLowerCase();
        }
    }

    if (compareSha) {
        const prevPkgResponse = await fetchWithRetry(
            fetchImpl,
            `${repoBaseUrl}/contents/package.json?ref=${encodeURIComponent(compareSha)}`,
            { headers: githubHeaders(githubToken) },
            { retryDelayMs },
        );
        if (prevPkgResponse.status !== 404) {
            if (!prevPkgResponse.ok) {
                throw new Error(
                    `Failed to inspect package.json at ${compareSha} in ${owner}/${repo} (${prevPkgResponse.status}): ${await safeReadText(prevPkgResponse)}`,
                );
            }
            const prevPkgEnvelope = await prevPkgResponse.json();
            let prevPkg;
            try {
                const decoded = Buffer.from(
                    String(prevPkgEnvelope?.content ?? ""),
                    "base64",
                ).toString("utf8");
                prevPkg = JSON.parse(decoded);
            } catch {
                throw new Error(
                    `Failed to decode package.json content at ${compareSha} in ${owner}/${repo}.`,
                );
            }
            const previousVersion = prevPkg?.version;
            if (!parseSemver(previousVersion)) {
                throw new Error(
                    `Invalid previous package.json version "${String(previousVersion)}" at ${compareSha}.`,
                );
            }
            if (compareSemver(normalizedVersion, previousVersion) <= 0) {
                throw new Error(
                    `Commit ${normalizedSha} did not advance package.json version (${previousVersion.trim()} -> ${normalizedVersion}).`,
                );
            }
        }
    }

    const escapedPkg = escapeNpmPackageName(packageName);
    const packumentResponse = await fetchWithRetry(
        fetchImpl,
        `https://registry.npmjs.org/${escapedPkg}`,
        {
            headers: {
                Accept: "application/vnd.npm.install-v1+json, application/json;q=0.9",
                "Cache-Control": "no-cache",
            },
        },
        { retryDelayMs },
    );
    if (packumentResponse.status !== 404) {
        if (!packumentResponse.ok) {
            throw new Error(
                `Failed to inspect npm packument for ${packageName} (${packumentResponse.status}): ${await safeReadText(packumentResponse)}`,
            );
        }
        const packument = await packumentResponse.json();
        if (packument?.versions?.[normalizedVersion]) {
            throw new Error(
                `${packageName}@${normalizedVersion} is already published on npm.`,
            );
        }
        const latestVersion = packument?.["dist-tags"]?.latest;
        if (
            !normalizedVersion.includes("-") &&
            typeof latestVersion === "string" &&
            parseSemver(latestVersion) !== null &&
            compareSemver(normalizedVersion, latestVersion) <= 0
        ) {
            throw new Error(
                `Refusing to publish ${packageName}@${normalizedVersion} to dist-tag "latest" because npm latest is already ${latestVersion.trim()}.`,
            );
        }
    }

    const tagRefUrl = `${repoBaseUrl}/git/ref/tags/${encodeURIComponent(tag)}`;
    const tagRefResponse = await fetchWithRetry(
        fetchImpl,
        tagRefUrl,
        { headers: githubHeaders(githubToken) },
        { retryDelayMs },
    );
    let existingTagMatchedSha = false;
    if (tagRefResponse.status !== 404) {
        if (!tagRefResponse.ok) {
            throw new Error(
                `Failed to inspect git tag ${tag} (${tagRefResponse.status}): ${await safeReadText(tagRefResponse)}`,
            );
        }
        const tagRefData = await tagRefResponse.json();
        const tagCommitSha = await resolveTagCommitSha({
            fetchImpl,
            repoBaseUrl,
            tag,
            tagRefData,
            githubToken,
            retryDelayMs,
        });
        if (tagCommitSha.toLowerCase() !== normalizedSha) {
            throw new Error(
                `Git tag ${tag} already exists in ${owner}/${repo} pointing to ${tagCommitSha} (expected ${normalizedSha}).`,
            );
        }
        existingTagMatchedSha = true;
    }

    return {
        version: normalizedVersion,
        tag,
        compareSha,
        existingTagMatchedSha,
    };
}

export async function reconcileAndVerifyRelease({
    repository,
    sha,
    published,
    version,
    changelog,
    packageName = "@alpacahq/alpaca-trade-api",
    expectedBranch = "master",
    expectedWorkflowPath = DEFAULT_RELEASE_WORKFLOW_PATH,
    githubToken,
    fetchImpl = fetch,
    retryDelayMs = 500,
    npmPropagationRetries = DEFAULT_NPM_PROPAGATION_RETRIES,
    npmPropagationDelayMs,
    npmPollTimeoutMs = DEFAULT_NPM_POLL_TIMEOUT_MS,
    now = Date.now,
    sleepImpl = sleep,
    logger,
}) {
    const { owner, repo } = parseRepository(repository);
    if (typeof sha !== "string" || !SHA_PATTERN.test(sha.trim())) {
        throw new Error(`Invalid 40-character commit SHA "${String(sha)}".`);
    }
    if (!parseSemver(version)) {
        throw new Error(
            `Invalid package.json semver version "${String(version)}".`,
        );
    }

    const normalizedSha = sha.trim().toLowerCase();
    const normalizedVersion = version.trim();
    const tag = `v${normalizedVersion}`;
    const repoBaseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const effectivePropagationDelayMs =
        npmPropagationDelayMs ??
        (retryDelayMs === 0 ? 0 : DEFAULT_NPM_PROPAGATION_DELAY_MS);
    const npmPollDeadlineMs = Number.isFinite(npmPollTimeoutMs)
        ? now() + Math.max(0, npmPollTimeoutMs)
        : Number.POSITIVE_INFINITY;

    const escapedPkg = escapeNpmPackageName(packageName);
    const npmUrl = `https://registry.npmjs.org/${escapedPkg}/${encodeURIComponent(normalizedVersion)}`;
    let npmRetryCount = 0;
    const npmResponse = await fetchWithRetry(
        fetchImpl,
        npmUrl,
        {
            headers: {
                Accept: "application/json",
                "Cache-Control": "no-cache",
            },
        },
        {
            retries: npmPropagationRetries,
            retryDelayMs: effectivePropagationDelayMs,
            maxRetryDelayMs: MAX_NPM_PROPAGATION_STEP_DELAY_MS,
            retryOn404: true,
            deadlineMs: npmPollDeadlineMs,
            now,
            sleepImpl,
            onRetry: ({ attempt, retries: maxRetries, status, waitMs }) => {
                npmRetryCount = attempt;
                if (typeof logger === "function") {
                    const waitSec = Math.round(waitMs / 1000);
                    const reason =
                        status === 404
                            ? "npm publish-time scan or propagation pending"
                            : `HTTP ${status ?? "network error"}`;
                    logger(
                        `Waiting for ${packageName}@${normalizedVersion} on npm (${reason}; retry ${attempt}/${maxRetries} in ${waitSec}s)...`,
                    );
                }
            },
        },
    );
    if (npmResponse.status === 404) {
        throw new Error(
            `${packageName}@${normalizedVersion} is not published on npm after ${npmRetryCount} retries (published=${String(published)}; npm publish-time scan may still be pending).`,
        );
    }
    if (!npmResponse.ok) {
        throw new Error(
            `Failed to verify ${packageName}@${normalizedVersion} on npm (${npmResponse.status}): ${await safeReadText(npmResponse)}`,
        );
    }

    const npmData = await npmResponse.json();
    const predicateType =
        npmData?.dist?.attestations?.provenance?.predicateType;
    if (
        npmData?.version !== normalizedVersion ||
        predicateType !== SLSA_PROVENANCE_PREDICATE
    ) {
        throw new Error(
            `${packageName}@${normalizedVersion} on npm is missing expected version metadata or SLSA v1.0 provenance attestation.`,
        );
    }

    await verifyNpmProvenanceAttestation({
        fetchImpl,
        escapedPkg,
        packageName,
        normalizedVersion,
        normalizedSha,
        owner,
        repo,
        expectedBranch,
        expectedWorkflowPath,
        npmData,
        npmPropagationRetries,
        npmPropagationDelayMs: effectivePropagationDelayMs,
        npmPollDeadlineMs,
        now,
        sleepImpl,
        logger,
    });

    const tagRefUrl = `${repoBaseUrl}/git/ref/tags/${encodeURIComponent(tag)}`;
    const initialTagRefResponse = await fetchWithRetry(
        fetchImpl,
        tagRefUrl,
        { headers: githubHeaders(githubToken) },
        { retryDelayMs },
    );
    let createdTag = false;
    let tagRefData;

    if (initialTagRefResponse.status === 404) {
        if (!githubToken) {
            throw new Error(
                `Missing GITHUB_TOKEN required to create git tag ${tag}.`,
            );
        }
        const createTagResponse = await fetchWithRetry(
            fetchImpl,
            `${repoBaseUrl}/git/refs`,
            {
                method: "POST",
                headers: githubHeaders(githubToken, {
                    "Content-Type": "application/json",
                }),
                body: JSON.stringify({
                    ref: `refs/tags/${tag}`,
                    sha: normalizedSha,
                }),
            },
            { retryDelayMs },
        );
        if (!createTagResponse.ok) {
            const errorText = await safeReadText(createTagResponse);
            if (createTagResponse.status !== 422) {
                throw new Error(
                    `Failed to create git tag ${tag} at ${normalizedSha} (${createTagResponse.status}): ${errorText}`,
                );
            }
            const retryTagRefResponse = await fetchWithRetry(
                fetchImpl,
                tagRefUrl,
                { headers: githubHeaders(githubToken) },
                { retryDelayMs },
            );
            if (!retryTagRefResponse.ok) {
                throw new Error(
                    `Failed to create git tag ${tag} at ${normalizedSha} (422): ${errorText}`,
                );
            }
            tagRefData = await retryTagRefResponse.json();
        } else {
            createdTag = true;
            tagRefData = await createTagResponse.json();
        }
    } else if (!initialTagRefResponse.ok) {
        throw new Error(
            `Failed to inspect git tag ${tag} (${initialTagRefResponse.status}): ${await safeReadText(initialTagRefResponse)}`,
        );
    } else {
        tagRefData = await initialTagRefResponse.json();
    }

    const tagCommitSha = await resolveTagCommitSha({
        fetchImpl,
        repoBaseUrl,
        tag,
        tagRefData,
        githubToken,
        retryDelayMs,
    });
    if (tagCommitSha.toLowerCase() !== normalizedSha) {
        throw new Error(
            `Git tag ${tag} points to ${tagCommitSha}, expected ${normalizedSha}.`,
        );
    }

    const releaseByTagUrl = `${repoBaseUrl}/releases/tags/${encodeURIComponent(tag)}`;
    const initialReleaseResponse = await fetchWithRetry(
        fetchImpl,
        releaseByTagUrl,
        { headers: githubHeaders(githubToken) },
        { retryDelayMs },
    );
    let createdRelease = false;
    let releaseData;

    if (initialReleaseResponse.status === 404) {
        if (!githubToken) {
            throw new Error(
                `Missing GITHUB_TOKEN required to create GitHub Release ${tag}.`,
            );
        }
        const body = await extractChangelogSection(changelog, normalizedVersion);
        const createReleaseResponse = await fetchWithRetry(
            fetchImpl,
            `${repoBaseUrl}/releases`,
            {
                method: "POST",
                headers: githubHeaders(githubToken, {
                    "Content-Type": "application/json",
                }),
                body: JSON.stringify({
                    tag_name: tag,
                    target_commitish: normalizedSha,
                    name: tag,
                    body,
                    draft: false,
                    prerelease: normalizedVersion.includes("-"),
                }),
            },
            { retryDelayMs },
        );
        if (!createReleaseResponse.ok) {
            const errorText = await safeReadText(createReleaseResponse);
            if (createReleaseResponse.status !== 422) {
                throw new Error(
                    `Failed to create GitHub Release ${tag} (${createReleaseResponse.status}): ${errorText}`,
                );
            }
            const retryReleaseResponse = await fetchWithRetry(
                fetchImpl,
                releaseByTagUrl,
                { headers: githubHeaders(githubToken) },
                { retryDelayMs },
            );
            if (!retryReleaseResponse.ok) {
                throw new Error(
                    `Failed to create GitHub Release ${tag} (422): ${errorText}`,
                );
            }
            releaseData = await retryReleaseResponse.json();
        } else {
            createdRelease = true;
            releaseData = await createReleaseResponse.json();
        }
    } else if (!initialReleaseResponse.ok) {
        throw new Error(
            `Failed to inspect GitHub Release ${tag} (${initialReleaseResponse.status}): ${await safeReadText(initialReleaseResponse)}`,
        );
    } else {
        releaseData = await initialReleaseResponse.json();
    }

    if (releaseData?.tag_name !== tag || releaseData?.draft !== false) {
        throw new Error(
            `GitHub Release for ${tag} is invalid (tag_name=${String(releaseData?.tag_name)}, draft=${String(releaseData?.draft)}).`,
        );
    }

    return { tag, createdTag, createdRelease };
}

async function main(args = process.argv.slice(2)) {
    const [command, ...rest] = args;
    if (rest.length > 0) {
        throw new Error(`Unexpected argument(s): ${rest.join(", ")}`);
    }

    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const githubToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    const repository = process.env.REPO || process.env.GITHUB_REPOSITORY;

    if (command === "verify-environment") {
        const environmentName =
            process.env.GITHUB_ENVIRONMENT_NAME || "npm-publish";
        const expectedBranch = process.env.EXPECTED_BRANCH || "master";
        await verifyPublishEnvironment({
            repository,
            environmentName,
            expectedBranch,
            githubToken,
        });
        console.log(
            `Verified GitHub Environment "${environmentName}" restricts deployments to branch "${expectedBranch}".`,
        );
        return;
    }

    if (command === "verify-release-preflight") {
        const packageJson = JSON.parse(
            readFileSync(resolve(root, "package.json"), "utf8"),
        );
        const changelog = readFileSync(resolve(root, "CHANGELOG.md"), "utf8");
        const sha = process.env.SHA || process.env.GITHUB_SHA;
        const beforeSha = process.env.BEFORE_SHA || "";
        const result = await verifyReleasePreflight({
            repository,
            sha,
            beforeSha,
            version: packageJson.version,
            changelog,
            packageName: packageJson.name,
            githubToken,
        });
        console.log(
            `Verified release preflight for ${result.tag} (compareSha=${result.compareSha ?? "none"}, existingTagMatchedSha=${result.existingTagMatchedSha}).`,
        );
        return;
    }

    if (command === "reconcile-release") {
        const packageJson = JSON.parse(
            readFileSync(resolve(root, "package.json"), "utf8"),
        );
        const changelog = readFileSync(resolve(root, "CHANGELOG.md"), "utf8");
        const sha = process.env.SHA || process.env.GITHUB_SHA;
        const published = process.env.PUBLISHED ?? "";
        const result = await reconcileAndVerifyRelease({
            repository,
            sha,
            published,
            version: packageJson.version,
            changelog,
            packageName: packageJson.name,
            githubToken,
            logger: console.log,
        });
        console.log(
            `Verified release metadata for ${result.tag} (createdTag=${result.createdTag}, createdRelease=${result.createdRelease}).`,
        );
        return;
    }

    throw new Error(
        `Unknown subcommand "${String(command)}" (expected "verify-environment", "verify-release-preflight", or "reconcile-release").`,
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    });
}
