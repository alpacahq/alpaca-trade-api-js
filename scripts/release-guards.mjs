import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPOSITORY_PATTERN = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const SLSA_PROVENANCE_PREDICATE = "https://slsa.dev/provenance/v1";
const REQUEST_TIMEOUT_MS = 15_000;

function parseRepository(repository) {
    if (typeof repository !== "string") {
        throw new Error("Missing GitHub repository identifier (expected owner/repo).");
    }
    const match = REPOSITORY_PATTERN.exec(repository.trim());
    if (!match) {
        throw new Error(`Invalid GitHub repository identifier "${repository}" (expected owner/repo).`);
    }
    return { owner: match[1], repo: match[2] };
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
    { retries = 2, retryDelayMs = 500, timeoutMs = REQUEST_TIMEOUT_MS } = {},
) {
    const method = (init.method ?? "GET").toUpperCase();
    const canRetry = method === "GET" || method === "HEAD";
    const maxAttempts = canRetry ? retries + 1 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            const response = await fetchImpl(url, {
                ...init,
                signal: init.signal ?? AbortSignal.timeout(timeoutMs),
            });
            if (
                canRetry &&
                attempt < maxAttempts &&
                (response.status === 429 || response.status >= 500)
            ) {
                await sleep(retryDelayMs * attempt);
                continue;
            }
            return response;
        } catch (error) {
            if (!canRetry || attempt >= maxAttempts) {
                throw error;
            }
            await sleep(retryDelayMs * attempt);
        }
    }

    throw new Error(`Exhausted retries for ${method} ${url}`);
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
    if (typeof environmentName !== "string" || environmentName.trim().length === 0) {
        throw new Error("Missing GitHub Environment name.");
    }
    const encodedEnv = encodeURIComponent(environmentName.trim());
    const baseEnvUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/environments/${encodedEnv}`;

    const envResponse = await fetchWithRetry(
        fetchImpl,
        baseEnvUrl,
        { headers: githubHeaders(githubToken) },
        { retryDelayMs },
    );

    if (envResponse.status === 404) {
        throw new Error(
            `GitHub Environment "${environmentName}" does not exist in ${owner}/${repo}. Provision "${environmentName}" in Settings -> Environments with "Selected branches and tags" restricted only to branch "${expectedBranch}", and configure the matching Trusted Publisher on npmjs.com before publishing.`,
        );
    }
    if (!envResponse.ok) {
        throw new Error(
            `Failed to inspect GitHub Environment "${environmentName}" in ${owner}/${repo} (${envResponse.status}): ${await safeReadText(envResponse)}`,
        );
    }

    const envData = await envResponse.json();
    const policy = envData?.deployment_branch_policy;
    if (
        policy?.custom_branch_policies !== true ||
        policy?.protected_branches !== false
    ) {
        throw new Error(
            `GitHub Environment "${environmentName}" in ${owner}/${repo} must enforce custom deployment branch policies ("Selected branches and tags") restricted only to branch "${expectedBranch}".`,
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
            `Failed to inspect deployment branch policies for "${environmentName}" in ${owner}/${repo} (${policiesResponse.status}): ${await safeReadText(policiesResponse)}`,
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
                  .map((entry) => `${entry?.type ?? "branch"}:${String(entry?.name)}`)
                  .join(", ")
            : "none";
        throw new Error(
            `GitHub Environment "${environmentName}" in ${owner}/${repo} must allow only branch:${expectedBranch} (observed total_count=${String(totalCount)}, policies=[${observed}]).`,
        );
    }

    return { environmentName, expectedBranch };
}

export async function extractChangelogSection(changelog, version) {
    if (typeof changelog !== "string") {
        throw new Error("Missing CHANGELOG.md content.");
    }
    if (typeof version !== "string" || !SEMVER_PATTERN.test(version)) {
        throw new Error(`Invalid semver version "${String(version)}".`);
    }

    const { fromMarkdown } = await import("mdast-util-from-markdown");
    const tree = fromMarkdown(changelog);
    const headings = tree.children.filter(
        (node) => node.type === "heading" && node.depth === 2,
    );

    const index = headings.findIndex((node) => {
        const rawHeading = changelog.slice(
            node.position.start.offset,
            node.position.end.offset,
        );
        return rawHeading.replace(/^##\s+/, "").trim() === version;
    });

    if (index === -1) {
        throw new Error(`Missing "## ${version}" section in CHANGELOG.md.`);
    }

    const startOffset = headings[index].position.end.offset;
    const endOffset =
        index + 1 < headings.length
            ? headings[index + 1].position.start.offset
            : changelog.length;
    const section = changelog.slice(startOffset, endOffset).trim();
    return section.length > 0 ? section : `Release v${version}`;
}

export async function reconcileAndVerifyRelease({
    repository,
    sha,
    published,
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
    if (typeof version !== "string" || !SEMVER_PATTERN.test(version.trim())) {
        throw new Error(`Invalid package.json semver version "${String(version)}".`);
    }

    const normalizedSha = sha.trim().toLowerCase();
    const normalizedVersion = version.trim();
    const tag = `v${normalizedVersion}`;
    const repoBaseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

    if (published !== "true" && published !== true) {
        const escapedPkg = escapeNpmPackageName(packageName);
        const npmUrl = `https://registry.npmjs.org/${escapedPkg}/${encodeURIComponent(normalizedVersion)}`;
        const npmResponse = await fetchWithRetry(
            fetchImpl,
            npmUrl,
            { headers: { Accept: "application/json" } },
            { retryDelayMs },
        );
        if (npmResponse.status === 404) {
            throw new Error(
                `${packageName}@${normalizedVersion} is not published on npm despite changesets/action/publish exiting 0 (published=${String(published)}).`,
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
    }

    const tagRefUrl = `${repoBaseUrl}/git/ref/tags/${encodeURIComponent(tag)}`;
    let tagRefResponse = await fetchWithRetry(
        fetchImpl,
        tagRefUrl,
        { headers: githubHeaders(githubToken) },
        { retryDelayMs },
    );
    let createdTag = false;

    if (tagRefResponse.status === 404) {
        if (!githubToken) {
            throw new Error(`Missing GITHUB_TOKEN required to create git tag ${tag}.`);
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
            tagRefResponse = await fetchWithRetry(
                fetchImpl,
                tagRefUrl,
                { headers: githubHeaders(githubToken) },
                { retryDelayMs },
            );
            if (!tagRefResponse.ok) {
                throw new Error(
                    `Failed to create git tag ${tag} at ${normalizedSha} (422): ${errorText}`,
                );
            }
        } else {
            createdTag = true;
            tagRefResponse = await fetchWithRetry(
                fetchImpl,
                tagRefUrl,
                { headers: githubHeaders(githubToken) },
                { retryDelayMs },
            );
            if (!tagRefResponse.ok) {
                throw new Error(
                    `Created git tag ${tag}, but verification GET failed (${tagRefResponse.status}): ${await safeReadText(tagRefResponse)}`,
                );
            }
        }
    } else if (!tagRefResponse.ok) {
        throw new Error(
            `Failed to inspect git tag ${tag} (${tagRefResponse.status}): ${await safeReadText(tagRefResponse)}`,
        );
    }

    const tagRefData = await tagRefResponse.json();
    const objectType = tagRefData?.object?.type;
    const objectSha = tagRefData?.object?.sha;
    let tagCommitSha;

    if (objectType === "commit" && typeof objectSha === "string") {
        tagCommitSha = objectSha;
    } else if (objectType === "tag" && typeof objectSha === "string") {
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
            throw new Error(`Annotated tag ${tag} did not resolve to a commit SHA.`);
        }
        tagCommitSha = annotatedTagData.object.sha;
    } else {
        throw new Error(
            `Unexpected git ref object for ${tag}: type=${String(objectType)} sha=${String(objectSha)}.`,
        );
    }

    if (tagCommitSha.toLowerCase() !== normalizedSha) {
        throw new Error(
            `Git tag ${tag} points to ${tagCommitSha}, expected ${normalizedSha}.`,
        );
    }

    const releaseByTagUrl = `${repoBaseUrl}/releases/tags/${encodeURIComponent(tag)}`;
    let releaseResponse = await fetchWithRetry(
        fetchImpl,
        releaseByTagUrl,
        { headers: githubHeaders(githubToken) },
        { retryDelayMs },
    );
    let createdRelease = false;

    if (releaseResponse.status === 404) {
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
            releaseResponse = await fetchWithRetry(
                fetchImpl,
                releaseByTagUrl,
                { headers: githubHeaders(githubToken) },
                { retryDelayMs },
            );
            if (!releaseResponse.ok) {
                throw new Error(
                    `Failed to create GitHub Release ${tag} (422): ${errorText}`,
                );
            }
        } else {
            createdRelease = true;
            releaseResponse = await fetchWithRetry(
                fetchImpl,
                releaseByTagUrl,
                { headers: githubHeaders(githubToken) },
                { retryDelayMs },
            );
            if (!releaseResponse.ok) {
                throw new Error(
                    `Created GitHub Release ${tag}, but verification GET failed (${releaseResponse.status}): ${await safeReadText(releaseResponse)}`,
                );
            }
        }
    } else if (!releaseResponse.ok) {
        throw new Error(
            `Failed to inspect GitHub Release ${tag} (${releaseResponse.status}): ${await safeReadText(releaseResponse)}`,
        );
    }

    const releaseData = await releaseResponse.json();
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
        });
        console.log(
            `Verified release metadata for ${result.tag} (createdTag=${result.createdTag}, createdRelease=${result.createdRelease}).`,
        );
        return;
    }

    throw new Error(
        `Unknown subcommand "${String(command)}" (expected "verify-environment" or "reconcile-release").`,
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    });
}
