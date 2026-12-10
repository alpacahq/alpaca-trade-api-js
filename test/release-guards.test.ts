import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
    extractChangelogSection,
    reconcileAndVerifyRelease,
    verifyPublishEnvironment,
} from "../scripts/release-guards.mjs";

const projectRoot = resolve(import.meta.dirname, "..");
const SAMPLE_SHA = "1c0e37dfd48143c501ddf46c4524785e593d232d";
const OTHER_SHA = "f559f062149049777864313f1e25ccf9f8cea685";

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

describe("verifyPublishEnvironment", () => {
    it("accepts a custom deployment branch policy restricted solely to branch master", async () => {
        const calls: string[] = [];
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
            calls.push(url);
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
    });

    it("fails closed when the npm-publish environment does not exist yet", async () => {
        const fetchImpl = async () => jsonResponse({ message: "Not Found" }, 404);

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
    it("extracts the exact version section while ignoring ## inside fenced code blocks", async () => {
        const changelog = [
            "# @alpacahq/alpaca-trade-api",
            "",
            "## 6.3.0",
            "",
            "### Minor Changes",
            "",
            "- Added strict SSE validation.",
            "",
            "```markdown",
            "## 6.2.99-not-a-real-heading",
            "```",
            "",
            "## 6.2.0",
            "",
            "### Minor Changes",
            "",
            "- Older entry.",
        ].join("\n");

        await expect(extractChangelogSection(changelog, "6.3.0")).resolves.toBe(
            [
                "### Minor Changes",
                "",
                "- Added strict SSE validation.",
                "",
                "```markdown",
                "## 6.2.99-not-a-real-heading",
                "```",
            ].join("\n"),
        );
    });

    it("throws when the requested version heading is absent", async () => {
        await expect(
            extractChangelogSection("# Changelog\n\n## 6.2.0\n\n- Entry\n", "6.3.0"),
        ).rejects.toThrow(/Missing "## 6.3.0" section/);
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

    it("verifies existing tag SHA and non-draft release on normal publish without mutating", async () => {
        const requests: Array<{ method: string; url: string }> = [];
        const fetchImpl = async (
            input: string | URL | Request,
            init?: RequestInit,
        ) => {
            const url = String(input);
            const method = (init?.method ?? "GET").toUpperCase();
            requests.push({ method, url });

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
        expect(requests.map((r) => r.method)).toEqual(["GET", "GET"]);
    });

    it("fails closed when the git tag points to a different commit than github.sha", async () => {
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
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
        const annotatedTagObjectSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const fetchImpl = async (input: string | URL | Request) => {
            const url = String(input);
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

    it("fails closed on rerun when published=false and the version is not live on npm", async () => {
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
                published: "false",
                version: "6.3.0",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).rejects.toThrow(
            /@alpacahq\/alpaca-trade-api@6\.3\.0 is not published on npm/,
        );
    });

    it("fails closed on rerun when npm metadata lacks SLSA v1.0 provenance", async () => {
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
                published: "false",
                version: "6.3.0",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).rejects.toThrow(/missing expected version metadata or SLSA v1\.0 provenance/);
    });

    it("reconciles missing git tag and GitHub Release idempotently on rerun after verified npm publish", async () => {
        let tagCreated = false;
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
                return jsonResponse({
                    version: "6.3.0",
                    dist: {
                        attestations: {
                            provenance: {
                                predicateType: "https://slsa.dev/provenance/v1",
                            },
                        },
                    },
                });
            }
            if (method === "GET" && url.endsWith("/git/ref/tags/v6.3.0")) {
                return tagCreated
                    ? jsonResponse({
                          ref: "refs/tags/v6.3.0",
                          object: { type: "commit", sha: SAMPLE_SHA },
                      })
                    : jsonResponse({ message: "Not Found" }, 404);
            }
            if (method === "POST" && url.endsWith("/git/refs")) {
                const payload = JSON.parse(String(init?.body));
                expect(payload).toEqual({
                    ref: "refs/tags/v6.3.0",
                    sha: SAMPLE_SHA,
                });
                tagCreated = true;
                return jsonResponse({ ref: "refs/tags/v6.3.0" }, 201);
            }
            if (method === "GET" && url.endsWith("/releases/tags/v6.3.0")) {
                return releasePayload
                    ? jsonResponse({
                          tag_name: releasePayload.tag_name,
                          draft: releasePayload.draft,
                      })
                    : jsonResponse({ message: "Not Found" }, 404);
            }
            if (method === "POST" && url.endsWith("/releases")) {
                releasePayload = JSON.parse(String(init?.body));
                return jsonResponse(
                    { tag_name: "v6.3.0", draft: false },
                    201,
                );
            }
            return jsonResponse({ message: `Unexpected ${method} ${url}` }, 500);
        };

        await expect(
            reconcileAndVerifyRelease({
                repository: "alpacahq/alpaca-trade-api-js",
                sha: SAMPLE_SHA,
                published: "false",
                version: "6.3.0",
                changelog: sampleChangelog,
                githubToken: "ghs_test",
                fetchImpl,
                retryDelayMs: 0,
            }),
        ).resolves.toEqual({
            tag: "v6.3.0",
            createdTag: true,
            createdRelease: true,
        });

        expect(releasePayload).toEqual({
            tag_name: "v6.3.0",
            target_commitish: SAMPLE_SHA,
            name: "v6.3.0",
            body: "### Minor Changes\n\n- Release notes for 6.3.0 with {owner}/{repo} literal placeholders.",
            draft: false,
            prerelease: false,
        });
    });
});

describe("release workflow and documentation invariants", () => {
    it("enforces hardened OIDC Trusted Publishing invariants in .github/workflows/release.yaml", () => {
        const workflow = readFileSync(
            resolve(projectRoot, ".github/workflows/release.yaml"),
            "utf8",
        );
        const packageJson = JSON.parse(
            readFileSync(resolve(projectRoot, "package.json"), "utf8"),
        );
        const agents = readFileSync(resolve(projectRoot, "AGENTS.md"), "utf8");

        expect(workflow).toMatch(/^permissions:\s*\{\}/m);
        expect(workflow).not.toMatch(/NPM_KEY|NPM_TOKEN|NODE_AUTH_TOKEN|registry-url/);

        const usesMatches = [...workflow.matchAll(/^\s*uses:\s*(\S+)/gm)].map(
            ([, target]) => target,
        );
        expect(usesMatches.length).toBeGreaterThanOrEqual(12);
        for (const target of usesMatches) {
            expect(target).toMatch(/^[^@]+@[0-9a-f]{40}$/);
        }

        const checkoutCount = (workflow.match(/actions\/checkout@/g) ?? []).length;
        const persistFalseCount = (
            workflow.match(/persist-credentials:\s*false/g) ?? []
        ).length;
        expect(checkoutCount).toBe(4);
        expect(persistFalseCount).toBe(4);

        const setupNodeCount = (workflow.match(/actions\/setup-node@/g) ?? [])
            .length;
        const cacheDisabledCount = (
            workflow.match(/package-manager-cache:\s*false/g) ?? []
        ).length;
        expect(setupNodeCount).toBe(4);
        expect(cacheDisabledCount).toBe(4);

        const ignoreScriptsInstallCount = (
            workflow.match(/run:\s*npm ci --ignore-scripts/g) ?? []
        ).length;
        expect(ignoreScriptsInstallCount).toBe(4);
        expect(workflow).toContain('NPM_CONFIG_IGNORE_SCRIPTS: "true"');
        expect(workflow).toContain('NPM_CONFIG_PROVENANCE: "true"');
        expect(workflow).toContain("environment: npm-publish");
        expect(workflow).toContain(
            "run: node scripts/release-guards.mjs verify-environment",
        );
        expect(workflow).toContain(
            "run: node scripts/release-guards.mjs reconcile-release",
        );
        expect((workflow.match(/id-token:\s*write/g) ?? []).length).toBe(1);

        expect(packageJson.scripts.release).toBeUndefined();
        expect(agents).not.toContain("npm run release");
        expect(agents).toContain("Trusted Publishing");
    });
});
