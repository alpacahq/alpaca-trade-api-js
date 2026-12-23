import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
    compareSemver,
    extractChangelogSection,
    reconcileAndVerifyRelease,
    verifyPublishEnvironment,
    verifyReleasePreflight,
} from "../scripts/release-guards.mjs";

const projectRoot = resolve(import.meta.dirname, "..");
const SAMPLE_SHA = "1c0e37dfd48143c501ddf46c4524785e593d232d";
const BEFORE_SHA = "e43b76e6acce97003b9ec44ecbae56cc181e15cc";
const OTHER_SHA = "f559f062149049777864313f1e25ccf9f8cea685";
const SAMPLE_SHA512_HEX = "ab".repeat(64);
const SAMPLE_SRI_INTEGRITY = `sha512-${Buffer.from(SAMPLE_SHA512_HEX, "hex").toString("base64")}`;

function buildSlsaAttestationBundle({
    version = "6.3.0",
    sha512 = SAMPLE_SHA512_HEX,
    repository = "https://github.com/alpacahq/alpaca-trade-api-js",
    workflowPath = ".github/workflows/release.yaml",
    workflowRef = "refs/heads/master",
    gitCommit = SAMPLE_SHA,
}: {
    version?: string;
    sha512?: string;
    repository?: string;
    workflowPath?: string;
    workflowRef?: string;
    gitCommit?: string;
} = {}) {
    const statement = {
        _type: "https://in-toto.io/Statement/v1",
        subject: [
            {
                name: `pkg:npm/%40alpacahq/alpaca-trade-api@${version}`,
                digest: { sha512 },
            },
        ],
        predicateType: "https://slsa.dev/provenance/v1",
        predicate: {
            buildDefinition: {
                buildType:
                    "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
                externalParameters: {
                    workflow: {
                        ref: workflowRef,
                        repository,
                        path: workflowPath,
                    },
                },
                resolvedDependencies: [
                    {
                        uri: `git+${repository}@${workflowRef}`,
                        digest: { gitCommit },
                    },
                ],
            },
        },
    };
    return {
        attestations: [
            {
                predicateType: "https://slsa.dev/provenance/v1",
                bundle: {
                    dsseEnvelope: {
                        payloadType: "application/vnd.in-toto+json",
                        payload: Buffer.from(
                            JSON.stringify(statement),
                            "utf8",
                        ).toString("base64"),
                    },
                },
            },
        ],
    };
}

function npmVersionMetadata(version = "6.3.0") {
    return {
        version,
        dist: {
            integrity: SAMPLE_SRI_INTEGRITY,
            attestations: {
                provenance: {
                    predicateType: "https://slsa.dev/provenance/v1",
                },
            },
        },
    };
}

function githubContentsJson(obj: unknown): Response {
    return jsonResponse({
        encoding: "base64",
        content: Buffer.from(JSON.stringify(obj), "utf8").toString("base64"),
    });
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

describe("compareSemver", () => {
    it("orders major, minor, patch, and prerelease identifiers per SemVer 2.0", () => {
        expect(compareSemver("6.3.1", "6.3.0")).toBe(1);
        expect(compareSemver("6.3.0", "6.3.0")).toBe(0);
        expect(compareSemver("6.2.9", "6.3.0")).toBe(-1);
        expect(compareSemver("7.0.0-alpha.1", "6.9.9")).toBe(1);
        expect(compareSemver("7.0.0-alpha.1", "7.0.0")).toBe(-1);
        expect(compareSemver("7.0.0-alpha.2", "7.0.0-alpha.10")).toBe(-1);
        expect(compareSemver("7.0.0-beta.0", "7.0.0-alpha.9")).toBe(1);
    });
});

describe("verifyPublishEnvironment", () => {
    it("accepts a custom deployment branch policy restricted solely to branch master and enforces redirect:error", async () => {
        const calls: Array<{ url: string; redirect?: RequestRedirect }> = [];
        const fetchImpl = async (
            input: string | URL | Request,
            init?: RequestInit,
        ) => {
            const url = String(input);
            calls.push({ url, redirect: init?.redirect });
            if (url.endsWith("/environments/npm-publish")) {
                return jsonResponse({
                    name: "npm-publish",
                    deployment_branch_policy: {
                        protected_branches: false,
                        custom_branch_policies: true,
                    },
                });
            }
            if (url.includes("/deployment-branch-policies")) {
                return jsonResponse({
                    total_count: 1,
                    branch_policies: [
                        { id: 1, name: "master", type: "branch" },
                    ],
                });
            }
            return jsonResponse({ message: "Unexpected URL" }, 500);
        };

        await expect(
            verifyPublishEnvironment({
                repository: "alpacahq/alpaca-trade-api-js",
                environmentName: "npm-publish",
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).resolves.toEqual({
            environmentName: "npm-publish",
            expectedBranch: "master",
        });
        expect(calls).toHaveLength(2);
        expect(calls.every((call) => call.redirect === "error")).toBe(true);
    });

    it("rejects dot-segment traversal in repository or environmentName", async () => {
        const fetchImpl = async () => jsonResponse({}, 200);

        for (const repository of [
            "../alpaca-trade-api-js",
            "alpacahq/..",
            "./alpaca-trade-api-js",
            "alpacahq/.",
        ]) {
            await expect(
                verifyPublishEnvironment({
                    repository,
                    environmentName: "npm-publish",
                    fetchImpl,
                    retryDelayMs: 0,
                }),
            ).rejects.toThrow(/Invalid GitHub repository identifier/);
        }

        for (const environmentName of [
            ".",
            "..",
            "npm/publish",
            "npm..publish/",
        ]) {
            await expect(
                verifyPublishEnvironment({
                    repository: "alpacahq/alpaca-trade-api-js",
                    environmentName,
                    fetchImpl,
                    retryDelayMs: 0,
                }),
            ).rejects.toThrow(/Invalid GitHub Environment name/);
        }
    });

    it("fails closed when the npm-publish environment does not exist yet", async () => {
        const fetchImpl = async () =>
            jsonResponse({ message: "Not Found" }, 404);

        await expect(
            verifyPublishEnvironment({
                repository: "alpacahq/alpaca-trade-api-js",
                environmentName: "npm-publish",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).rejects.toThrow(/does not exist in alpacahq\/alpaca-trade-api-js/);
    });

    it("fails closed when deployment_branch_policy is unrestricted or uses protected_branches", async () => {
        for (const deployment_branch_policy of [
            null,
            { protected_branches: true, custom_branch_policies: false },
        ]) {
            const fetchImpl = async () =>
                jsonResponse({
                    name: "npm-publish",
                    deployment_branch_policy,
                });

            await expect(
                verifyPublishEnvironment({
                    repository: "alpacahq/alpaca-trade-api-js",
                    environmentName: "npm-publish",
                    fetchImpl,
                    retryDelayMs: 0,
                }),
            ).rejects.toThrow(/must enforce custom deployment branch policies/);
        }
    });

    it("fails closed when required reviewers or a non-zero wait timer are configured on npm-publish", async () => {
        for (const protection_rules of [
            [{ id: 1, type: "required_reviewers" }],
            [{ id: 2, type: "wait_timer", wait_timer: 5 }],
        ]) {
            const fetchImpl = async () =>
                jsonResponse({
                    name: "npm-publish",
                    protection_rules,
                    deployment_branch_policy: {
                        protected_branches: false,
                        custom_branch_policies: true,
                    },
                });

            await expect(
                verifyPublishEnvironment({
                    repository: "alpacahq/alpaca-trade-api-js",
                    environmentName: "npm-publish",
                    fetchImpl,
                    retryDelayMs: 0,
                }),
            ).rejects.toThrow(
                /must not configure required reviewers or a non-zero wait timer/,
            );
        }
    });

    it("rejects tag rules, wildcard branch rules, or empty policy lists", async () => {
        for (const policies of [
            { total_count: 0, branch_policies: [] },
            {
                total_count: 1,
                branch_policies: [{ id: 1, name: "master", type: "tag" }],
            },
            {
                total_count: 2,
                branch_policies: [
                    { id: 1, name: "master", type: "branch" },
                    { id: 2, name: "release/*", type: "branch" },
                ],
            },
        ]) {
            const fetchImpl = async (input: string | URL | Request) => {
                const url = String(input);
                if (url.endsWith("/environments/npm-publish")) {
                    return jsonResponse({
                        name: "npm-publish",
                        deployment_branch_policy: {
                            protected_branches: false,
                            custom_branch_policies: true,
                        },
                    });
                }
                return jsonResponse(policies);
            };

            await expect(
                verifyPublishEnvironment({
                    repository: "alpacahq/alpaca-trade-api-js",
                    environmentName: "npm-publish",
                    fetchImpl,
                    retryDelayMs: 0,
                }),
            ).rejects.toThrow(/must allow only branch:master/);
        }
    });
});

describe("extractChangelogSection", () => {
    it("extracts exact version sections while ignoring ## inside fenced code blocks and indented list items", async () => {
        const changelog = [
            "# @alpacahq/alpaca-trade-api",
            "",
            "## 6.3.0",
            "",
            "### Minor Changes",
            "",
            "- Added strict SSE validation.",
            "  ## 6.2.50-indented-inside-list-item",
            "",
            "```markdown",
            "## 6.2.99-not-a-real-heading",
            "```",
            "",
            "~~~md",
            "## 6.2.98-tilde-fence",
            "~~~",
            "",
            "## 6.2.0",
            "",
            "### Minor Changes",
            "",
            "- Older entry.",
        ].join("\n");

        await expect(
            extractChangelogSection(changelog, "6.3.0"),
        ).resolves.toBe(
            [
                "### Minor Changes",
                "",
                "- Added strict SSE validation.",
                "  ## 6.2.50-indented-inside-list-item",
                "",
                "```markdown",
                "## 6.2.99-not-a-real-heading",
                "```",
                "",
                "~~~md",
                "## 6.2.98-tilde-fence",
                "~~~",
            ].join("\n"),
        );

        const realChangelog = readFileSync(
            resolve(projectRoot, "CHANGELOG.md"),
            "utf8",
        );
        await expect(
            extractChangelogSection(realChangelog, "6.3.0"),
        ).resolves.toContain("### Minor Changes");
        await expect(
            extractChangelogSection(realChangelog, "5.0.0"),
        ).resolves.toContain("**Breaking contract updates.**");
    });

    it("throws when the requested version heading is absent", async () => {
        await expect(
            extractChangelogSection(
                "# Changelog\n\n## 6.2.0\n\n- Entry\n",
                "6.3.0",
            ),
        ).rejects.toThrow(/Missing "## 6.3.0" section/);
    });
});

describe("verifyReleasePreflight", () => {
    const sampleChangelog = [
        "# @alpacahq/alpaca-trade-api",
        "",
        "## 6.3.1",
        "",
        "### Patch Changes",
        "",
        "- Fix release flow.",
    ].join("\n");

    it("accepts a normal Changesets release bump when beforeSha advanced package.json, npm latest is lower, and tag is absent", async () => {
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith(`/contents/package.json?ref=${BEFORE_SHA}`)) {
                return githubContentsJson({ version: "6.3.0" });
            }
            if (
                url === "https://registry.npmjs.org/@alpacahq%2Falpaca-trade-api"
            ) {
                return jsonResponse({
                    "dist-tags": { latest: "6.3.0" },
                    versions: { "6.3.0": {} },
                });
            }
            if (url.endsWith("/git/ref/tags/v6.3.1")) {
                return jsonResponse({ message: "Not Found" }, 404);
            }
            return jsonResponse({ message: `Unexpected ${url}` }, 500);
        };

        await expect(
            verifyReleasePreflight({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                beforeSha: BEFORE_SHA,
                version: "6.3.1",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).resolves.toEqual({
            version: "6.3.1",
            tag: "v6.3.1",
            compareSha: BEFORE_SHA,
            existingTagMatchedSha: false,
        });
    });

    it("falls back to commits/<sha> first parent when beforeSha is omitted and accepts an existing matching tag", async () => {
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith(`/commits/${SAMPLE_SHA}`)) {
                return jsonResponse({ parents: [{ sha: BEFORE_SHA }] });
            }
            if (url.endsWith(`/contents/package.json?ref=${BEFORE_SHA}`)) {
                return githubContentsJson({ version: "6.3.0" });
            }
            if (
                url === "https://registry.npmjs.org/@alpacahq%2Falpaca-trade-api"
            ) {
                return jsonResponse({
                    "dist-tags": { latest: "6.3.0" },
                    versions: { "6.3.0": {} },
                });
            }
            if (url.endsWith("/git/ref/tags/v6.3.1")) {
                return jsonResponse({
                    ref: "refs/tags/v6.3.1",
                    object: { type: "commit", sha: SAMPLE_SHA },
                });
            }
            return jsonResponse({ message: `Unexpected ${url}` }, 500);
        };

        await expect(
            verifyReleasePreflight({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                version: "6.3.1",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).resolves.toEqual({
            version: "6.3.1",
            tag: "v6.3.1",
            compareSha: BEFORE_SHA,
            existingTagMatchedSha: true,
        });
    });

    it("rejects commits that did not advance package.json version", async () => {
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith(`/contents/package.json?ref=${BEFORE_SHA}`)) {
                return githubContentsJson({ version: "6.3.1" });
            }
            return jsonResponse({ message: `Unexpected ${url}` }, 500);
        };

        await expect(
            verifyReleasePreflight({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                beforeSha: BEFORE_SHA,
                version: "6.3.1",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).rejects.toThrow(/did not advance package\.json version \(6\.3\.1 -> 6\.3\.1\)/);
    });

    it("rejects versions that do not advance npm dist-tag latest", async () => {
        const olderChangelog = "# Changelog\n\n## 6.2.1\n\n- Patch\n";
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith(`/contents/package.json?ref=${BEFORE_SHA}`)) {
                return githubContentsJson({ version: "6.2.0" });
            }
            if (
                url === "https://registry.npmjs.org/@alpacahq%2Falpaca-trade-api"
            ) {
                return jsonResponse({
                    "dist-tags": { latest: "6.3.0" },
                    versions: { "6.2.0": {}, "6.3.0": {} },
                });
            }
            return jsonResponse({ message: `Unexpected ${url}` }, 500);
        };

        await expect(
            verifyReleasePreflight({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                beforeSha: BEFORE_SHA,
                version: "6.2.1",
                changelog: olderChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).rejects.toThrow(/because npm latest is already 6\.3\.0/);
    });

    it("fails when refs/tags/v<version> already points to a different commit", async () => {
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith(`/contents/package.json?ref=${BEFORE_SHA}`)) {
                return githubContentsJson({ version: "6.3.0" });
            }
            if (
                url === "https://registry.npmjs.org/@alpacahq%2Falpaca-trade-api"
            ) {
                return jsonResponse({
                    "dist-tags": { latest: "6.3.0" },
                    versions: { "6.3.0": {} },
                });
            }
            if (url.endsWith("/git/ref/tags/v6.3.1")) {
                return jsonResponse({
                    ref: "refs/tags/v6.3.1",
                    object: { type: "commit", sha: OTHER_SHA },
                });
            }
            return jsonResponse({ message: `Unexpected ${url}` }, 500);
        };

        await expect(
            verifyReleasePreflight({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                beforeSha: BEFORE_SHA,
                version: "6.3.1",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).rejects.toThrow(
            `Git tag v6.3.1 already exists in alpacahq/alpaca-trade-api-js pointing to ${OTHER_SHA} (expected ${SAMPLE_SHA}).`,
        );
    });
});

describe("reconcileAndVerifyRelease", () => {
    const sampleChangelog = [
        "# @alpacahq/alpaca-trade-api",
        "",
        "## 6.3.0",
        "",
        "### Minor Changes",
        "",
        "- Release notes for 6.3.0 with {owner}/{repo} literal placeholders.",
    ].join("\n");

    it("verifies live npm SLSA provenance (with transient 404 propagation retry) and creates git tag and GitHub Release on normal publish (published=true)", async () => {
        let npmVersionCalls = 0;
        let attestationCalls = 0;
        let releasePayload: Record<string, unknown> | undefined;

        const fetchImpl = async (
            input: string | URL | Request,
            init?: RequestInit,
        ) => {
            const url = String(input);
            const method = (init?.method ?? "GET").toUpperCase();

            if (
                url ===
                "https://registry.npmjs.org/@alpacahq%2Falpaca-trade-api/6.3.0"
            ) {
                npmVersionCalls += 1;
                if (npmVersionCalls < 2) {
                    return jsonResponse("not replicated yet", 404);
                }
                return jsonResponse(npmVersionMetadata());
            }
            if (
                url ===
                "https://registry.npmjs.org/-/npm/v1/attestations/@alpacahq%2Falpaca-trade-api@6.3.0"
            ) {
                attestationCalls += 1;
                if (attestationCalls < 2) {
                    return jsonResponse("not replicated yet", 404);
                }
                return jsonResponse(buildSlsaAttestationBundle());
            }
            if (method === "GET" && url.endsWith("/git/ref/tags/v6.3.0")) {
                return jsonResponse({ message: "Not Found" }, 404);
            }
            if (method === "POST" && url.endsWith("/git/refs")) {
                const payload = JSON.parse(String(init?.body));
                expect(payload).toEqual({
                    ref: "refs/tags/v6.3.0",
                    sha: SAMPLE_SHA,
                });
                return jsonResponse(
                    {
                        ref: "refs/tags/v6.3.0",
                        object: { type: "commit", sha: SAMPLE_SHA },
                    },
                    201,
                );
            }
            if (method === "GET" && url.endsWith("/releases/tags/v6.3.0")) {
                return jsonResponse({ message: "Not Found" }, 404);
            }
            if (method === "POST" && url.endsWith("/releases")) {
                releasePayload = JSON.parse(String(init?.body));
                return jsonResponse(
                    { tag_name: "v6.3.0", draft: false },
                    201,
                );
            }
            return jsonResponse(
                { message: `Unexpected ${method} ${url}` },
                500,
            );
        };

        await expect(
            reconcileAndVerifyRelease({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                published: "true",
                version: "6.3.0",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
                npmPropagationRetries: 3,
            }),
        ).resolves.toEqual({
            tag: "v6.3.0",
            createdTag: true,
            createdRelease: true,
        });

        expect(npmVersionCalls).toBe(2);
        expect(attestationCalls).toBe(2);
        expect(releasePayload).toEqual({
            tag_name: "v6.3.0",
            target_commitish: SAMPLE_SHA,
            name: "v6.3.0",
            body: "### Minor Changes\n\n- Release notes for 6.3.0 with {owner}/{repo} literal placeholders.",
            draft: false,
            prerelease: false,
        });
    });

    it("verifies existing tag SHA and non-draft release idempotently without mutating", async () => {
        const requests: Array<{ method: string; url: string }> = [];
        const fetchImpl = async (
            input: string | URL | Request,
            init?: RequestInit,
        ) => {
            const url = String(input);
            const method = (init?.method ?? "GET").toUpperCase();
            requests.push({ method, url });

            if (
                url ===
                "https://registry.npmjs.org/@alpacahq%2Falpaca-trade-api/6.3.0"
            ) {
                return jsonResponse(npmVersionMetadata());
            }
            if (
                url ===
                "https://registry.npmjs.org/-/npm/v1/attestations/@alpacahq%2Falpaca-trade-api@6.3.0"
            ) {
                return jsonResponse(buildSlsaAttestationBundle());
            }
            if (url.endsWith("/git/ref/tags/v6.3.0")) {
                return jsonResponse({
                    ref: "refs/tags/v6.3.0",
                    object: { type: "commit", sha: SAMPLE_SHA },
                });
            }
            if (url.endsWith("/releases/tags/v6.3.0")) {
                return jsonResponse({
                    tag_name: "v6.3.0",
                    draft: false,
                });
            }
            return jsonResponse({ message: "Unexpected" }, 500);
        };

        await expect(
            reconcileAndVerifyRelease({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                published: "true",
                version: "6.3.0",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).resolves.toEqual({
            tag: "v6.3.0",
            createdTag: false,
            createdRelease: false,
        });
        expect(requests.map((r) => r.method)).toEqual([
            "GET",
            "GET",
            "GET",
            "GET",
        ]);
    });

    it("fails closed when the git tag points to a different commit than github.sha", async () => {
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
            if (
                url ===
                "https://registry.npmjs.org/@alpacahq%2Falpaca-trade-api/6.3.0"
            ) {
                return jsonResponse(npmVersionMetadata());
            }
            if (
                url ===
                "https://registry.npmjs.org/-/npm/v1/attestations/@alpacahq%2Falpaca-trade-api@6.3.0"
            ) {
                return jsonResponse(buildSlsaAttestationBundle());
            }
            if (url.endsWith("/git/ref/tags/v6.3.0")) {
                return jsonResponse({
                    ref: "refs/tags/v6.3.0",
                    object: { type: "commit", sha: OTHER_SHA },
                });
            }
            return jsonResponse({ message: "Unexpected" }, 500);
        };

        await expect(
            reconcileAndVerifyRelease({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                published: "true",
                version: "6.3.0",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).rejects.toThrow(
            `Git tag v6.3.0 points to ${OTHER_SHA}, expected ${SAMPLE_SHA}.`,
        );
    });

    it("dereferences annotated tags before comparing the target commit SHA", async () => {
        const annotatedTagObjectSha =
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
            if (
                url ===
                "https://registry.npmjs.org/@alpacahq%2Falpaca-trade-api/6.3.0"
            ) {
                return jsonResponse(npmVersionMetadata());
            }
            if (
                url ===
                "https://registry.npmjs.org/-/npm/v1/attestations/@alpacahq%2Falpaca-trade-api@6.3.0"
            ) {
                return jsonResponse(buildSlsaAttestationBundle());
            }
            if (url.endsWith("/git/ref/tags/v6.3.0")) {
                return jsonResponse({
                    ref: "refs/tags/v6.3.0",
                    object: { type: "tag", sha: annotatedTagObjectSha },
                });
            }
            if (url.endsWith(`/git/tags/${annotatedTagObjectSha}`)) {
                return jsonResponse({
                    object: { type: "commit", sha: SAMPLE_SHA },
                });
            }
            if (url.endsWith("/releases/tags/v6.3.0")) {
                return jsonResponse({ tag_name: "v6.3.0", draft: false });
            }
            return jsonResponse({ message: "Unexpected" }, 500);
        };

        await expect(
            reconcileAndVerifyRelease({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                published: "true",
                version: "6.3.0",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).resolves.toEqual({
            tag: "v6.3.0",
            createdTag: false,
            createdRelease: false,
        });
    });

    it("fails closed when the version remains absent on npm after propagation retries and logs scan-wait progress", async () => {
        const logs: string[] = [];
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
            if (url.startsWith("https://registry.npmjs.org/")) {
                return jsonResponse("version not found", 404);
            }
            return jsonResponse({ message: "Unexpected" }, 500);
        };

        await expect(
            reconcileAndVerifyRelease({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                published: "true",
                version: "6.3.0",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
                npmPropagationRetries: 2,
                logger: (message: string) => {
                    logs.push(message);
                },
            }),
        ).rejects.toThrow(
            /@alpacahq\/alpaca-trade-api@6\.3\.0 is not published on npm after 2 retries \(published=true; npm publish-time scan may still be pending\)/,
        );
        expect(logs).toEqual([
            "Waiting for @alpacahq/alpaca-trade-api@6.3.0 on npm (npm publish-time scan or propagation pending; retry 1/2 in 0s)...",
            "Waiting for @alpacahq/alpaca-trade-api@6.3.0 on npm (npm publish-time scan or propagation pending; retry 2/2 in 0s)...",
        ]);
    });

    it("caps attestation 404 polling at 12 retries even when npmPropagationRetries is 80 and performs no GitHub writes", async () => {
        let attestationCalls = 0;
        let githubWriteCalls = 0;
        const logs: string[] = [];

        const fetchImpl = async (
            input: string | URL | Request,
            init?: RequestInit,
        ) => {
            const url = String(input);
            const method = (init?.method ?? "GET").toUpperCase();

            if (url.startsWith("https://api.github.com/") && method !== "GET") {
                githubWriteCalls += 1;
            }
            if (
                url ===
                "https://registry.npmjs.org/@alpacahq%2Falpaca-trade-api/6.3.0"
            ) {
                return jsonResponse(npmVersionMetadata());
            }
            if (
                url ===
                "https://registry.npmjs.org/-/npm/v1/attestations/@alpacahq%2Falpaca-trade-api@6.3.0"
            ) {
                attestationCalls += 1;
                return jsonResponse({ error: "Not found" }, 404);
            }
            return jsonResponse({ message: `Unexpected ${url}` }, 500);
        };

        await expect(
            reconcileAndVerifyRelease({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                published: "true",
                version: "6.3.0",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
                npmPropagationRetries: 80,
                logger: (message: string) => {
                    logs.push(message);
                },
            }),
        ).rejects.toThrow(
            /Failed to fetch npm provenance attestations for @alpacahq\/alpaca-trade-api@6\.3\.0 \(404\)/,
        );
        expect(attestationCalls).toBe(13);
        expect(githubWriteCalls).toBe(0);
        expect(logs).toHaveLength(12);
        expect(logs[0]).toContain("retry 1/12");
        expect(logs[11]).toContain("retry 12/12");
    });

    it("bounds combined npm polling to the shared wall-clock budget when requests are slow", async () => {
        let elapsedMs = 0;
        let npmVersionCalls = 0;
        let attestationCalls = 0;
        let githubWriteCalls = 0;

        const now = () => elapsedMs;
        const sleepImpl = async (ms: number) => {
            elapsedMs += ms;
        };

        const fetchImpl = async (
            input: string | URL | Request,
            init?: RequestInit,
        ) => {
            const url = String(input);
            const method = (init?.method ?? "GET").toUpperCase();
            if (url.startsWith("https://api.github.com/") && method !== "GET") {
                githubWriteCalls += 1;
            }
            // Simulate 2s network latency on every npm request.
            elapsedMs += 2_000;
            if (
                url ===
                "https://registry.npmjs.org/@alpacahq%2Falpaca-trade-api/6.3.0"
            ) {
                npmVersionCalls += 1;
                if (npmVersionCalls === 70) {
                    return jsonResponse(npmVersionMetadata());
                }
                return jsonResponse("version not found", 404);
            }
            if (
                url ===
                "https://registry.npmjs.org/-/npm/v1/attestations/@alpacahq%2Falpaca-trade-api@6.3.0"
            ) {
                attestationCalls += 1;
                return jsonResponse({ error: "Not found" }, 404);
            }
            return jsonResponse({ message: `Unexpected ${url}` }, 500);
        };

        await expect(
            reconcileAndVerifyRelease({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                published: "true",
                version: "6.3.0",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                npmPropagationRetries: 80,
                npmPropagationDelayMs: 5_000,
                npmPollTimeoutMs: 20 * 60 * 1_000,
                now,
                sleepImpl,
            }),
        ).rejects.toThrow(
            /Failed to fetch npm provenance attestations for @alpacahq\/alpaca-trade-api@6\.3\.0 \(404\)/,
        );
        expect(npmVersionCalls).toBe(70);
        expect(attestationCalls).toBe(4);
        expect(elapsedMs).toBeLessThanOrEqual(20 * 60 * 1_000);
        expect(githubWriteCalls).toBe(0);
    });

    it("fails closed when npm metadata lacks SLSA v1.0 provenance", async () => {
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
            if (url.startsWith("https://registry.npmjs.org/")) {
                return jsonResponse({
                    version: "6.3.0",
                    dist: { attestations: null },
                });
            }
            return jsonResponse({ message: "Unexpected" }, 500);
        };

        await expect(
            reconcileAndVerifyRelease({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                published: "true",
                version: "6.3.0",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).rejects.toThrow(
            /missing expected version metadata or SLSA v1\.0 provenance/,
        );
    });

    it("fails closed when SLSA provenance gitCommit, workflow, or subject digest does not match", async () => {
        const mismatchCases = [
            {
                attestation: buildSlsaAttestationBundle({
                    gitCommit: OTHER_SHA,
                }),
                expectedError: /SLSA provenance gitCommit does not match/,
            },
            {
                attestation: buildSlsaAttestationBundle({
                    workflowPath: ".github/workflows/docs.yaml",
                }),
                expectedError: /SLSA provenance workflow mismatch/,
            },
            {
                attestation: buildSlsaAttestationBundle({
                    repository: "https://github.com/example/other-repo",
                }),
                expectedError: /SLSA provenance workflow mismatch/,
            },
            {
                attestation: buildSlsaAttestationBundle({
                    sha512: "cd".repeat(64),
                }),
                expectedError:
                    /SLSA provenance subject sha512 digest does not match/,
            },
        ];

        for (const { attestation, expectedError } of mismatchCases) {
            const fetchImpl = async (input: string | URL | Request) => {
                const url = String(input);
                if (
                    url ===
                    "https://registry.npmjs.org/@alpacahq%2Falpaca-trade-api/6.3.0"
                ) {
                    return jsonResponse(npmVersionMetadata());
                }
                if (
                    url ===
                    "https://registry.npmjs.org/-/npm/v1/attestations/@alpacahq%2Falpaca-trade-api@6.3.0"
                ) {
                    return jsonResponse(attestation);
                }
                return jsonResponse({ message: `Unexpected ${url}` }, 500);
            };

            await expect(
                reconcileAndVerifyRelease({
                    repository: "alpacahq/alpaca-trade-api-js",
                    sha: SAMPLE_SHA,
                    published: "true",
                    version: "6.3.0",
                    changelog: sampleChangelog,
                    githubToken: "ghs_test",
                    fetchImpl,
                    retryDelayMs: 0,
                }),
            ).rejects.toThrow(expectedError);
        }
    });
});

describe("release workflow and documentation invariants", () => {
    it("enforces hardened 5-job OIDC Trusted Publishing and zero-dependency guard invariants", () => {
        const workflow = readFileSync(
            resolve(projectRoot, ".github/workflows/release.yaml"),
            "utf8",
        );
        const guardsSource = readFileSync(
            resolve(projectRoot, "scripts/release-guards.mjs"),
            "utf8",
        );
        const packageJson = JSON.parse(
            readFileSync(resolve(projectRoot, "package.json"), "utf8"),
        );
        const agents = readFileSync(resolve(projectRoot, "AGENTS.md"), "utf8");

        const importedSpecifiers = [
            ...guardsSource.matchAll(
                /(?:from\s+|import\s*\()\s*["']([^"']+)["']/g,
            ),
        ].map(([, spec]) => spec);
        expect(importedSpecifiers.length).toBeGreaterThan(0);
        for (const spec of importedSpecifiers) {
            expect(spec.startsWith("node:")).toBe(true);
        }

        expect(workflow).toMatch(/^permissions:\s*\{\}/m);
        expect(workflow).not.toMatch(
            /NPM_KEY|NPM_TOKEN|NODE_AUTH_TOKEN|registry-url/,
        );

        const usesMatches = [...workflow.matchAll(/^\s*uses:\s*(\S+)/gm)].map(
            ([, target]) => target,
        );
        expect(usesMatches.length).toBeGreaterThanOrEqual(14);
        for (const target of usesMatches) {
            expect(target).toMatch(/^[^@]+@[0-9a-f]{40}$/);
        }

        const checkoutCount = (workflow.match(/actions\/checkout@/g) ?? [])
            .length;
        const persistFalseCount = (
            workflow.match(/persist-credentials:\s*false/g) ?? []
        ).length;
        expect(checkoutCount).toBe(5);
        expect(persistFalseCount).toBe(5);

        const setupNodeCount = (workflow.match(/actions\/setup-node@/g) ?? [])
            .length;
        const cacheDisabledCount = (
            workflow.match(/package-manager-cache:\s*false/g) ?? []
        ).length;
        expect(setupNodeCount).toBe(5);
        expect(cacheDisabledCount).toBe(5);

        const ignoreScriptsInstallCount = (
            workflow.match(/run:\s*npm ci --ignore-scripts/g) ?? []
        ).length;
        expect(ignoreScriptsInstallCount).toBe(4);
        expect(
            (workflow.match(/NPM_CONFIG_IGNORE_SCRIPTS:\s*"true"/g) ?? [])
                .length,
        ).toBe(2);
        expect(workflow).toContain('NPM_CONFIG_PROVENANCE: "true"');
        expect(workflow).toContain("push-git-tags: false");
        expect(workflow).toContain("create-github-releases: false");
        expect(workflow).toContain("environment: npm-publish");
        expect(
            (
                workflow.match(
                    /run:\s*node scripts\/release-guards\.mjs verify-environment/g,
                ) ?? []
            ).length,
        ).toBe(2);
        expect(workflow).toContain(
            "run: node scripts/release-guards.mjs verify-release-preflight",
        );
        expect(workflow).toContain(
            "run: node scripts/release-guards.mjs reconcile-release",
        );
        expect((workflow.match(/id-token:\s*write/g) ?? []).length).toBe(1);

        const publishSection = workflow.slice(
            workflow.indexOf("\n  publish:\n"),
            workflow.indexOf("\n  reconcile:\n"),
        );
        const reconcileSection = workflow.slice(
            workflow.indexOf("\n  reconcile:\n"),
        );
        expect(publishSection).toContain("contents: read");
        expect(publishSection).not.toContain("contents: write");
        expect(reconcileSection).toContain("timeout-minutes: 25");
        expect(reconcileSection).toContain("contents: write");
        expect(reconcileSection).not.toContain("id-token:");
        expect(reconcileSection).not.toContain("environment:");
        expect(reconcileSection).not.toContain("npm ci");

        expect(guardsSource).toContain(
            "DEFAULT_NPM_POLL_TIMEOUT_MS = 20 * 60 * 1_000",
        );
        expect(guardsSource).toContain("DEFAULT_NPM_PROPAGATION_RETRIES = 80");
        expect(guardsSource).toContain(
            "MAX_NPM_PROPAGATION_STEP_DELAY_MS = 15_000",
        );
        expect(guardsSource).toContain("DEFAULT_NPM_ATTESTATION_RETRIES = 12");

        expect(packageJson.scripts.release).toBeUndefined();
        expect(agents).not.toContain("npm run release");
        expect(agents).toContain("Trusted Publishing");
    });
});
