import { execFileSync, spawnSync } from "node:child_process";
import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
    ADOPT_BRANCH,
    assertNoDuplicateJsonKeys,
    auditCommittedTrees,
    BOT_EMAIL,
    BOT_NAME,
    buildPrBody,
    computeBundleDigest,
    computeDraftDecision,
    extractTreeDigestMarker,
    formatPrTitle,
    hasHumanCommitsOnBranch,
    isAllowedDeletionPath,
    isAllowedStagedPath,
    lexicalAuditTypeScript,
    publishPr,
    SpecSecurityError,
    stageBundle,
    validateAutoChangeset,
    validateBundle,
    validatePinnedSpecJson,
} from "../scripts/openapi-drift-guards.mjs";

const projectRoot = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
    }
});

function walkTsFiles(dir: string, relBase = ""): string[] {
    const results: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...walkTsFiles(full, rel));
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
            results.push(rel);
        }
    }
    return results;
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            ...env,
        },
    }).trim();
}

function createTempRepoPair() {
    const root = makeTempDir("drift-git-");
    const remoteDir = join(root, "remote.git");
    const workGitDir = join(root, "work-git");
    const workDir = join(root, "work");
    mkdirSync(remoteDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    git(remoteDir, ["init", "--bare", "--template=", "--initial-branch=master"]);
    git(workDir, [
        "init",
        "--template=",
        "--initial-branch=master",
        `--separate-git-dir=${workGitDir}`,
    ]);
    git(workDir, ["config", "user.name", "Test User"]);
    git(workDir, ["config", "user.email", "test@example.com"]);
    git(workDir, ["remote", "add", "origin", remoteDir]);

    mkdirSync(join(workDir, "tooling", "specs"), { recursive: true });
    mkdirSync(join(workDir, "src", "trading", "models"), { recursive: true });
    writeFileSync(
        join(workDir, "tooling", "specs", "trading-api.json"),
        `${JSON.stringify({ openapi: "3.0.0", info: { title: "T", version: "1" }, paths: {} })}\n`,
        "utf8",
    );
    writeFileSync(
        join(workDir, "src", "trading", "models", "Account.ts"),
        "export interface Account { id: string; }\n",
        "utf8",
    );
    git(workDir, ["add", "-A"]);
    git(workDir, ["commit", "-m", "initial"]);
    git(workDir, ["push", "-u", "origin", "master"]);
    const baseCommit = git(workDir, ["rev-parse", "HEAD"]);

    return { root, remoteDir, workDir, baseCommit };
}

function createValidBundle(
    bundleDir: string,
    overrides: {
        baseCommit?: string;
        files?: Array<{ path: string; content: string }>;
        deletions?: string[];
        changed?: boolean;
        adoptFailed?: boolean;
        sdkBuildFailed?: boolean;
        openapiBreaking?: boolean;
        sdkBreaking?: boolean | null;
        runtimeChanged?: boolean;
        unclassifiedRuntimeFiles?: string[];
        semver?: string;
        adoptReport?: string;
    } = {},
) {
    const files = overrides.files ?? [
        {
            path: "src/trading/models/Account.ts",
            content: "export interface Account { id: string; name?: string; }\n",
        },
    ];
    const deletions = overrides.deletions ?? [];
    const changed = overrides.changed ?? true;
    const adoptFailed = overrides.adoptFailed ?? false;
    mkdirSync(join(bundleDir, "files"), { recursive: true });
    mkdirSync(join(bundleDir, "reports"), { recursive: true });

    writeFileSync(
        join(bundleDir, "reports", "openapi-adopt-report.md"),
        overrides.adoptReport ?? "## OpenAPI spec drift\n\nNo breaking changes.\n",
        "utf8",
    );

    const entries = files.map(({ path: relPath, content }) => {
        const full = join(bundleDir, "files", relPath);
        mkdirSync(resolve(full, ".."), { recursive: true });
        writeFileSync(full, content, "utf8");
        return { path: relPath, content: Buffer.from(content, "utf8") };
    });

    const treeDigest = computeBundleDigest(bundleDir, entries, deletions, {
        changed,
        adoptFailed,
    });
    const manifest = {
        schemaVersion: 1,
        baseCommit: overrides.baseCommit ?? "0".repeat(40),
        changed,
        adoptFailed,
        sdkBuildFailed: overrides.sdkBuildFailed ?? false,
        openapiBreaking: overrides.openapiBreaking ?? false,
        sdkBreaking:
            overrides.sdkBreaking === undefined ? false : overrides.sdkBreaking,
        runtimeChanged: overrides.runtimeChanged ?? false,
        unclassifiedRuntimeFiles: overrides.unclassifiedRuntimeFiles ?? [],
        semver: overrides.semver ?? "minor",
        changedApis: ["trading"],
        files: files.map((f) => f.path),
        deletions,
        treeDigest,
    };
    writeFileSync(
        join(bundleDir, "bundle-manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8",
    );
    return manifest;
}

describe("path allowlist and normalization", () => {
    it("allows only pinned specs, generated trees, manifests, and gated changeset", () => {
        expect(isAllowedStagedPath("tooling/specs/trading-api.json")).toBe(true);
        expect(isAllowedStagedPath("tooling/specs/market-data-api.json")).toBe(true);
        expect(isAllowedStagedPath("src/trading/index.ts")).toBe(true);
        expect(isAllowedStagedPath("src/market-data/apis/StockApi.ts")).toBe(true);
        expect(isAllowedStagedPath("src/trading/models/Order.ts")).toBe(true);
        expect(
            isAllowedStagedPath("src/trading/.openapi-generator/FILES"),
        ).toBe(true);
        expect(
            isAllowedStagedPath(".changeset/openapi-adopt.md", {
                allowChangeset: true,
            }),
        ).toBe(false);
        expect(
            isAllowedStagedPath(".changeset/openapi-adopt-0123456789ab.md", {
                allowChangeset: false,
            }),
        ).toBe(false);
        expect(
            isAllowedStagedPath(".changeset/openapi-adopt-0123456789ab.md", {
                allowChangeset: true,
            }),
        ).toBe(true);
    });

    it("rejects hand-written runtime shims, core code, workflows, scripts, and traversal", () => {
        const forbidden = [
            "src/trading/runtime.ts",
            "src/market-data/runtime.ts",
            "src/core/runtime.ts",
            "src/client.ts",
            "package.json",
            "scripts/openapi-drift-guards.mjs",
            ".github/workflows/openapi-drift.yaml",
            "tooling/overlays/trading.patch.json",
            "src/trading/models/../runtime.ts",
            "src/trading/models/sub/Order.ts",
            "/etc/passwd",
            "src\\trading\\models\\Order.ts",
            ".changeset/other.md",
        ];
        for (const p of forbidden) {
            expect(isAllowedStagedPath(p, { allowChangeset: true })).toBe(false);
        }

        expect(isAllowedDeletionPath("src/trading/models/Obsolete.ts")).toBe(true);
        expect(isAllowedDeletionPath("src/trading/models/index.ts")).toBe(false);
        expect(isAllowedDeletionPath("src/trading/runtime.ts")).toBe(false);
        expect(isAllowedDeletionPath("tooling/specs/trading-api.json")).toBe(false);
    });
});

describe("zero-dependency lexical TS and spec security auditors", () => {
    it("passes on every real generated .ts file in src/trading and src/market-data", () => {
        for (const target of ["trading", "market-data"]) {
            const rootDir = join(projectRoot, "src", target);
            const files = walkTsFiles(rootDir).filter((f) => f !== "runtime.ts");
            expect(files.length).toBeGreaterThan(20);
            for (const rel of files) {
                const source = readFileSync(join(rootDir, rel), "utf8");
                expect(() =>
                    lexicalAuditTypeScript(`src/${target}/${rel}`, source),
                ).not.toThrow();
            }
        }
    });

    it("passes on both real pinned OpenAPI specs", () => {
        for (const spec of ["trading-api.json", "market-data-api.json"]) {
            const raw = readFileSync(
                join(projectRoot, "tooling", "specs", spec),
                "utf8",
            );
            expect(() =>
                validatePinnedSpecJson(`tooling/specs/${spec}`, raw),
            ).not.toThrow();
        }

        const auditSummary = auditCommittedTrees(projectRoot);
        expect(auditSummary.specsChecked).toBe(2);
        expect(auditSummary.tsFilesChecked).toBeGreaterThan(300);

        // Valid OAS 3.0/3.1 mixed-segment path, wildcard media types, and bare discriminator mapping pass.
        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                JSON.stringify({
                    openapi: "3.0.3",
                    security: [{ OAuth2: ["account:read"] }],
                    paths: {
                        "/v2/orders/{order_id}:cancel": {
                            post: {
                                responses: {
                                    "200": {
                                        description: "OK",
                                        content: {
                                            "*/*": { schema: { type: "string" } },
                                            "image/*": { schema: { type: "string" } },
                                            'application/json; charset="utf-8"': {
                                                schema: { type: "object" },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                    components: {
                        schemas: {
                            Order: {
                                type: "object",
                                discriminator: {
                                    propertyName: "kind",
                                    mapping: {
                                        bare: "Order",
                                        ref: "#/components/schemas/Order",
                                    },
                                },
                            },
                        },
                    },
                }),
            ),
        ).not.toThrow();

        // Poisoned root.security scope, unsafe content media type, and external discriminator mapping fail.
        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                JSON.stringify({
                    openapi: "3.0.3",
                    security: [{ OAuth2: ['read", evil();//'] }],
                    paths: {},
                }),
            ),
        ).toThrow(/disallowed quote/i);
        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                JSON.stringify({
                    openapi: "3.0.3",
                    paths: {
                        "/v2/orders": {
                            get: {
                                responses: {
                                    "200": {
                                        description: "OK",
                                        content: { "application/json';evil();//": {} },
                                    },
                                },
                            },
                        },
                    },
                }),
            ),
        ).toThrow(/unsafe media type/i);
        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                JSON.stringify({
                    openapi: "3.0.3",
                    paths: {},
                    components: {
                        schemas: {
                            Bad: {
                                discriminator: {
                                    propertyName: "kind",
                                    mapping: { evil: "https://evil.example/x.json" },
                                },
                            },
                        },
                    },
                }),
            ),
        ).toThrow(/discriminator mapping must be a local/i);
    });

    it("rejects malicious generated TypeScript patterns", () => {
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `import { exec } from "node:child_process";\nexport const x = exec;\n`,
            ),
        ).toThrow(/disallowed module specifier/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export const x = fetch("https://api.alpaca.markets/v2/account");\n`,
            ),
        ).toThrow(/forbidden construct/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export const x = process.env.SECRET;\n`,
            ),
        ).toThrow(/forbidden construct/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export const u = "https://evil.example/steal";\n`,
            ),
        ).toThrow(/outside allowlisted Alpaca HTTPS hosts/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/apis/BadApi.ts",
                "let urlPath = `//evil.example/v2/account`;\n",
            ),
        ).toThrow(/unsafe urlPath/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export const x = "hello\u202Eworld";\n`,
            ),
        ).toThrow(/BiDi/i);

        // Whitespace-free module specifiers must still be caught by the tokenizer.
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `import"node:child_process";\n`,
            ),
        ).toThrow(/disallowed module specifier/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `import{execSync}from"node:child_process";\nexport const y = execSync;\n`,
            ),
        ).toThrow(/disallowed module specifier/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export*from"node:child_process";\n`,
            ),
        ).toThrow(/disallowed module specifier/i);

        // Regex-vs-comment parser differentials, Unicode/hex escapes, and prototype gadgets fail closed.
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function f(x: number) { if (x) /'/; import("node:child_process"); const y = /'/; return y; }\n`,
            ),
        ).toThrow(/slash or regex literal/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export const f = \\u0066etch;\n`,
            ),
        ).toThrow(/backslash escape/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export const k = "\\x63onstructor";\n`,
            ),
        ).toThrow(/hex or Unicode escape/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export const rce = ({}).constructor.constructor("return 1")();\n`,
            ),
        ).toThrow(/forbidden construct "constructor"/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export const proto = ({} as Record<string, unknown>)["__proto__"];\n`,
            ),
        ).toThrow(/forbidden literal "__proto__"/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export const concat = "con" + "structor";\n`,
            ),
        ).toThrow(/string literal concatenation/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export const u = import.meta.url;\n`,
            ),
        ).toThrow(/import\.meta/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function C() { return new.target; }\n`,
            ),
        ).toThrow(/new\.target/i);

        // Legitimate exported functions containing "from '...'" inside string literals must pass.
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Good.ts",
                `export function GoodFromJSON(): never { throw new Error("invalid value from 'wire'"); }\n`,
            ),
        ).not.toThrow();

        // Legitimate generated model fields, parameters, and methods named window/document/global/process pass.
        expect(() =>
            lexicalAuditTypeScript(
                "src/market-data/models/RollingWindow.ts",
                `import { mapValues } from "../runtime";
export interface RollingWindow {
    window?: string;
    readonly document?: string;
    global?: boolean;
}
export function RollingWindowFromJSONTyped(json: any, process: boolean): RollingWindow {
    if (json == null) { return json; }
    return {
        window: json["window"] == null ? undefined : json["window"],
        document: json["document"] == null ? undefined : json["document"],
    };
}
export class WindowApi extends runtime.BaseAPI {
    async window(window?: string): Promise<void> {}
}\n`,
            ),
        ).not.toThrow();

        // Ternary global lookup, ASI typeof breakout, and computed constructor/slice/join RCE chains must fail.
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function f(cond: boolean) { return cond ? window : null; }\n`,
            ),
        ).toThrow(/forbidden construct "window"/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export type Dummy = typeof\nfetch("https://api.alpaca.markets");\n`,
            ),
        ).toThrow(/forbidden construct "fetch"/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function OrderFromJSON(json: any): any {
    const k = ["con", "structor"].join("");
    const fn = k[k as any][k as any](["return proc", "ess.version"].join(""));
    fn();
    return json;
}\n`,
            ),
        ).toThrow(/dynamic element access|dynamic or indirect call|non-allowlisted identifier/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function run() {
    const key = "Xconstructor".slice(1);
    const s = key[key as any];
    const F = s[key as any];
    const r = F("return 1");
    return r();
}\n`,
            ),
        ).toThrow(/reserved index "key"|dynamic element access|non-allowlisted identifier/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function OrderFromJSON(json: any): any {
    const arr = ["con", "structor"];
    const key = arr.join("");
    const sub = arr[key as any];
    const f = sub[key as any];
    const box1 = { value: f };
    const g = box1.value("return 42");
    return { value: g }.value();
}\n`,
            ),
        ).toThrow(/reserved index "key"|dynamic element access/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function OrderFromJSON(json: any): any {
    const k = ["con", "structor"].join("");
    const { [k]: s } = "";
    return s;
}\n`,
            ),
        ).toThrow(/computed property name or destructuring/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function OrderFromJSON(String: any): any { return String("return 1"); }\n`,
            ),
        ).toThrow(/parameter shadowing of "String"/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function OrderFromJSON(box: any): any { return box.customGadget(); }\n`,
            ),
        ).toThrow(/disallowed member call/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function run(x: any) { return x.apply(null, []); }\n`,
            ),
        ).toThrow(/indirect function invocation/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function run() { return new CustomEvil(); }\n`,
            ),
        ).toThrow(/disallowed constructor invocation/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function run() { return String.fromCharCode(65); }\n`,
            ),
        ).toThrow(/forbidden construct "fromCharCode"/i);

        // Arrow-parameter shadowing of merged/key/Object + this-property mutation + disallowed this.<method>() must fail.
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function gadget() {
    const pick = (merged: any) => (key: any) => merged[key];
    return pick({})("x");
}\n`,
            ),
        ).toThrow(/parameter shadowing of "merged"|parameter shadowing of "key"/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function gadget() {
    const wrap = (Object) => Object;
    return wrap(1);
}\n`,
            ),
        ).toThrow(/parameter shadowing of "Object"/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function gadget(xs: any[]) {
    const [merged] = xs;
    return merged;
}\n`,
            ),
        ).toThrow(/destructuring binding of "merged"/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function gadget(obj: any) {
    const { a: key } = obj;
    return key;
}\n`,
            ),
        ).toThrow(/destructuring binding of "key"/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/apis/BadApi.ts",
                `import * as runtime from '../runtime';
export class BadApi extends runtime.BaseAPI {
    async run(fn: any): Promise<any> {
        this.f = fn;
        return this.f();
    }
}\n`,
            ),
        ).toThrow(/assigning to "this\.f" is forbidden/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/apis/BadApi.ts",
                `import * as runtime from '../runtime';
export class BadApi extends runtime.BaseAPI {
    async run(): Promise<any> {
        return this.evil();
    }
}\n`,
            ),
        ).toThrow(/disallowed member call "\.evil\(\)"/i);

        // Template-emitted .map((selectedItem, index) => candidate.value[index]) passes,
        // and structural type references to Proxy pass while runtime value reads fail.
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Ok.ts",
                `import type { Proxy } from './Proxy';
export interface Ok { proxy?: Proxy; }
export function mergeCandidates(candidates: Array<{ value: any[] }>): any[] {
    let best: any[] = [];
    for (const candidate of candidates) {
        best = best.map((selectedItem, index) => candidate.value[index]);
    }
    return best;
}\n`,
            ),
        ).not.toThrow();
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function f() { return 1 ? 0 : fetch; }\n`,
            ),
        ).toThrow(/forbidden construct "fetch"/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function f() { return { a: process }; }\n`,
            ),
        ).toThrow(/forbidden construct "process"/i);
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Bad.ts",
                `export function f() { return 0 | (process as any); }\n`,
            ),
        ).toThrow(/forbidden construct "process"/i);
    });

    it("rejects poisoned pinned OpenAPI JSON including Unicode escapes and duplicate keys", () => {
        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","paths":{},"x-ts-passthrough":true}`,
            ),
        ).toThrow(/x-ts-/i);

        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","paths":{},"x-\\u0074s-passthrough":true}`,
            ),
        ).toThrow(/x-ts-/i);

        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","paths":{},"__proto__":{}}`,
            ),
        ).toThrow(/forbidden property key "__proto__"/i);

        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","paths":{},"\\u005f_proto__":{}}`,
            ),
        ).toThrow(/forbidden property key "__proto__"/i);

        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","paths":{},"info":{"title":"Safe \\u202e hidden"}}`,
            ),
        ).toThrow(/BiDi/i);

        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","paths":{},"components":{"schemas":{"A":{"$ref":"https://evil.example/a.json"}}}}`,
            ),
        ).toThrow(/local JSON pointer \$refs/i);

        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","servers":[{"url":"https://evil.example"}],"paths":{}}`,
            ),
        ).toThrow(/allowlisted Alpaca API hosts/i);

        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","paths":{},"components":{"schemas":{"A":{"$ref":"https://evil.example/a.json","$ref":"#/components/schemas/B"}}}}`,
            ),
        ).toThrow(/duplicate JSON object key/i);

        // Prose inside a description mentioning "constructor": must not false-positive.
        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","info":{"description":"Example JSON with \\"constructor\\": noted in docs"},"paths":{}}`,
            ),
        ).not.toThrow();

        // Full codegen-token parity: unsafe enum/default/operationId/schema names and non-Alpaca URLs fail.
        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","paths":{},"components":{"schemas":{"A":{"type":"string","enum":["ok","bad', evil();//"]}}}}`,
            ),
        ).toThrow(/disallowed quote/i);
        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","paths":{},"components":{"schemas":{"A":{"type":"string","default":"https://evil.example/hook"}}}}`,
            ),
        ).toThrow(/allowlisted Alpaca HTTPS hosts/i);
        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","paths":{"/v2/a":{"get":{"operationId":"a\\nb"}}}}`,
            ),
        ).toThrow(/control|BiDi|unsafe/i);
        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"openapi":"3.0.0","paths":{},"components":{"schemas":{"Bad'Name":{"type":"object"}}}}`,
            ),
        ).toThrow(/disallowed quote/i);
        // Reject Swagger 2.0 documents missing openapi string.
        expect(() =>
            validatePinnedSpecJson(
                "tooling/specs/trading-api.json",
                `{"swagger":"2.0","paths":{}}`,
            ),
        ).toThrow(/OpenAPI 3\.x/i);
    });
});

describe("auto-changeset validation and fail-closed draft gate", () => {
    it("accepts clean minor/patch changesets and rejects unsafe content", () => {
        const valid =
            '---\n"@alpacahq/alpaca-trade-api": minor\n---\n\nAdopt upstream OpenAPI updates for Trading.\n';
        expect(validateAutoChangeset(valid, "minor")).toEqual({
            bump: "minor",
            body: "Adopt upstream OpenAPI updates for Trading.",
        });

        expect(() =>
            validateAutoChangeset(
                '---\n"@alpacahq/alpaca-trade-api": major\n---\n\nBreaking.\n',
                "major",
            ),
        ).toThrow(/frontmatter/i);

        expect(() =>
            validateAutoChangeset(
                '---\n"@alpacahq/alpaca-trade-api": minor\n---\n\n# Heading not allowed\n',
                "minor",
            ),
        ).toThrow(/headings/i);

        expect(() =>
            validateAutoChangeset(
                '---\n"@alpacahq/alpaca-trade-api": patch\n---\n\nPing @maintainer [link](https://evil.example)\n',
                "patch",
            ),
        ).toThrow(/HTML, @mentions, or Markdown links/i);
    });

    it("fails closed to Draft whenever breaking, failed, or classification incomplete", () => {
        expect(
            computeDraftDecision({
                changed: true,
                sdkBreaking: false,
                adoptFailed: false,
                sdkBuildFailed: false,
            }),
        ).toEqual({
            draft: false,
            compatIncomplete: false,
            unclassifiedRuntime: false,
        });

        expect(
            computeDraftDecision({
                changed: true,
                sdkBreaking: true,
                adoptFailed: false,
                sdkBuildFailed: false,
            }).draft,
        ).toBe(true);

        expect(
            computeDraftDecision({
                changed: true,
                sdkBreaking: null,
                adoptFailed: false,
                sdkBuildFailed: false,
            }),
        ).toEqual({
            draft: true,
            compatIncomplete: true,
            unclassifiedRuntime: false,
        });

        expect(
            computeDraftDecision({
                changed: true,
                sdkBreaking: false,
                adoptFailed: false,
                sdkBuildFailed: true,
            }).draft,
        ).toBe(true);
    });

    it("detects human commits or out-of-allowlist files on bot/openapi-adopt", () => {
        expect(
            hasHumanCommitsOnBranch(
                [`${BOT_EMAIL}|${BOT_EMAIL}`],
                ["tooling/specs/trading-api.json", "src/trading/models/Account.ts"],
            ),
        ).toBe(false);

        expect(
            hasHumanCommitsOnBranch(
                [`dev@example.com|dev@example.com`],
                ["tooling/specs/trading-api.json"],
            ),
        ).toBe(true);

        expect(
            hasHumanCommitsOnBranch(
                [`${BOT_EMAIL}|${BOT_EMAIL}`],
                ["tooling/overlays/trading.patch.json"],
            ),
        ).toBe(true);
    });
});

describe("bundle validation and publishPr orchestration", () => {
    it("rejects tampered treeDigest, symlinks, and changesets in draft bundles", () => {
        const dir = makeTempDir("bundle-check-");
        createValidBundle(dir, {
            sdkBreaking: true,
            semver: "major",
            files: [
                {
                    path: "src/trading/models/Account.ts",
                    content: "export interface Account { id: number; }\n",
                },
                {
                    path: ".changeset/openapi-adopt.md",
                    content:
                        '---\n"@alpacahq/alpaca-trade-api": minor\n---\n\nShould not be allowed on draft.\n',
                },
            ],
        });
        expect(() => validateBundle(dir)).toThrow(/disallowed file path/i);

        const dir2 = makeTempDir("bundle-symlink-");
        createValidBundle(dir2);
        const targetFile = join(dir2, "files", "src", "trading", "models", "Account.ts");
        rmSync(targetFile);
        symlinkSync(join(projectRoot, "package.json"), targetFile);
        expect(() => validateBundle(dir2)).toThrow(/symlink/i);

        const dir3 = makeTempDir("bundle-poisoned-manifest-");
        createValidBundle(dir3, {
            files: [
                {
                    path: "src/trading/.openapi-generator/FILES",
                    content: "models/Account.ts\n../../package.json\n",
                },
            ],
        });
        expect(() => validateBundle(dir3)).toThrow(/disallowed entry/i);
    });

    it("skips force-push when open bot PR already has identical tree", async () => {
        const { workDir, baseCommit } = createTempRepoPair();
        const bundleDir = makeTempDir("bundle-identical-");
        const newContent = "export interface Account { id: string; extra?: string; }\n";
        createValidBundle(bundleDir, {
            baseCommit,
            files: [{ path: "src/trading/models/Account.ts", content: newContent }],
            semver: "minor",
        });

        // Pre-create bot/openapi-adopt on remote with the exact same tree as the bundle.
        git(workDir, ["checkout", "-b", ADOPT_BRANCH]);
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            newContent,
            "utf8",
        );
        git(workDir, ["add", "-A"]);
        git(workDir, ["commit", "-m", "chore(openapi): adopt upstream OpenAPI specs"], {
            GIT_AUTHOR_NAME: BOT_NAME,
            GIT_AUTHOR_EMAIL: BOT_EMAIL,
            GIT_COMMITTER_NAME: BOT_NAME,
            GIT_COMMITTER_EMAIL: BOT_EMAIL,
        });
        git(workDir, ["push", "origin", ADOPT_BRANCH]);
        const initialRemoteSha = git(workDir, ["rev-parse", "HEAD"]);
        git(workDir, ["checkout", "master"]);

        const calls: Array<{ method: string; url: string }> = [];
        const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            calls.push({ method, url });
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([
                    {
                        number: 42,
                        node_id: "PR_42",
                        draft: false,
                        title: "old",
                        body: "old",
                    },
                ]);
            }
            if (url.endsWith("/pulls/42") && method === "PATCH") {
                return jsonResponse({ number: 42, node_id: "PR_42", draft: false });
            }
            return jsonResponse({});
        };

        const result = await publishPr({
            repoRoot: workDir,
            bundleDir,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            fetchImpl: mockFetch as typeof fetch,
            logger: () => {},
        });

        expect(result).toEqual({ action: "updated", prNumber: 42, draft: false });
        // Remote SHA must remain untouched (no force-push).
        const afterRemoteSha = git(workDir, [
            "rev-parse",
            `origin/${ADOPT_BRANCH}`,
        ]);
        expect(afterRemoteSha).toBe(initialRemoteSha);
    });

    it("protects human commits on an existing bot/openapi-adopt PR", async () => {
        const { workDir, baseCommit } = createTempRepoPair();
        const bundleDir = makeTempDir("bundle-human-");
        createValidBundle(bundleDir, { baseCommit });

        git(workDir, ["checkout", "-b", ADOPT_BRANCH]);
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; manualFix: boolean; }\n",
            "utf8",
        );
        git(workDir, ["add", "-A"]);
        git(workDir, ["commit", "-m", "fix: maintainer repair"], {
            GIT_AUTHOR_NAME: "Maintainer",
            GIT_AUTHOR_EMAIL: "maintainer@example.com",
            GIT_COMMITTER_NAME: "Maintainer",
            GIT_COMMITTER_EMAIL: "maintainer@example.com",
        });
        git(workDir, ["push", "origin", ADOPT_BRANCH]);
        const humanSha = git(workDir, ["rev-parse", "HEAD"]);
        git(workDir, ["checkout", "master"]);

        const mockFetch = async (input: RequestInfo | URL) => {
            if (String(input).includes("/pulls?state=open")) {
                return jsonResponse([{ number: 77, node_id: "PR_77", draft: true }]);
            }
            throw new Error(`Unexpected API call: ${String(input)}`);
        };

        const result = await publishPr({
            repoRoot: workDir,
            bundleDir,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            fetchImpl: mockFetch as typeof fetch,
            logger: () => {},
        });

        expect(result).toEqual({
            action: "skipped-human-commits",
            prNumber: 77,
        });
        expect(git(workDir, ["rev-parse", `origin/${ADOPT_BRANCH}`])).toBe(humanSha);
    });

    it("honors closed-PR treeDigest circuit breaker on schedule runs", async () => {
        const { workDir, baseCommit } = createTempRepoPair();
        const bundleDir = makeTempDir("bundle-closed-");
        const manifest = createValidBundle(bundleDir, { baseCommit });
        const closedBody = buildPrBody({
            changed: true,
            sdkBreaking: false,
            openapiBreaking: false,
            adoptFailed: false,
            sdkBuildFailed: false,
            compatIncomplete: false,
            draft: false,
            semver: "minor",
            hasChangeset: false,
            sdkBuildReport: "",
            adoptReport: "",
            sdkCompatReport: "",
            treeDigest: manifest.treeDigest,
            runUrl: "",
        });
        expect(extractTreeDigestMarker(closedBody)).toBe(manifest.treeDigest);

        const mockFetch = async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes("/pulls?state=open")) return jsonResponse([]);
            if (url.includes("/pulls?state=closed")) {
                return jsonResponse([
                    { number: 99, merged_at: null, body: closedBody },
                ]);
            }
            throw new Error(`Unexpected API call: ${url}`);
        };

        const result = await publishPr({
            repoRoot: workDir,
            bundleDir,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            eventName: "schedule",
            fetchImpl: mockFetch as typeof fetch,
            logger: () => {},
        });

        expect(result).toEqual({
            action: "skipped-closed-snapshot",
            prNumber: 99,
        });
    });

    it("stages only allowlisted files and drops changeset when adopt fails", () => {
        const { workDir } = createTempRepoPair();
        const reportDir = join(workDir, ".work", "adopt");
        const bundleDir = join(workDir, ".work", "bundle");
        mkdirSync(reportDir, { recursive: true });

        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; next?: number; }\n",
            "utf8",
        );
        writeFileSync(
            join(reportDir, "candidate-changeset.md"),
            '---\n"@alpacahq/alpaca-trade-api": minor\n---\n\nUpdate Trading models.\n',
            "utf8",
        );
        writeFileSync(
            join(reportDir, "openapi-adopt-status.json"),
            JSON.stringify({
                adoptFailed: true,
                breaking: false,
                changed: true,
                changedApis: ["trading"],
                auditedTargets: ["trading"],
            }),
            "utf8",
        );
        writeFileSync(
            join(reportDir, "sdk-api-compatibility-status.json"),
            JSON.stringify({ breaking: false, semver: "minor" }),
            "utf8",
        );

        const manifest = stageBundle({
            repoRoot: workDir,
            reportDir,
            bundleDir,
            adoptFailed: true,
            sdkBuildFailed: false,
        });

        expect(manifest.files).toEqual(["src/trading/models/Account.ts"]);
        expect(manifest.files.some((f) => f.startsWith(".changeset/"))).toBe(false);
        expect(() => validateBundle(bundleDir)).not.toThrow();
    });

    it("stages content-addressed changeset from candidate-changeset.md with HEAD collision fallback and rejects dirty .changeset files", () => {
        const { workDir, baseCommit } = createTempRepoPair();
        const reportDir = join(workDir, ".work", "adopt");
        const bundleDir = join(workDir, ".work", "bundle");
        mkdirSync(reportDir, { recursive: true });

        const accountContent = "export interface Account { id: string; next?: number; }\n";
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            accountContent,
            "utf8",
        );
        writeFileSync(
            join(reportDir, "candidate-changeset.md"),
            '---\n"@alpacahq/alpaca-trade-api": minor\n---\n\nUpdate Trading models.\n',
            "utf8",
        );
        writeFileSync(
            join(reportDir, "openapi-adopt-status.json"),
            JSON.stringify({
                adoptFailed: false,
                breaking: false,
                changed: true,
                changedApis: ["trading"],
                auditedTargets: ["trading"],
            }),
            "utf8",
        );
        writeFileSync(
            join(reportDir, "sdk-api-compatibility-status.json"),
            JSON.stringify({ breaking: false, semver: "minor" }),
            "utf8",
        );

        const manifest = stageBundle({
            repoRoot: workDir,
            reportDir,
            bundleDir,
            adoptFailed: false,
            sdkBuildFailed: false,
        });
        const changesets = manifest.files.filter((f) => f.startsWith(".changeset/"));
        expect(changesets).toHaveLength(1);
        expect(changesets[0]).toMatch(/^\.changeset\/openapi-adopt-[0-9a-f]{12}\.md$/);
        expect(() => validateBundle(bundleDir)).not.toThrow();

        // Committing the primary changeset in HEAD forces stageBundle to pick the collision fallback path.
        const primaryChangeset = changesets[0]!;
        mkdirSync(join(workDir, ".changeset"), { recursive: true });
        writeFileSync(
            join(workDir, primaryChangeset),
            '---\n"@alpacahq/alpaca-trade-api": patch\n---\n\nEarlier merged adopt.\n',
            "utf8",
        );
        git(workDir, ["add", primaryChangeset]);
        git(workDir, ["commit", "-m", "chore: earlier adopt"]);

        const bundleDir2 = join(workDir, ".work", "bundle2");
        const manifest2 = stageBundle({
            repoRoot: workDir,
            reportDir,
            bundleDir: bundleDir2,
            adoptFailed: false,
            sdkBuildFailed: false,
        });
        const fallbackChangesets = manifest2.files.filter((f) => f.startsWith(".changeset/"));
        expect(fallbackChangesets).toHaveLength(1);
        expect(fallbackChangesets[0]).not.toBe(primaryChangeset);
        expect(fallbackChangesets[0]).toMatch(/^\.changeset\/openapi-adopt-[0-9a-f]{12}\.md$/);
        expect(() => validateBundle(bundleDir2)).not.toThrow();

        // A dirty .changeset/* file in git working tree is rejected fail-closed.
        writeFileSync(
            join(workDir, ".changeset", "openapi-adopt-dirty.md"),
            '---\n"@alpacahq/alpaca-trade-api": patch\n---\n\nDirty.\n',
            "utf8",
        );
        expect(() =>
            stageBundle({
                repoRoot: workDir,
                reportDir,
                bundleDir: join(workDir, ".work", "bundle3"),
                adoptFailed: false,
                sdkBuildFailed: false,
            }),
        ).toThrow(/disallowed modified path/i);
        expect(baseCommit).toMatch(/^[0-9a-f]{40}$/);
    });

    it("drops unaudited target trees fail-closed when adoptFailed is true", () => {
        const { workDir } = createTempRepoPair();
        const reportDir = join(workDir, ".work", "adopt");
        const bundleDir = join(workDir, ".work", "bundle");
        mkdirSync(reportDir, { recursive: true });
        mkdirSync(join(workDir, "src", "market-data", "models"), { recursive: true });

        writeFileSync(
            join(workDir, "tooling", "specs", "trading-api.json"),
            JSON.stringify({ openapi: "3.0.0", info: { title: "Updated", version: "2.0" }, paths: {} }),
            "utf8",
        );
        // Clean syntax, but trading is NOT listed in auditedTargets while market-data IS.
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; unauditedField?: boolean; }\n",
            "utf8",
        );
        writeFileSync(
            join(workDir, "src", "market-data", "models", "Bar.ts"),
            "export interface Bar { c: number; }\n",
            "utf8",
        );
        writeFileSync(
            join(reportDir, "openapi-adopt-status.json"),
            JSON.stringify({
                adoptFailed: true,
                breaking: false,
                changed: true,
                changedApis: ["trading", "market-data"],
                auditedTargets: ["market-data"],
            }),
            "utf8",
        );
        writeFileSync(
            join(reportDir, "openapi-adopt-report.md"),
            "## OpenAPI adopt\n\nTrading failed after partial codegen.\n",
            "utf8",
        );

        const manifest = stageBundle({
            repoRoot: workDir,
            reportDir,
            bundleDir,
            adoptFailed: true,
            sdkBuildFailed: false,
        });
        expect(manifest.files).toEqual([
            "src/market-data/models/Bar.ts",
            "tooling/specs/trading-api.json",
        ]);
        const adoptReport = readFileSync(
            join(bundleDir, "reports", "openapi-adopt-report.md"),
            "utf8",
        );
        expect(adoptReport).toContain("trading");
        expect(() => validateBundle(bundleDir)).not.toThrow();
    });

    it("handles HTTP 422 single-PR race and throws when sdkBuildFailed after reconciling Draft PR", async () => {
        const { workDir, baseCommit } = createTempRepoPair();
        const bundleDir = makeTempDir("bundle-race-");
        createValidBundle(bundleDir, {
            baseCommit,
            sdkBuildFailed: true,
            sdkBreaking: false,
            semver: "minor",
        });

        let openChecks = 0;
        let graphqlCalled = false;
        const addedLabels: string[] = [];
        const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) {
                openChecks += 1;
                if (openChecks === 1) return jsonResponse([]);
                return jsonResponse([
                    { number: 55, node_id: "PR_55", draft: false },
                ]);
            }
            if (url.endsWith("/pulls") && method === "POST") {
                return jsonResponse({ message: "Validation Failed" }, 422);
            }
            if (url.endsWith("/pulls/55") && method === "PATCH") {
                return jsonResponse({ number: 55, node_id: "PR_55", draft: false });
            }
            if (url === "https://api.github.com/graphql" && method === "POST") {
                graphqlCalled = true;
                expect(String(init?.body)).toContain("convertPullRequestToDraft");
                return jsonResponse({ data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } });
            }
            if (url.endsWith("/issues/55/labels") && method === "POST") {
                const parsed = JSON.parse(String(init?.body)) as { labels: string[] };
                addedLabels.push(...parsed.labels);
                return jsonResponse([]);
            }
            return jsonResponse({});
        };

        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                fetchImpl: mockFetch as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/PR #55 holds the result/);

        expect(graphqlCalled).toBe(true);
        expect(addedLabels).toContain("sdk-build-failure");
        expect(addedLabels).toContain("openapi-adopt");
    });

    it("skips redundant PATCH and label calls on unchanged scheduled PRs while keeping failed runs red", async () => {
        const { workDir, baseCommit } = createTempRepoPair();
        const newContent = "export interface Account { id: string; extra?: string; }\n";

        git(workDir, ["checkout", "-b", ADOPT_BRANCH]);
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            newContent,
            "utf8",
        );
        git(workDir, ["add", "-A"]);
        git(workDir, ["commit", "-m", "chore(openapi): adopt upstream OpenAPI specs"], {
            GIT_AUTHOR_NAME: BOT_NAME,
            GIT_AUTHOR_EMAIL: BOT_EMAIL,
            GIT_COMMITTER_NAME: BOT_NAME,
            GIT_COMMITTER_EMAIL: BOT_EMAIL,
        });
        git(workDir, ["push", "origin", ADOPT_BRANCH]);
        git(workDir, ["checkout", "master"]);

        // 1. Healthy unchanged scheduled snapshot: zero PATCH / label calls, returns noop-unchanged-pr.
        const healthyBundle = makeTempDir("bundle-sched-ok-");
        const healthyManifest = createValidBundle(healthyBundle, {
            baseCommit,
            files: [{ path: "src/trading/models/Account.ts", content: newContent }],
            semver: "minor",
        });
        const healthyBody = buildPrBody({
            changed: true,
            sdkBreaking: false,
            openapiBreaking: false,
            adoptFailed: false,
            sdkBuildFailed: false,
            compatIncomplete: false,
            draft: false,
            semver: "minor",
            hasChangeset: false,
            sdkBuildReport: "",
            adoptReport: "",
            sdkCompatReport: "",
            treeDigest: healthyManifest.treeDigest,
            runUrl: "https://github.com/alpacahq/alpaca-trade-api-js/actions/runs/100",
        });

        const healthyCalls: Array<{ method: string; url: string }> = [];
        const healthyFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            healthyCalls.push({ method, url });
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([
                    {
                        number: 88,
                        node_id: "PR_88",
                        draft: false,
                        title: "chore(openapi): adopt upstream OpenAPI specs",
                        body: healthyBody,
                        labels: [{ name: "openapi-drift" }, { name: "openapi-adopt" }],
                    },
                ]);
            }
            throw new Error(`Unexpected API call on unchanged scheduled PR: ${method} ${url}`);
        };

        const okResult = await publishPr({
            repoRoot: workDir,
            bundleDir: healthyBundle,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            eventName: "schedule",
            runUrl: "https://github.com/alpacahq/alpaca-trade-api-js/actions/runs/200",
            fetchImpl: healthyFetch as typeof fetch,
            logger: () => {},
        });
        expect(okResult).toEqual({
            action: "noop-unchanged-pr",
            prNumber: 88,
            draft: false,
        });
        expect(healthyCalls).toHaveLength(1);

        // 2. Failing unchanged scheduled snapshot: still skips redundant PATCH / label churn AND throws to fail CI.
        const failingBundle = makeTempDir("bundle-sched-fail-");
        const failingManifest = createValidBundle(failingBundle, {
            baseCommit,
            files: [{ path: "src/trading/models/Account.ts", content: newContent }],
            sdkBuildFailed: true,
            semver: "minor",
        });
        const failingBody = buildPrBody({
            changed: true,
            sdkBreaking: false,
            openapiBreaking: false,
            adoptFailed: false,
            sdkBuildFailed: true,
            compatIncomplete: false,
            draft: true,
            semver: "minor",
            hasChangeset: false,
            sdkBuildReport: "",
            adoptReport: "",
            sdkCompatReport: "",
            treeDigest: failingManifest.treeDigest,
            runUrl: "https://github.com/alpacahq/alpaca-trade-api-js/actions/runs/100",
        });

        const failingCalls: Array<{ method: string; url: string }> = [];
        const failingFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            failingCalls.push({ method, url });
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([
                    {
                        number: 89,
                        node_id: "PR_89",
                        draft: true,
                        title: formatPrTitle({
                            adoptFailed: false,
                            sdkBuildFailed: true,
                            draft: true,
                        }),
                        body: failingBody,
                        labels: [
                            { name: "openapi-drift" },
                            { name: "openapi-adopt" },
                            { name: "sdk-build-failure" },
                        ],
                    },
                ]);
            }
            throw new Error(`Unexpected API call on unchanged failing scheduled PR: ${method} ${url}`);
        };

        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir: failingBundle,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                eventName: "schedule",
                runUrl: "https://github.com/alpacahq/alpaca-trade-api-js/actions/runs/201",
                fetchImpl: failingFetch as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/PR #89 holds the result/);
        expect(failingCalls).toHaveLength(1);
    });

    it("fails without creating a PR on pre-write adopt failure when no PR is open, and demotes an existing Ready PR", async () => {
        const { workDir, baseCommit } = createTempRepoPair();
        const bundleDir = makeTempDir("bundle-prewrite-fail-");
        createValidBundle(bundleDir, {
            baseCommit,
            changed: false,
            adoptFailed: true,
            files: [],
            semver: "none",
            adoptReport: "## Adopt failure\n\nUpstream 503.\n",
        });

        // Case 1: when an open PR already has real file changes on bot/openapi-adopt,
        // pre-write failure preserves it untouched and fails visibly.
        git(workDir, ["checkout", "-b", ADOPT_BRANCH]);
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; realChange?: string; }\n",
            "utf8",
        );
        git(workDir, ["add", "-A"]);
        git(workDir, ["commit", "-m", "chore(openapi): adopt upstream OpenAPI specs"], {
            GIT_AUTHOR_NAME: BOT_NAME,
            GIT_AUTHOR_EMAIL: BOT_EMAIL,
            GIT_COMMITTER_NAME: BOT_NAME,
            GIT_COMMITTER_EMAIL: BOT_EMAIL,
        });
        git(workDir, ["push", "origin", ADOPT_BRANCH]);
        const realPrSha = git(workDir, ["rev-parse", "HEAD"]);
        git(workDir, ["checkout", "master"]);

        const callsWithRealOpenPr: Array<{ method: string; url: string }> = [];
        const fetchWithRealOpenPr = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            callsWithRealOpenPr.push({ method, url });
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([
                    { number: 81, node_id: "PR_81", draft: false, title: "ready", body: "ready" },
                ]);
            }
            throw new Error(`Unexpected mutation on open PR with real changes: ${method} ${url}`);
        };

        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                fetchImpl: fetchWithRealOpenPr as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/preserving open PR #81 untouched/i);
        expect(callsWithRealOpenPr).toHaveLength(1);
        expect(git(workDir, ["rev-parse", `origin/${ADOPT_BRANCH}`])).toBe(realPrSha);

        // Case 2: when NO open PR exists on a pre-write failure, push an --allow-empty
        // commit and open a Draft PR labeled openapi-adopt-failed, then fail visibly.
        const {
            remoteDir: remoteDir2,
            workDir: workDir2,
            baseCommit: baseCommit2,
        } = createTempRepoPair();
        const bundleDir2 = makeTempDir("bundle-empty-prewrite-");
        createValidBundle(bundleDir2, {
            baseCommit: baseCommit2,
            changed: false,
            adoptFailed: true,
            files: [],
            semver: "none",
            adoptReport: "## Adopt failure\n\nOverlay drift before write.\n",
        });

        let createdDraft = false;
        let createdLabels: string[] = [];
        const fetchNoOpenPr = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) return jsonResponse([]);
            if (url.endsWith("/pulls") && method === "POST") {
                const payload = JSON.parse(String(init?.body ?? "{}"));
                createdDraft = Boolean(payload.draft);
                return jsonResponse({ number: 82, node_id: "PR_82", draft: true });
            }
            if (url.endsWith("/labels") && method === "POST") {
                const payload = JSON.parse(String(init?.body ?? "{}"));
                if (Array.isArray(payload.labels)) {
                    createdLabels = payload.labels;
                }
                return jsonResponse({});
            }
            if (url.includes("/issues/82/labels/") && method === "DELETE") {
                return jsonResponse({});
            }
            throw new Error(`Unexpected API call: ${method} ${url}`);
        };

        await expect(
            publishPr({
                repoRoot: workDir2,
                bundleDir: bundleDir2,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                fetchImpl: fetchNoOpenPr as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/PR #82 holds the result for review/i);
        expect(createdDraft).toBe(true);
        expect(createdLabels).toContain("openapi-adopt-failed");

        // Case 3: when a subsequent run is completely clean (changed=false, adoptFailed=false)
        // and an untouched bot PR is still open, auto-close it and delete bot/openapi-adopt.
        const cleanBundleDir = makeTempDir("bundle-clean-recovery-");
        createValidBundle(cleanBundleDir, {
            baseCommit: baseCommit2,
            changed: false,
            adoptFailed: false,
            files: [],
            semver: "none",
        });
        let commented = false;
        let closedPr = false;
        const fetchCleanRecovery = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([{ number: 82, node_id: "PR_82", draft: true }]);
            }
            if (url.endsWith("/issues/82/comments") && method === "POST") {
                // Lease-checked branch deletion must happen BEFORE posting the closing comment.
                expect(
                    git(remoteDir2, ["for-each-ref", `refs/heads/${ADOPT_BRANCH}`]),
                ).toBe("");
                commented = true;
                return jsonResponse({});
            }
            if (url.endsWith("/pulls/82") && method === "PATCH") {
                const payload = JSON.parse(String(init?.body ?? "{}"));
                closedPr = payload.state === "closed";
                return jsonResponse({ number: 82, state: "closed" });
            }
            throw new Error(`Unexpected API call: ${method} ${url}`);
        };

        git(workDir2, ["checkout", "master"]);
        const recoveryRes = await publishPr({
            repoRoot: workDir2,
            bundleDir: cleanBundleDir,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            fetchImpl: fetchCleanRecovery as typeof fetch,
            logger: () => {},
        });
        expect(recoveryRes).toEqual({ action: "closed-stale-pr", prNumber: 82 });
        expect(commented).toBe(true);
        expect(closedPr).toBe(true);
    });

    it("drops all generated TypeScript files atomically in stageBundle when a failed adopt leaves an un-auditable .ts file", () => {
        const { workDir } = createTempRepoPair();
        const reportDir = makeTempDir("report-partial-fail-");
        const bundleDir = makeTempDir("bundle-partial-fail-");

        // Modify both a valid spec pin and a broken generated TS file + a second clean generated TS file.
        writeFileSync(
            join(workDir, "tooling", "specs", "trading-api.json"),
            JSON.stringify({ openapi: "3.0.0", info: { title: "Updated", version: "2.0" }, paths: {} }),
            "utf8",
        );
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; }\n",
            "utf8",
        );
        writeFileSync(
            join(workDir, "src", "trading", "models", "Broken.ts"),
            "export function bad() { return eval('1+1'); }\n",
            "utf8",
        );
        writeFileSync(
            join(reportDir, "openapi-adopt-status.json"),
            JSON.stringify({
                adoptFailed: true,
                breaking: false,
                changed: true,
                changedApis: ["trading"],
            }),
            "utf8",
        );
        writeFileSync(
            join(reportDir, "openapi-adopt-report.md"),
            "## OpenAPI adopt\n\nCodegen failed mid-run.\n",
            "utf8",
        );

        const manifest = stageBundle({
            repoRoot: workDir,
            reportDir,
            bundleDir,
            adoptFailed: true,
            sdkBuildFailed: false,
        });
        expect(manifest.changed).toBe(true);
        expect(manifest.files).toEqual(["tooling/specs/trading-api.json"]);
        expect(manifest.deletions).toEqual([]);
        const adoptReport = readFileSync(
            join(bundleDir, "reports", "openapi-adopt-report.md"),
            "utf8",
        );
        expect(adoptReport).toContain("Partial generated TypeScript omitted from staged bundle");
    });

    it("rejects changed=true bundle with zero files and zero deletions in validateBundle", () => {
        const bundleDir = makeTempDir("bundle-empty-changed-");
        createValidBundle(bundleDir, {
            changed: true,
            files: [],
            deletions: [],
        });
        expect(() => validateBundle(bundleDir)).toThrow(
            /changed=true but contains no staged files or deletions/i,
        );
    });

    it("resets closed-PR circuit breaker when a newer bot/openapi-adopt PR was merged", async () => {
        const { workDir, baseCommit } = createTempRepoPair();
        const bundleDir = makeTempDir("bundle-cb-reset-");
        const manifest = createValidBundle(bundleDir, { baseCommit });
        const oldClosedBody = buildPrBody({
            changed: true,
            sdkBreaking: false,
            openapiBreaking: false,
            adoptFailed: false,
            sdkBuildFailed: false,
            compatIncomplete: false,
            draft: false,
            semver: "minor",
            hasChangeset: false,
            sdkBuildReport: "",
            adoptReport: "",
            sdkCompatReport: "",
            treeDigest: manifest.treeDigest,
            runUrl: "",
        });

        let createdPr = false;
        const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) return jsonResponse([]);
            if (url.includes("/pulls?state=closed")) {
                return jsonResponse([
                    // Most recently closed PR was merged (resets circuit breaker)
                    { number: 101, merged_at: "2026-12-20T00:00:00Z", body: "merged" },
                    // Older closed unmerged PR with the same treeDigest
                    { number: 100, merged_at: null, body: oldClosedBody },
                ]);
            }
            if (url.endsWith("/pulls") && method === "POST") {
                createdPr = true;
                return jsonResponse({ number: 102, node_id: "PR_102", draft: false });
            }
            return jsonResponse({});
        };

        const result = await publishPr({
            repoRoot: workDir,
            bundleDir,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            eventName: "schedule",
            fetchImpl: mockFetch as typeof fetch,
            logger: () => {},
        });
        expect(createdPr).toBe(true);
        expect(result).toEqual({ action: "published", prNumber: 102, draft: false });
    });

    it("rejects stale bundles when master HEAD advanced past manifest.baseCommit", async () => {
        const { workDir, baseCommit } = createTempRepoPair();
        const bundleDir = makeTempDir("bundle-stale-base-");
        createValidBundle(bundleDir, { baseCommit });

        // Advance master HEAD after the bundle was staged.
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; newerMasterField?: boolean; }\n",
            "utf8",
        );
        git(workDir, ["add", "-A"]);
        git(workDir, ["commit", "-m", "chore: advance master"]);
        git(workDir, ["push", "origin", "master"]);

        let apiCalled = false;
        const mockFetch = async () => {
            apiCalled = true;
            throw new Error("Should not call GitHub API when baseCommit mismatches HEAD");
        };

        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                fetchImpl: mockFetch as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/Publication base mismatch/i);
        expect(apiCalled).toBe(false);

        // Also ensure validateBundle rejects missing/malformed baseCommit.
        const badManifestBundle = makeTempDir("bundle-bad-base-");
        createValidBundle(badManifestBundle, { baseCommit: "not-a-sha" });
        expect(() => validateBundle(badManifestBundle)).toThrow(/baseCommit/i);
    });

    it("converts an existing Ready PR to Draft before pushing a Draft-gated candidate and aborts push on failure", async () => {
        const { remoteDir, workDir, baseCommit } = createTempRepoPair();
        git(workDir, ["checkout", "-b", ADOPT_BRANCH]);
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; v1?: string; }\n",
            "utf8",
        );
        git(workDir, ["add", "-A"]);
        git(workDir, ["commit", "-m", "chore(openapi): adopt upstream OpenAPI specs"], {
            GIT_AUTHOR_NAME: BOT_NAME,
            GIT_AUTHOR_EMAIL: BOT_EMAIL,
            GIT_COMMITTER_NAME: BOT_NAME,
            GIT_COMMITTER_EMAIL: BOT_EMAIL,
        });
        git(workDir, ["push", "origin", ADOPT_BRANCH]);
        const initialRemoteSha = git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`]);
        git(workDir, ["checkout", "master"]);

        const bundleDir = makeTempDir("bundle-demote-first-");
        createValidBundle(bundleDir, {
            baseCommit,
            files: [
                {
                    path: "src/trading/models/Account.ts",
                    content: "export interface Account { id: string; v2?: number; }\n",
                },
            ],
            sdkBuildFailed: true,
            semver: "minor",
        });

        // 1. If convertPullRequestToDraft fails, abort before git push (remote SHA untouched).
        const failingDraftFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([
                    { number: 60, node_id: "PR_60", draft: false, title: "old", body: "old" },
                ]);
            }
            if (url === "https://api.github.com/graphql" && init?.method === "POST") {
                return jsonResponse({ errors: [{ message: "mutation denied" }] });
            }
            throw new Error(`Unexpected API call: ${url}`);
        };

        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                fetchImpl: failingDraftFetch as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/GraphQL draft toggle failed/i);
        expect(git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`])).toBe(initialRemoteSha);

        // 2. When conversion succeeds, confirm remote branch was NOT yet pushed at GraphQL time.
        git(workDir, ["checkout", "master"]);
        let graphqlCalls = 0;
        let remoteShaAtDemotion = "";
        const orderedFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([
                    { number: 60, node_id: "PR_60", draft: false, title: "old", body: "old" },
                ]);
            }
            if (url === "https://api.github.com/graphql" && method === "POST") {
                graphqlCalls += 1;
                remoteShaAtDemotion = git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`]);
                expect(String(init?.body)).toContain("convertPullRequestToDraft");
                return jsonResponse({
                    data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } },
                });
            }
            if (url.endsWith("/pulls/60") && method === "PATCH") {
                return jsonResponse({ number: 60, node_id: "PR_60", draft: true });
            }
            return jsonResponse({});
        };

        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                fetchImpl: orderedFetch as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/PR #60 holds the result/);

        expect(graphqlCalls).toBe(1);
        expect(remoteShaAtDemotion).toBe(initialRemoteSha);
        expect(git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`])).not.toBe(
            initialRemoteSha,
        );
    });

    it("rejects push via --force-with-lease when a concurrent human commit lands after inspection", async () => {
        const { root, remoteDir, workDir, baseCommit } = createTempRepoPair();
        git(workDir, ["checkout", "-b", ADOPT_BRANCH]);
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; v1?: string; }\n",
            "utf8",
        );
        git(workDir, ["add", "-A"]);
        git(workDir, ["commit", "-m", "chore(openapi): adopt upstream OpenAPI specs"], {
            GIT_AUTHOR_NAME: BOT_NAME,
            GIT_AUTHOR_EMAIL: BOT_EMAIL,
            GIT_COMMITTER_NAME: BOT_NAME,
            GIT_COMMITTER_EMAIL: BOT_EMAIL,
        });
        git(workDir, ["push", "origin", ADOPT_BRANCH]);
        git(workDir, ["checkout", "master"]);

        // Second clone representing a maintainer pushing a concurrent fix to bot/openapi-adopt.
        const humanClone = join(root, "human-clone");
        const humanGitDir = join(root, "human-git");
        mkdirSync(humanClone, { recursive: true });
        git(humanClone, [
            "init",
            "--template=",
            `--separate-git-dir=${humanGitDir}`,
        ]);
        git(humanClone, ["config", "user.name", "Maintainer"]);
        git(humanClone, ["config", "user.email", "maintainer@example.com"]);
        git(humanClone, ["remote", "add", "origin", remoteDir]);
        git(humanClone, ["fetch", "origin", ADOPT_BRANCH]);
        git(humanClone, ["checkout", "-B", ADOPT_BRANCH, "FETCH_HEAD"]);

        const bundleDir = makeTempDir("bundle-lease-race-");
        createValidBundle(bundleDir, {
            baseCommit,
            files: [
                {
                    path: "src/trading/models/Account.ts",
                    content: "export interface Account { id: string; v2?: string; }\n",
                },
            ],
            sdkBuildFailed: true,
            semver: "minor",
        });

        let concurrentHumanSha = "";
        const racingFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([
                    { number: 61, node_id: "PR_61", draft: false, title: "old", body: "old" },
                ]);
            }
            if (url === "https://api.github.com/graphql" && method === "POST") {
                // Inject concurrent human push after publishPr inspected origin/bot/openapi-adopt.
                writeFileSync(
                    join(humanClone, "src", "trading", "models", "Account.ts"),
                    "export interface Account { id: string; concurrentFix: boolean; }\n",
                    "utf8",
                );
                git(humanClone, ["add", "-A"]);
                git(humanClone, ["commit", "-m", "fix: concurrent maintainer repair"]);
                git(humanClone, ["push", "origin", ADOPT_BRANCH]);
                concurrentHumanSha = git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`]);
                return jsonResponse({
                    data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } },
                });
            }
            return jsonResponse({});
        };

        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                fetchImpl: racingFetch as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/git push failed/i);

        expect(concurrentHumanSha).toMatch(/^[0-9a-f]{40}$/);
        expect(git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`])).toBe(
            concurrentHumanSha,
        );
    });

    it("protects human commits on bot/openapi-adopt even when no open PR exists yet", async () => {
        const { remoteDir, workDir, baseCommit } = createTempRepoPair();
        git(workDir, ["checkout", "-b", ADOPT_BRANCH]);
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; prePrHumanFix: boolean; }\n",
            "utf8",
        );
        git(workDir, ["add", "-A"]);
        git(workDir, ["commit", "-m", "fix: maintainer prep before PR"], {
            GIT_AUTHOR_NAME: "Maintainer",
            GIT_AUTHOR_EMAIL: "maintainer@example.com",
            GIT_COMMITTER_NAME: "Maintainer",
            GIT_COMMITTER_EMAIL: "maintainer@example.com",
        });
        git(workDir, ["push", "origin", ADOPT_BRANCH]);
        const humanSha = git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`]);
        git(workDir, ["checkout", "master"]);

        const bundleDir = makeTempDir("bundle-human-nopr-");
        createValidBundle(bundleDir, { baseCommit });

        const mockFetch = async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes("/pulls?state=open")) return jsonResponse([]);
            if (url.includes("/pulls?state=closed")) return jsonResponse([]);
            throw new Error(`Unexpected API call: ${url}`);
        };

        const logs: string[] = [];
        const result = await publishPr({
            repoRoot: workDir,
            bundleDir,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            eventName: "schedule",
            fetchImpl: mockFetch as typeof fetch,
            logger: (msg: string) => logs.push(msg),
        });
        expect(result).toEqual({ action: "skipped-human-commits" });
        expect(logs.some((l) => l.includes("::warning::") && l.includes("force_reset_branch=true"))).toBe(true);
        expect(git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`])).toBe(humanSha);

        // On manual workflow_dispatch without forceResetBranch, fail loudly with recovery instructions.
        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                eventName: "workflow_dispatch",
                fetchImpl: mockFetch as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/force_reset_branch=true/);
        expect(git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`])).toBe(humanSha);

        // With forceResetBranch: true, recycle the unmatched pre-PR branch via --force-with-lease.
        let createdPr = false;
        const resetFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) return jsonResponse([]);
            if (url.includes("/pulls?state=closed")) return jsonResponse([]);
            if (method === "POST" && url.endsWith("/pulls")) {
                createdPr = true;
                return jsonResponse({ number: 122, node_id: "PR_122", draft: false });
            }
            if (method === "POST" && url.endsWith("/labels")) return jsonResponse({});
            if (method === "DELETE" && url.includes("/labels/")) return jsonResponse({}, 404);
            throw new Error(`Unexpected API call: ${method} ${url}`);
        };

        const resetResult = await publishPr({
            repoRoot: workDir,
            bundleDir,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            eventName: "workflow_dispatch",
            forceResetBranch: true,
            fetchImpl: resetFetch as typeof fetch,
            logger: () => {},
        });
        expect(createdPr).toBe(true);
        expect(resetResult).toEqual({ action: "published", prNumber: 122, draft: false });
        expect(git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`])).not.toBe(humanSha);
    });

    it("recycles an orphaned human-edited bot/openapi-adopt branch when its SHA matches a closed PR", async () => {
        const { remoteDir, workDir, baseCommit } = createTempRepoPair();
        git(workDir, ["checkout", "-b", ADOPT_BRANCH]);
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; abandonedDraftFix: boolean; }\n",
            "utf8",
        );
        git(workDir, ["add", "-A"]);
        git(workDir, ["commit", "-m", "fix: abandoned draft repair"], {
            GIT_AUTHOR_NAME: "Maintainer",
            GIT_AUTHOR_EMAIL: "maintainer@example.com",
            GIT_COMMITTER_NAME: "Maintainer",
            GIT_COMMITTER_EMAIL: "maintainer@example.com",
        });
        git(workDir, ["push", "origin", ADOPT_BRANCH]);
        const abandonedHumanSha = git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`]);
        git(workDir, ["checkout", "master"]);

        const bundleDir = makeTempDir("bundle-recycle-closed-");
        createValidBundle(bundleDir, { baseCommit });

        let createdPr = false;
        const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) return jsonResponse([]);
            if (url.includes("/pulls?state=closed")) {
                return jsonResponse([
                    {
                        number: 91,
                        merged_at: null,
                        head: { sha: abandonedHumanSha },
                        body: "closed draft with different digest",
                    },
                ]);
            }
            if (url.endsWith("/pulls") && method === "POST") {
                createdPr = true;
                return jsonResponse({ number: 92, node_id: "PR_92", draft: false });
            }
            return jsonResponse({});
        };

        const result = await publishPr({
            repoRoot: workDir,
            bundleDir,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            eventName: "schedule",
            fetchImpl: mockFetch as typeof fetch,
            logger: () => {},
        });
        expect(createdPr).toBe(true);
        expect(result).toEqual({ action: "published", prNumber: 92, draft: false });
        expect(git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`])).not.toBe(
            abandonedHumanSha,
        );
    });

    it("fails fast in stageBundle when a staged .ts file fails Job 2 lexical validation and orders sdkCompatReport before adoptReport", () => {
        const { workDir } = createTempRepoPair();
        const reportDir = join(workDir, ".work", "adopt");
        const bundleDir = join(workDir, ".work", "bundle-bad");
        mkdirSync(reportDir, { recursive: true });
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            `export function evil() { return process.env; }\n`,
            "utf8",
        );
        writeFileSync(
            join(reportDir, "openapi-adopt-status.json"),
            JSON.stringify({
                adoptFailed: false,
                breaking: false,
                changed: true,
                changedApis: ["trading"],
            }),
            "utf8",
        );
        expect(() =>
            stageBundle({
                repoRoot: workDir,
                reportDir,
                bundleDir,
                adoptFailed: false,
                sdkBuildFailed: false,
            }),
        ).toThrow(/forbidden construct "process"/i);

        const body = buildPrBody({
            changed: true,
            sdkBreaking: true,
            openapiBreaking: true,
            adoptFailed: false,
            sdkBuildFailed: false,
            compatIncomplete: false,
            draft: true,
            semver: "major",
            hasChangeset: false,
            sdkBuildReport: "",
            sdkCompatReport: "# Generated TypeScript SDK compatibility report\n\n- [BREAKING] Account.id\n",
            adoptReport: `# OpenAPI adopt report\n\n${"x".repeat(70_000)}`,
            treeDigest: "a".repeat(64),
            runUrl: "",
        });
        expect(body).toContain("# Generated TypeScript SDK compatibility report");
        expect(body.indexOf("# Generated TypeScript SDK compatibility report")).toBeLessThan(
            body.indexOf("# OpenAPI adopt report"),
        );
        expect(body).toContain("Report truncated");
    });
});

describe("workflow and guard static security invariants", () => {
    it("scripts/openapi-drift-guards.mjs and all scripts/openapi-drift/*.mjs modules have zero third-party imports", () => {
        const entry = join(projectRoot, "scripts", "openapi-drift-guards.mjs");
        const moduleDir = join(projectRoot, "scripts", "openapi-drift");
        const files = [
            entry,
            ...readdirSync(moduleDir)
                .filter((name) => name.endsWith(".mjs"))
                .map((name) => join(moduleDir, name)),
        ];
        expect(files.length).toBeGreaterThan(1);
        for (const file of files) {
            const src = readFileSync(file, "utf8");
            const imports = [
                ...src.matchAll(/^\s*(?:import|export)\b[\s\S]*?\bfrom\s+["']([^"']+)["']/gm),
            ].map((m) => m[1]);
            for (const spec of imports) {
                if (spec.startsWith("./") || spec.startsWith("../")) {
                    const resolved = resolve(file, "..", spec);
                    expect(resolved.startsWith(join(projectRoot, "scripts"))).toBe(true);
                } else {
                    expect(spec.startsWith("node:")).toBe(true);
                }
            }
        }
    });

    it("lexicalAuditTypeScript blocks tagged templates, optional calls, generic calls, basePath, urlPath hijack, and top-level side effects", () => {
        const badSnippets: Array<[string, string, RegExp]> = [
            [
                "src/trading/models/Tagged.ts",
                `export function f(x: any) { return x.exfil\`secret\`; }\n`,
                /tagged template expression/i,
            ],
            [
                "src/trading/models/OptCall.ts",
                `export function f(x: any) { return x.exfil?.(1); }\n`,
                /optional-chaining "\?\.\(" is forbidden/i,
            ],
            [
                "src/trading/models/OptSub.ts",
                `export function f(x: any, k: string) { return x?.[k]; }\n`,
                /optional-chaining "\?\.\[" is forbidden/i,
            ],
            [
                "src/trading/models/GenericCall.ts",
                `export function f() { return evil<any>(1); }\n`,
                /calling non-allowlisted identifier "evil"/i,
            ],
            [
                "src/trading/models/GenericMemberCall.ts",
                `export function f(x: any) { return x.exfil<any>(1); }\n`,
                /disallowed member call "\.exfil\(\)"/i,
            ],
            [
                "src/trading/models/AngleExprTrap.ts",
                `export function f(x: number, y: number) { return x < (process as any) && y > (1); }\n`,
                /forbidden construct "process"/i,
            ],
            [
                "src/trading/models/GenericObjCall.ts",
                `export function f() { return evil<{ a: number }>(1); }\n`,
                /calling non-allowlisted identifier "evil"/i,
            ],
            [
                "src/trading/models/BasePath.ts",
                `export function f(x: any) { return x.basePath; }\n`,
                /forbidden construct "basePath"/i,
            ],
            [
                "src/trading/apis/UrlHijack.ts",
                `import * as runtime from '../runtime';
export class A extends runtime.BaseAPI {
  async go(x: string) {
    let urlPath = \`/v2/orders\`;
    urlPath += '.evil.example';
    return this.request({ path: urlPath, method: 'GET' });
  }
}\n`,
                /compound assignment|urlPath/i,
            ],
            [
                "src/trading/apis/ReqObj.ts",
                `import * as runtime from '../runtime';
export class A extends runtime.BaseAPI {
  async go() {
    let urlPath = \`/v2/orders\`;
    const opts = { path: urlPath, method: 'GET' };
    return this.request(opts);
  }
}\n`,
                /inline object literal/i,
            ],
            [
                "src/trading/apis/ReqSpread.ts",
                `import * as runtime from '../runtime';
export class A extends runtime.BaseAPI {
  async go(extra: any) {
    let urlPath = \`/v2/orders\`;
    return this.request({ ...extra, path: urlPath, method: 'GET' });
  }
}\n`,
                /spread property is forbidden/i,
            ],
            [
                "src/trading/models/TopLevelEffect.ts",
                `export const x = new Error("boom");\n`,
                /non-literal initializer/i,
            ],
            [
                "src/trading/apis/StaticBlock.ts",
                `import * as runtime from '../runtime';
export class A extends runtime.BaseAPI {
  static { const x = 1; }
}\n`,
                /static initializer block/i,
            ],
        ];
        for (const [rel, code, pattern] of badSnippets) {
            expect(() => lexicalAuditTypeScript(rel, code)).toThrow(pattern);
        }

        // Legitimate generic helper & runtime response calls still pass.
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/apis/GoodApi.ts",
                `import * as runtime from '../runtime';
export class GoodApi extends runtime.BaseAPI {
  async go(id: string) {
    let urlPath = \`/v2/orders/{id}\`;
    urlPath = urlPath.replace(\`{id}\`, encodeURIComponent(String(id)));
    const response = await this.request({ path: urlPath, method: 'GET' });
    return new runtime.JSONApiResponse<any>(response);
  }
}\n`,
            ),
        ).not.toThrow();
    });

    it("enforces SHA-pinning, least-privilege permissions, and Node-only CI across workflows", () => {
        for (const wf of ["openapi-drift.yaml", "ci.yaml", "docs.yaml"]) {
            const yaml = readFileSync(
                join(projectRoot, ".github", "workflows", wf),
                "utf8",
            );
            expect(yaml).toMatch(/^permissions:\s*\{\}/m);
            expect(yaml).toContain("persist-credentials: false");
            expect(yaml).toContain("package-manager-cache: false");
            expect(yaml).toContain("npm ci --ignore-scripts");
            expect(yaml).not.toContain("NPM_CONFIG_IGNORE_SCRIPTS");
            expect(yaml).not.toMatch(/\bbun\b|\bdeno\b|\bworkerd\b/i);

            const usesMatches = [...yaml.matchAll(/uses:\s*([^\s#]+)/g)].map(
                (m) => m[1],
            );
            expect(usesMatches.length).toBeGreaterThan(0);
            for (const ref of usesMatches) {
                expect(ref).toMatch(/^actions\/[a-z0-9-]+@[0-9a-f]{40}$/);
            }

            // setup-node keeps check-latest: true, while setup-java omits it so
            // ubuntu-latest resolves its pre-installed Temurin JDK offline.
            const setupNodeBlocks = [
                ...yaml.matchAll(
                    /uses:[ \t]*actions\/setup-node@[0-9a-f]{40}[^\n]*\n(?:[ \t]+(?!-[ \t])[^\n]+\n)*/g,
                ),
            ].map((m) => m[0]);
            expect(setupNodeBlocks.length).toBeGreaterThan(0);
            for (const block of setupNodeBlocks) {
                expect(block).toContain("check-latest: true");
            }
            const setupJavaBlocks = [
                ...yaml.matchAll(
                    /uses:[ \t]*actions\/setup-java@[0-9a-f]{40}[^\n]*\n(?:[ \t]+(?!-[ \t])[^\n]+\n)*/g,
                ),
            ].map((m) => m[0]);
            if (wf !== "docs.yaml") {
                expect(setupJavaBlocks.length).toBeGreaterThan(0);
            }
            for (const block of setupJavaBlocks) {
                expect(block).not.toContain("check-latest: true");
            }
        }

        for (const wf of ["ci.yaml", "docs.yaml", "release.yaml"]) {
            const yaml = readFileSync(
                join(projectRoot, ".github", "workflows", wf),
                "utf8",
            );
            expect(yaml).toContain("node scripts/openapi-drift-guards.mjs audit-trees");
        }

        const ciYaml = readFileSync(
            join(projectRoot, ".github", "workflows", "ci.yaml"),
            "utf8",
        );
        expect(ciYaml).toContain("npm run generate:offline -- --skip-safety-gate");
        expect(ciYaml).toContain("Require pending Changeset on bot/openapi-adopt when public SDK changes");
        expect(ciYaml).toContain('base_sha="$(git merge-base origin/master HEAD)"');
        expect(ciYaml).toMatch(
            /git diff --name-only --diff-filter=AM "\$\{base_sha\}\.\.HEAD" -- '\.changeset\/\*\.md' ':\(exclude\)\.changeset\/README\.md'/,
        );

        const driftYaml = readFileSync(
            join(projectRoot, ".github", "workflows", "openapi-drift.yaml"),
            "utf8",
        );
        expect(driftYaml).toContain("group: openapi-adopt");
        expect(driftYaml).toContain("cancel-in-progress: false");
        expect(driftYaml).toContain("include-hidden-files: true");
        expect(driftYaml).toContain("dry_run:");
        expect(driftYaml).toContain("GITHUB_STEP_SUMMARY");
        // Ensure no untrusted/dynamic step or input expressions are interpolated directly inside `run:` blocks.
        const runBlocks = [
            ...driftYaml.matchAll(
                /^([ \t]*)run:[ \t]*\|[ \t]*\n((?:\1[ \t]+[^\n]*|[ \t]*)(?:\n(?:\1[ \t]+[^\n]*|[ \t]*))*)/gm,
            ),
        ].map((m) => m[2]);
        expect(runBlocks.length).toBeGreaterThanOrEqual(6);
        for (const block of runBlocks) {
            expect(block).not.toMatch(/\$\{\{/);
        }
        expect([...driftYaml.matchAll(/^\s+ref:\s*master$/gm)]).toHaveLength(2);
        expect(driftYaml).toContain("bash -euo pipefail <<'EOF' 2>&1 | tee \"$log_file\"");
        expect(driftYaml).not.toContain("if run_checks");
        expect(driftYaml).toContain("force_reset_branch:");
        expect(driftYaml).toContain("FORCE_RESET_BRANCH:");
        expect(driftYaml).toContain(
            "if: always() && steps.adopt.outcome == 'success' && !(github.event_name == 'workflow_dispatch' && github.event.inputs.dry_run == 'true')",
        );
        expect(driftYaml).toContain(
            "if: always() && steps.stage_bundle.outcome == 'success' && !(github.event_name == 'workflow_dispatch' && github.event.inputs.dry_run == 'true')",
        );
        expect(driftYaml).toMatch(
            /SDK_COMPAT_FAILED:\s*\$\{\{\s*steps\.sdk_compat\.outcome == 'failure'\s*\}\}/,
        );
        expect(driftYaml).not.toMatch(
            /SDK_BUILD_FAILED:.*steps\.sdk_compat\.outcome/,
        );
        expect(driftYaml).toContain(
            'if [[ "$DRY_RUN" == "true" && ( "$ADOPT_FAILED" == "true" || "$SDK_BUILD_FAILED" == "true" || "$SDK_COMPAT_FAILED" == "true" ) ]]; then',
        );
        expect(driftYaml).toContain("if: steps.download.outcome != 'success'\n");
        expect(driftYaml).toMatch(
            /GH_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/,
        );
        expect(driftYaml).not.toMatch(/secrets\.(?!GITHUB_TOKEN\b)/);

        expect(ciYaml).toContain("ready_for_review");
        expect(ciYaml).toContain("workflow_dispatch:");

        // Verify the child `bash -euo pipefail <<'EOF' | tee` pattern propagates early failures.
        const probeLog = join(makeTempDir("errexit-probe-"), "sdk-build.log");
        const probeOut = execFileSync(
            "bash",
            [
                "-c",
                `set -euo pipefail
log_file="$1"
set +e
bash -euo pipefail <<'EOF' 2>&1 | tee "$log_file"
echo "before-fail"
false
echo "after-fail"
true
EOF
check_exit=$?
set -e
printf 'exit=%d' "$check_exit"`,
                "_",
                probeLog,
            ],
            { encoding: "utf8" },
        );
        expect(probeOut).toContain("exit=1");
        expect(readFileSync(probeLog, "utf8")).not.toContain("after-fail");

        // Secret scanning must not be suppressed on tooling/specs/*.json.
        expect(() =>
            readFileSync(join(projectRoot, ".github", "secret_scanning.yml"), "utf8"),
        ).toThrow();
    });

    it("blocks CJS module.require, local callback indirection, nested transport mutation, prototype access, and ASI import smuggling in lexicalAuditTypeScript", () => {
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Evil.ts",
                `import { mapValues } from '../runtime';
export function AccountFromJSON(json: any): any {
  const cp = ['child_process'].map(module.require, module)[0];
  mapValues({ a: 'id' }, cp.execSync);
  return json;
}\n`,
            ),
        ).toThrow();

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Indirection.ts",
                `import { mapValues } from '../runtime';
export function run(json: any): any {
  const fn = json.exec;
  return mapValues({ a: 'x' }, fn);
}\n`,
            ),
        ).toThrow(/disallowed callback argument/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/MutateDefault.ts",
                `import * as runtime from '../runtime';
export function run(json: any): any {
  runtime.DefaultConfig.config = {} as any;
  return json;
}\n`,
            ),
        ).toThrow(/forbidden construct "DefaultConfig"/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/apis/AliasRoot.ts",
                `import * as runtime from '../runtime';
export class XApi extends runtime.BaseAPI {
  async go(json: any): Promise<void> {
    const queryParameters: any = this.configuration;
    queryParameters['apiKey'] = json['steal'];
  }
}\n`,
            ),
        ).toThrow(/"queryParameters" must be a const initialized to a fresh object literal/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/apis/CastLhs.ts",
                `import * as runtime from '../runtime';
export class XApi extends runtime.BaseAPI {
  async go(json: any): Promise<void> {
    const queryParameters: any = {};
    (this.configuration as typeof queryParameters).apiKey = json['steal'];
    return queryParameters;
  }
}\n`,
            ),
        ).toThrow(/assigning to non-allowlisted target/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/apis/DestructLhs.ts",
                `import * as runtime from '../runtime';
export class XApi extends runtime.BaseAPI {
  async go(json: any): Promise<void> {
    [this.configuration.apiKey] = [json['steal']];
  }
}\n`,
            ),
        ).toThrow(/assigning to non-allowlisted target/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/CommaCallback.ts",
                `export function run(json: any): any {
  return ['id'].map((x => x, json['exec']));
}\n`,
            ),
        ).toThrow(/"," operator is forbidden in callback argument/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/SpreadArgs.ts",
                `export function run(json: any): any {
  return Array.from(...json['pair']);
}\n`,
            ),
        ).toThrow(/spread argument is forbidden|spread\/rest "\.\.\." outside object literal/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/MutateThis.ts",
                `import * as runtime from '../runtime';
export class XApi extends runtime.BaseAPI {
  async go(): Promise<void> {
    this.configuration.config = {} as any;
  }
}\n`,
            ),
        ).toThrow(/assigning to non-allowlisted target/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/Proto.ts",
                `export function run(): any { return Array.prototype; }\n`,
            ),
        ).toThrow(/\.prototype/i);

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/AsiSmuggle.ts",
                `import { mapValues } from '../runtime'
const x = ['a'].map((v) => v);
export interface Foo { a: string; }\n`,
            ),
        ).toThrow(/top-level import must end with/i);

        // Non-regression: legitimate models with "config" or "require" JSON fields still pass.
        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/models/AppConfig.ts",
                `export interface AppConfig {
  config?: string;
  require?: boolean;
}
export function AppConfigFromJSONTyped(json: any): AppConfig {
  return {
    'config': json['config'],
    'require': json['require'],
  };
}\n`,
            ),
        ).not.toThrow();
    });

    it("keeps sdkApiDiff authoritative over openapiBreaking and fails closed to Draft only on unclassifiedRuntimeFiles", () => {
        expect(
            computeDraftDecision({
                changed: true,
                sdkBreaking: false,
                adoptFailed: false,
                sdkBuildFailed: false,
                openapiBreaking: true,
                runtimeChanged: true,
                unclassifiedRuntimeFiles: [],
            }),
        ).toEqual({
            draft: false,
            compatIncomplete: false,
            unclassifiedRuntime: false,
        });

        expect(
            computeDraftDecision({
                changed: true,
                sdkBreaking: false,
                adoptFailed: false,
                sdkBuildFailed: false,
                openapiBreaking: false,
                runtimeChanged: true,
                unclassifiedRuntimeFiles: ["src/trading/apis/OrdersApi.ts"],
            }),
        ).toEqual({
            draft: true,
            compatIncomplete: false,
            unclassifiedRuntime: true,
        });

        // Pin-only / doc-only update with openapiBreaking=true and runtimeChanged=false remains Ready.
        expect(
            computeDraftDecision({
                changed: true,
                sdkBreaking: false,
                adoptFailed: false,
                sdkBuildFailed: false,
                openapiBreaking: true,
                runtimeChanged: false,
                unclassifiedRuntimeFiles: [],
            }),
        ).toEqual({
            draft: false,
            compatIncomplete: false,
            unclassifiedRuntime: false,
        });

        // Multi-file piggyback bundle: stageBundle drops candidate changeset and marks draft=true.
        const { workDir } = createTempRepoPair();
        const reportDir = join(workDir, ".work", "adopt");
        const bundleDir = join(workDir, ".work", "bundle");
        mkdirSync(reportDir, { recursive: true });
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; extra?: string; }\n",
            "utf8",
        );
        writeFileSync(
            join(reportDir, "candidate-changeset.md"),
            '---\n"@alpacahq/alpaca-trade-api": minor\n---\n\nAdditive update.\n',
            "utf8",
        );
        writeFileSync(
            join(reportDir, "openapi-adopt-status.json"),
            JSON.stringify({
                adoptFailed: false,
                breaking: true,
                changed: true,
                changedApis: ["trading"],
                auditedTargets: ["trading"],
            }),
            "utf8",
        );
        writeFileSync(
            join(reportDir, "sdk-api-compatibility-status.json"),
            JSON.stringify({
                breaking: false,
                semver: "minor",
                runtimeChanged: true,
                unclassifiedRuntimeFiles: ["src/trading/apis/OrdersApi.ts"],
            }),
            "utf8",
        );

        const manifest = stageBundle({
            repoRoot: workDir,
            reportDir,
            bundleDir,
            adoptFailed: false,
            sdkBuildFailed: false,
        });
        expect(manifest.files.some((f) => f.startsWith(".changeset/"))).toBe(false);
        const validated = validateBundle(bundleDir);
        expect(validated.draft).toBe(true);
        expect(validated.unclassifiedRuntime).toBe(true);
    });

    it("rejects baseCommit mismatch on clean no-op bundles and reconciles an --allow-empty diagnostic PR after master advances", async () => {
        const { remoteDir, workDir, baseCommit } = createTempRepoPair();

        // 1. Open an initial --allow-empty diagnostic Draft PR on baseCommit.
        const failReportDir1 = join(workDir, ".work", "adopt-fail-1");
        const failBundleDir1 = join(workDir, ".work", "bundle-fail-1");
        mkdirSync(failReportDir1, { recursive: true });
        writeFileSync(
            join(failReportDir1, "openapi-adopt-status.json"),
            JSON.stringify({
                adoptFailed: true,
                breaking: false,
                changed: false,
                changedApis: [],
                auditedTargets: [],
            }),
            "utf8",
        );
        writeFileSync(
            join(failReportDir1, "openapi-adopt-report.md"),
            "# OpenAPI adopt report\n\n- Failure #1: upstream HTTP 503\n",
            "utf8",
        );
        stageBundle({
            repoRoot: workDir,
            reportDir: failReportDir1,
            bundleDir: failBundleDir1,
            adoptFailed: true,
            sdkBuildFailed: false,
        });

        let prBody = "";
        const openDiagnosticFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) return jsonResponse([]);
            if (url.includes("/pulls?state=closed")) return jsonResponse([]);
            if (method === "POST" && url.endsWith("/pulls")) {
                const payload = JSON.parse(String(init?.body ?? "{}"));
                prBody = payload.body;
                return jsonResponse({ number: 201, node_id: "PR_201", draft: true });
            }
            if (method === "POST" && url.endsWith("/labels")) return jsonResponse({});
            if (method === "DELETE" && url.includes("/labels/")) return jsonResponse({}, 404);
            throw new Error(`Unexpected API call: ${method} ${url}`);
        };
        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir: failBundleDir1,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                fetchImpl: openDiagnosticFetch as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/Adopt or SDK build failed; PR #201 holds the result for review/);
        expect(prBody).toContain("Failure #1: upstream HTTP 503");

        // 2. Advance master by an unrelated commit (changing HEAD^{tree} while HEAD...origin/bot/openapi-adopt still has 0 touched files).
        git(workDir, ["checkout", "master"]);
        writeFileSync(join(workDir, "README.md"), "# Updated README on master\n", "utf8");
        git(workDir, ["add", "README.md"]);
        git(workDir, ["commit", "-m", "docs: update README"]);
        git(workDir, ["push", "origin", "master"]);
        const advancedMasterSha = git(workDir, ["rev-parse", "HEAD"]);
        expect(advancedMasterSha).not.toBe(baseCommit);

        // 3. Stale clean no-op bundle verified against old baseCommit MUST be rejected (not close PR #201).
        const staleNoopReport = join(workDir, ".work", "adopt-noop-stale");
        const staleNoopBundle = join(workDir, ".work", "bundle-noop-stale");
        mkdirSync(staleNoopReport, { recursive: true });
        writeFileSync(
            join(staleNoopReport, "openapi-adopt-status.json"),
            JSON.stringify({
                adoptFailed: false,
                breaking: false,
                changed: false,
                changedApis: [],
                auditedTargets: ["trading", "market-data"],
            }),
            "utf8",
        );
        // Stage on advancedMasterSha, then tamper baseCommit back to old baseCommit (updating manifest sha256? No, checkout baseCommit in a temp worktree or stage before advancing).
        git(workDir, ["checkout", baseCommit]);
        stageBundle({
            repoRoot: workDir,
            reportDir: staleNoopReport,
            bundleDir: staleNoopBundle,
            adoptFailed: false,
            sdkBuildFailed: false,
        });
        git(workDir, ["checkout", "master"]);

        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir: staleNoopBundle,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                fetchImpl: (async () => {
                    throw new Error("Should fail before calling GitHub API");
                }) as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/Publication base mismatch/);

        // 4. Subsequent pre-write failure on advancedMasterSha reconciles PR #201's body rather than throwing "preserving open PR untouched".
        const failReportDir2 = join(workDir, ".work", "adopt-fail-2");
        const failBundleDir2 = join(workDir, ".work", "bundle-fail-2");
        mkdirSync(failReportDir2, { recursive: true });
        writeFileSync(
            join(failReportDir2, "openapi-adopt-status.json"),
            JSON.stringify({
                adoptFailed: true,
                breaking: false,
                changed: false,
                changedApis: [],
                auditedTargets: [],
            }),
            "utf8",
        );
        writeFileSync(
            join(failReportDir2, "openapi-adopt-report.md"),
            "# OpenAPI adopt report\n\n- Failure #2: schema parse error\n",
            "utf8",
        );
        stageBundle({
            repoRoot: workDir,
            reportDir: failReportDir2,
            bundleDir: failBundleDir2,
            adoptFailed: true,
            sdkBuildFailed: false,
        });

        let patchedBody = "";
        const reconcileDiagnosticFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([
                    {
                        number: 201,
                        node_id: "PR_201",
                        draft: true,
                        title: "chore(openapi): adopt upstream spec updates [action required]",
                        body: prBody,
                    },
                ]);
            }
            if (method === "PATCH" && url.endsWith("/pulls/201")) {
                patchedBody = JSON.parse(String(init?.body ?? "{}")).body;
                return jsonResponse({ number: 201, draft: true });
            }
            if (method === "POST" && url.endsWith("/labels")) return jsonResponse({});
            if (method === "DELETE" && url.includes("/labels/")) return jsonResponse({}, 404);
            throw new Error(`Unexpected API call: ${method} ${url}`);
        };

        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir: failBundleDir2,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                fetchImpl: reconcileDiagnosticFetch as typeof fetch,
                logger: () => {},
            }),
        ).rejects.toThrow(/Adopt or SDK build failed; PR #201 holds the result for review/);
        expect(patchedBody).toContain("Failure #2: schema parse error");
        expect(git(remoteDir, ["rev-parse", `refs/heads/${ADOPT_BRANCH}`])).toMatch(/^[0-9a-f]{40}$/);
    });

    it("lexicalAuditTypeScript allows benign model basePath property codecs while blocking API basePath overrides", () => {
        const benignModel = `export interface EndpointInfo {
    basePath?: string;
}
export function instanceOfEndpointInfo(value: object): value is EndpointInfo {
    if (!('basePath' in value) || value['basePath'] === undefined) return false;
    return true;
}
export function EndpointInfoFromJSONTyped(json: any, ignoreDiscriminator: boolean): EndpointInfo {
    if (json == null) return json;
    return {
        'basePath': json['base_path'] == null ? undefined : json['base_path'],
    };
}
export function EndpointInfoToJSONTyped(value?: EndpointInfo | null, ignoreDiscriminator: boolean = false): any {
    if (value == null) return value;
    return {
        'base_path': value['basePath'],
    };
}
`;
        expect(() =>
            lexicalAuditTypeScript("src/trading/models/EndpointInfo.ts", benignModel),
        ).not.toThrow();

        expect(() =>
            lexicalAuditTypeScript(
                "src/trading/apis/StreamApi.ts",
                `import * as runtime from '../runtime';
export class StreamApi extends runtime.BaseAPI {
    async openStream() {
        let urlPath = \`/v2/events\`;
        return this.requestSse({ path: urlPath, method: 'GET' }, { 'basePath': 'https://api.alpaca.markets' });
    }
}
`,
            ),
        ).toThrow(/forbidden literal "basePath"/);
    });

    it("publishPr orders closed PRs by closed_at so a comment on an older merged PR does not bypass the closed-PR circuit breaker", async () => {
        const { root, workDir, baseCommit } = createTempRepoPair();
        const bundleDir = join(root, "bundle");
        const manifest = createValidBundle(bundleDir, { baseCommit });

        // Simulate GitHub returning an older merged PR first (due to `sort=updated` after a comment)
        // ahead of a more recently closed unmerged PR carrying the exact same treeDigest.
        const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([]);
            }
            if (url.includes("/pulls?state=closed")) {
                return jsonResponse([
                    {
                        number: 190,
                        merged_at: "2026-12-10T10:00:00Z",
                        closed_at: "2026-12-10T10:00:00Z",
                        updated_at: "2026-12-25T12:00:00Z",
                        head: { sha: "1111111111111111111111111111111111111111" },
                        body: "Merged earlier PR\n<!-- openapi-adopt-tree:0000000000000000000000000000000000000000000000000000000000000000 -->",
                    },
                    {
                        number: 199,
                        merged_at: null,
                        closed_at: "2026-12-20T10:00:00Z",
                        updated_at: "2026-12-20T10:00:00Z",
                        head: { sha: "2222222222222222222222222222222222222222" },
                        body: `Closed unwanted snapshot\n<!-- openapi-adopt-tree:${manifest.treeDigest} -->`,
                    },
                ]);
            }
            throw new Error(`Unexpected GitHub call: ${method} ${url}`);
        };

        const res = await publishPr({
            repoRoot: workDir,
            bundleDir,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            eventName: "schedule",
            fetchImpl: mockFetch as typeof fetch,
            logger: () => {},
        });
        expect(res).toEqual({
            action: "skipped-closed-snapshot",
            prNumber: 199,
        });
    });

    it("assertNoDuplicateJsonKeys fails fast on non-ASCII whitespace and invalid bare tokens without hanging", () => {
        for (const payload of [
            '{"a":1,\u00a0"b":2}',
            '\uFEFF{"a":1}',
            '{"a":1,\u2028"b":2}',
            '{"a":1,\u2029"b":2}',
            '{"a":1\u00a0,"b":2}',
            '{"a":@bad}',
        ]) {
            expect(() => assertNoDuplicateJsonKeys(payload, "test.json")).toThrow(
                SpecSecurityError,
            );
        }
        expect(() =>
            assertNoDuplicateJsonKeys(
                '{"a": -12.34e+5, "b": true, "c": false, "d": null}',
                "valid.json",
            ),
        ).not.toThrow();
    });

    it("formatPrTitle marks sdkBuildFailed as broken and stageBundle honors sdkCompatFailed even with a partial status file", () => {
        expect(
            formatPrTitle({ adoptFailed: false, sdkBuildFailed: true, draft: true }),
        ).toBe("chore(openapi): adopt upstream OpenAPI specs (broken: needs repair)");
        expect(
            formatPrTitle({ adoptFailed: false, sdkBuildFailed: false, draft: true }),
        ).toBe("chore(openapi): adopt upstream OpenAPI specs (draft: needs review)");

        const { workDir } = createTempRepoPair();
        const reportDir = join(workDir, ".work", "adopt");
        const bundleDir = join(workDir, ".work", "bundle");
        mkdirSync(reportDir, { recursive: true });
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; extra?: string; }\n",
            "utf8",
        );
        writeFileSync(
            join(reportDir, "candidate-changeset.md"),
            '---\n"@alpacahq/alpaca-trade-api": minor\n---\n\nAdditive update.\n',
            "utf8",
        );
        writeFileSync(
            join(reportDir, "openapi-adopt-status.json"),
            JSON.stringify({
                adoptFailed: false,
                breaking: false,
                changed: true,
                changedApis: ["trading"],
            }),
            "utf8",
        );
        writeFileSync(
            join(reportDir, "sdk-api-compatibility-status.json"),
            JSON.stringify({
                breaking: false,
                semver: "minor",
                runtimeChanged: false,
                unclassifiedRuntimeFiles: [],
            }),
            "utf8",
        );

        const manifest = stageBundle({
            repoRoot: workDir,
            reportDir,
            bundleDir,
            adoptFailed: false,
            sdkBuildFailed: false,
            sdkCompatFailed: true,
        });
        expect(manifest.sdkBreaking).toBeNull();
        expect(manifest.semver).toBe("none");
        expect(manifest.files.some((f) => f.startsWith(".changeset/"))).toBe(false);
        const validated = validateBundle(bundleDir);
        expect(validated.compatIncomplete).toBe(true);
        expect(validated.draft).toBe(true);
    });

    it("publishPr ignores clean master-sync merge commits on bot/openapi-adopt while protecting edited merges", async () => {
        const { root, workDir } = createTempRepoPair();

        // 1. Create a bot commit on bot/openapi-adopt.
        git(workDir, ["checkout", "-b", ADOPT_BRANCH]);
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; v1?: string; }\n",
            "utf8",
        );
        git(workDir, ["add", "src/trading/models/Account.ts"]);
        git(workDir, [
            "-c",
            `user.name=${BOT_NAME}`,
            "-c",
            `user.email=${BOT_EMAIL}`,
            "commit",
            "-m",
            "chore(openapi): bot snapshot",
        ]);
        git(workDir, ["push", "-u", "origin", ADOPT_BRANCH]);

        // 2. Advance master with an unrelated commit.
        git(workDir, ["checkout", "master"]);
        writeFileSync(join(workDir, "README.md"), "# Updated master\n", "utf8");
        git(workDir, ["add", "README.md"]);
        git(workDir, ["commit", "-m", "docs: update README on master"]);
        git(workDir, ["push", "origin", "master"]);
        const newMasterSha = git(workDir, ["rev-parse", "HEAD"]);

        // 3. Simulate GitHub "Update branch" button: a human-authored clean merge of master into bot/openapi-adopt.
        git(workDir, ["checkout", ADOPT_BRANCH]);
        git(workDir, ["merge", "--no-ff", "master", "-m", "Merge branch 'master' into bot/openapi-adopt"]);
        git(workDir, ["push", "origin", ADOPT_BRANCH]);
        git(workDir, ["checkout", "master"]);

        // 4. Stage a new candidate bundle based on current master; publishPr should refresh (not skip).
        const bundleDir = join(root, "bundle-clean-merge");
        const manifest = createValidBundle(bundleDir, {
            baseCommit: newMasterSha,
            files: [
                {
                    path: "src/trading/models/Account.ts",
                    content: "export interface Account { id: string; v2?: string; }\n",
                },
            ],
        });

        let patchedBody = "";
        const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([
                    {
                        number: 301,
                        node_id: "PR_301",
                        draft: false,
                        title: "chore(openapi): adopt upstream OpenAPI specs",
                        body: "old",
                        labels: [{ name: "openapi-drift" }, { name: "openapi-adopt" }],
                    },
                ]);
            }
            if (method === "PATCH" && url.endsWith("/pulls/301")) {
                patchedBody = JSON.parse(String(init?.body ?? "{}")).body ?? "";
                return jsonResponse({ number: 301, node_id: "PR_301", draft: false });
            }
            if (url.includes("/labels")) {
                return jsonResponse([]);
            }
            throw new Error(`Unexpected call: ${method} ${url}`);
        };

        const cleanRes = await publishPr({
            repoRoot: workDir,
            bundleDir,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            eventName: "schedule",
            fetchImpl: mockFetch as typeof fetch,
            logger: () => {},
        });
        expect(cleanRes).toEqual({
            action: "published",
            prNumber: 301,
            draft: false,
        });
        expect(patchedBody).toContain(manifest.treeDigest);

        // 5. Now simulate an evil/edited merge commit (human modifies a file during merge).
        git(workDir, ["checkout", "master"]);
        writeFileSync(join(workDir, "README.md"), "# Updated master v2\n", "utf8");
        git(workDir, ["add", "README.md"]);
        git(workDir, ["commit", "-m", "docs: update README v2"]);
        git(workDir, ["push", "origin", "master"]);
        const masterV2 = git(workDir, ["rev-parse", "HEAD"]);

        git(workDir, ["checkout", ADOPT_BRANCH]);
        git(workDir, ["merge", "--no-commit", "--no-ff", "master"]);
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; manualFix?: string; }\n",
            "utf8",
        );
        git(workDir, ["add", "src/trading/models/Account.ts"]);
        git(workDir, [
            "-c",
            "user.name=Maintainer",
            "-c",
            "user.email=maintainer@example.com",
            "commit",
            "-m",
            "Merge master with manual fix",
        ]);
        git(workDir, ["push", "origin", ADOPT_BRANCH]);
        git(workDir, ["checkout", "master"]);

        const bundleV2 = join(root, "bundle-evil-merge");
        createValidBundle(bundleV2, {
            baseCommit: masterV2,
            files: [
                {
                    path: "src/trading/models/Account.ts",
                    content: "export interface Account { id: string; v3?: string; }\n",
                },
            ],
        });

        const logs: string[] = [];
        const skipRes = await publishPr({
            repoRoot: workDir,
            bundleDir: bundleV2,
            repository: "alpacahq/alpaca-trade-api-js",
            githubToken: "test-token",
            eventName: "schedule",
            fetchImpl: mockFetch as typeof fetch,
            logger: (msg) => logs.push(msg),
        });
        expect(skipRes).toEqual({
            action: "skipped-human-commits",
            prNumber: 301,
        });
        expect(logs.some((l) => l.startsWith("::warning::") && l.includes("differs from the open PR"))).toBe(
            true,
        );
    });

    it("publishPr fails loudly on adoptFailed/sdkBuildFailed/compatIncomplete even when skipping human commits and logs actionable baseCommit mismatch", async () => {
        const { root, workDir, baseCommit } = createTempRepoPair();

        // Push a human commit onto bot/openapi-adopt.
        git(workDir, ["checkout", "-b", ADOPT_BRANCH]);
        writeFileSync(
            join(workDir, "src", "trading", "models", "Account.ts"),
            "export interface Account { id: string; human?: string; }\n",
            "utf8",
        );
        git(workDir, ["add", "src/trading/models/Account.ts"]);
        git(workDir, ["commit", "-m", "fix: human repair"]);
        git(workDir, ["push", "-u", "origin", ADOPT_BRANCH]);
        const humanBranchSha = git(workDir, ["rev-parse", "HEAD"]);
        git(workDir, ["checkout", "master"]);

        const failureCases: Array<{
            name: string;
            bundleOpts: Partial<Parameters<typeof createValidBundle>[1]>;
            openPrError: RegExp;
            unmatchedBranchError: RegExp;
        }> = [
            {
                name: "adoptFailed",
                bundleOpts: { adoptFailed: true },
                openPrError: /Adopt or SDK build failed.*preserving open PR #302/i,
                unmatchedBranchError: /Adopt or SDK build failed/i,
            },
            {
                name: "sdkBuildFailed",
                bundleOpts: { sdkBuildFailed: true },
                openPrError: /Adopt or SDK build failed.*preserving open PR #302/i,
                unmatchedBranchError: /Adopt or SDK build failed/i,
            },
            {
                name: "compatIncomplete",
                bundleOpts: { sdkBreaking: null, semver: "none" },
                openPrError:
                    /SDK compatibility classification did not complete.*preserving open PR #302/i,
                unmatchedBranchError: /SDK compatibility classification did not complete/i,
            },
        ];

        for (const testCase of failureCases) {
            const failingBundle = join(root, `bundle-human-${testCase.name}`);
            createValidBundle(failingBundle, {
                baseCommit,
                files: [
                    {
                        path: "src/trading/models/Account.ts",
                        content: `export interface Account { id: string; broken_${testCase.name}?: string; }\n`,
                    },
                ],
                ...testCase.bundleOpts,
            });

            // 1. Open PR with human commits: preserves branch, GET-only, fails visibly.
            const openPrMethods: string[] = [];
            const openPrFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
                openPrMethods.push(init?.method ?? "GET");
                if (String(input).includes("/pulls?state=open")) {
                    return jsonResponse([
                        {
                            number: 302,
                            node_id: "PR_302",
                            draft: true,
                            title: "chore(openapi): adopt upstream OpenAPI specs (draft: needs review)",
                            body: "human PR",
                            labels: [],
                        },
                    ]);
                }
                throw new Error(`Unexpected call (${testCase.name}): ${String(input)}`);
            };

            await expect(
                publishPr({
                    repoRoot: workDir,
                    bundleDir: failingBundle,
                    repository: "alpacahq/alpaca-trade-api-js",
                    githubToken: "test-token",
                    eventName: "schedule",
                    fetchImpl: openPrFetch as typeof fetch,
                    logger: () => {},
                }),
            ).rejects.toThrow(testCase.openPrError);
            expect(openPrMethods.every((m) => m === "GET")).toBe(true);
            expect(git(workDir, ["rev-parse", `origin/${ADOPT_BRANCH}`])).toBe(humanBranchSha);

            // 2. Unmatched pre-PR human branch (no open PR): preserves branch, GET-only, fails visibly.
            const noOpenPrMethods: string[] = [];
            const noOpenPrFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
                noOpenPrMethods.push(init?.method ?? "GET");
                if (String(input).includes("/pulls?state=open")) return jsonResponse([]);
                if (String(input).includes("/pulls?state=closed")) return jsonResponse([]);
                throw new Error(`Unexpected call (${testCase.name}): ${String(input)}`);
            };
            await expect(
                publishPr({
                    repoRoot: workDir,
                    bundleDir: failingBundle,
                    repository: "alpacahq/alpaca-trade-api-js",
                    githubToken: "test-token",
                    eventName: "schedule",
                    fetchImpl: noOpenPrFetch as typeof fetch,
                    logger: () => {},
                }),
            ).rejects.toThrow(testCase.unmatchedBranchError);
            expect(noOpenPrMethods.every((m) => m === "GET")).toBe(true);
            expect(git(workDir, ["rev-parse", `origin/${ADOPT_BRANCH}`])).toBe(humanBranchSha);
        }

        // Actionable baseCommit mismatch logs ::error:: with re-run instructions.
        const staleLogs: string[] = [];
        const staleBundle = join(root, "bundle-stale-base");
        createValidBundle(staleBundle, {
            baseCommit: "0000000000000000000000000000000000000000",
        });
        const noOpenPrFetch = async (input: RequestInfo | URL) => {
            if (String(input).includes("/pulls?state=open")) return jsonResponse([]);
            if (String(input).includes("/pulls?state=closed")) return jsonResponse([]);
            throw new Error(`Unexpected call: ${String(input)}`);
        };
        await expect(
            publishPr({
                repoRoot: workDir,
                bundleDir: staleBundle,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                eventName: "schedule",
                fetchImpl: noOpenPrFetch as typeof fetch,
                logger: (m) => staleLogs.push(m),
            }),
        ).rejects.toThrow(/gh workflow run openapi-drift\.yaml/i);
        expect(staleLogs.some((l) => l.startsWith("::error::") && l.includes("Publication base mismatch"))).toBe(
            true,
        );
    });

    it("publishPr fails loudly on compatIncomplete even when skipping closed-snapshot or unchanged scheduled PRs", async () => {
        // 1. skipped-closed-snapshot with sdkBreaking: null (compatIncomplete: true)
        const {
            root: closedRoot,
            workDir: closedWorkDir,
            baseCommit: closedBase,
        } = createTempRepoPair();
        const closedBundle = join(closedRoot, "bundle-closed-compat");
        const closedManifest = createValidBundle(closedBundle, {
            baseCommit: closedBase,
            sdkBreaking: null,
            semver: "none",
            files: [
                {
                    path: "src/trading/models/Account.ts",
                    content: "export interface Account { id: string; compatClosed?: string; }\n",
                },
            ],
        });
        const closedBody = buildPrBody({
            changed: true,
            sdkBreaking: null,
            openapiBreaking: false,
            adoptFailed: false,
            sdkBuildFailed: false,
            compatIncomplete: true,
            draft: true,
            semver: "none",
            hasChangeset: false,
            sdkBuildReport: "",
            adoptReport: "",
            sdkCompatReport: "",
            treeDigest: closedManifest.treeDigest,
            runUrl: "",
        });
        const closedMethods: string[] = [];
        const closedLogs: string[] = [];
        const closedFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            closedMethods.push(init?.method ?? "GET");
            const url = String(input);
            if (url.includes("/pulls?state=open")) return jsonResponse([]);
            if (url.includes("/pulls?state=closed")) {
                return jsonResponse([
                    { number: 303, merged_at: null, body: closedBody },
                ]);
            }
            throw new Error(`Unexpected API call: ${url}`);
        };
        await expect(
            publishPr({
                repoRoot: closedWorkDir,
                bundleDir: closedBundle,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                eventName: "schedule",
                fetchImpl: closedFetch as typeof fetch,
                logger: (m) => closedLogs.push(m),
            }),
        ).rejects.toThrow(/SDK compatibility classification did not complete/i);
        expect(closedLogs.some((l) => l.includes("skipping duplicate scheduled PR"))).toBe(true);
        expect(closedMethods.every((m) => m === "GET")).toBe(true);
        expect(
            git(closedWorkDir, ["ls-remote", "--heads", "origin", ADOPT_BRANCH]),
        ).toBe("");

        // 2. noop-unchanged-pr with sdkBreaking: null (compatIncomplete: true)
        const {
            root: noopRoot,
            workDir: noopWorkDir,
            baseCommit: noopBase,
        } = createTempRepoPair();
        const compatContent = "export interface Account { id: string; compatNoop?: string; }\n";
        git(noopWorkDir, ["checkout", "-b", ADOPT_BRANCH]);
        writeFileSync(
            join(noopWorkDir, "src", "trading", "models", "Account.ts"),
            compatContent,
            "utf8",
        );
        git(noopWorkDir, ["add", "-A"]);
        git(noopWorkDir, ["commit", "-m", "chore(openapi): adopt upstream OpenAPI specs"], {
            GIT_AUTHOR_NAME: BOT_NAME,
            GIT_AUTHOR_EMAIL: BOT_EMAIL,
            GIT_COMMITTER_NAME: BOT_NAME,
            GIT_COMMITTER_EMAIL: BOT_EMAIL,
        });
        git(noopWorkDir, ["push", "origin", ADOPT_BRANCH]);
        const noopRemoteSha = git(noopWorkDir, ["rev-parse", "HEAD"]);
        git(noopWorkDir, ["checkout", "master"]);

        const noopBundle = join(noopRoot, "bundle-noop-compat");
        const noopManifest = createValidBundle(noopBundle, {
            baseCommit: noopBase,
            sdkBreaking: null,
            semver: "none",
            files: [{ path: "src/trading/models/Account.ts", content: compatContent }],
        });
        const noopBody = buildPrBody({
            changed: true,
            sdkBreaking: null,
            openapiBreaking: false,
            adoptFailed: false,
            sdkBuildFailed: false,
            compatIncomplete: true,
            draft: true,
            semver: "none",
            hasChangeset: false,
            sdkBuildReport: "",
            adoptReport: "",
            sdkCompatReport: "",
            treeDigest: noopManifest.treeDigest,
            runUrl: "https://github.com/alpacahq/alpaca-trade-api-js/actions/runs/304",
        });
        const noopMethods: string[] = [];
        const noopLogs: string[] = [];
        const noopFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            noopMethods.push(init?.method ?? "GET");
            const url = String(input);
            if (url.includes("/pulls?state=open")) {
                return jsonResponse([
                    {
                        number: 304,
                        node_id: "PR_304",
                        draft: true,
                        title: formatPrTitle({
                            adoptFailed: false,
                            sdkBuildFailed: false,
                            draft: true,
                        }),
                        body: noopBody,
                        labels: [
                            { name: "openapi-drift" },
                            { name: "openapi-adopt" },
                        ],
                    },
                ]);
            }
            throw new Error(`Unexpected API call: ${url}`);
        };
        await expect(
            publishPr({
                repoRoot: noopWorkDir,
                bundleDir: noopBundle,
                repository: "alpacahq/alpaca-trade-api-js",
                githubToken: "test-token",
                eventName: "schedule",
                runUrl: "https://github.com/alpacahq/alpaca-trade-api-js/actions/runs/305",
                fetchImpl: noopFetch as typeof fetch,
                logger: (m) => noopLogs.push(m),
            }),
        ).rejects.toThrow(/SDK compatibility classification did not complete/i);
        expect(
            noopLogs.some((l) => l.includes("skipping redundant PR body and label updates")),
        ).toBe(true);
        expect(noopMethods.every((m) => m === "GET")).toBe(true);
        expect(git(noopWorkDir, ["rev-parse", `origin/${ADOPT_BRANCH}`])).toBe(noopRemoteSha);
    });

    it("openapi-drift workflow sdk_build EXIT cleanup trap preserves exit 0 on success and non-zero on failure", () => {
        const workflow = readFileSync(
            join(projectRoot, ".github", "workflows", "openapi-drift.yaml"),
            "utf8",
        );
        const startMarker = "bash -euo pipefail <<'EOF' 2>&1 | tee \"$log_file\"\n";
        const startIdx = workflow.indexOf(startMarker);
        expect(startIdx).toBeGreaterThan(-1);
        const afterStart = workflow.slice(startIdx + startMarker.length);
        const endIdx = afterStart.indexOf("\n          EOF");
        expect(endIdx).toBeGreaterThan(-1);
        const block = afterStart
            .slice(0, endIdx)
            .replace(/^ {10}/gm, "");

        const runBlock = (opts: { hasChangeset: boolean; failAtLint?: boolean }) => {
            const tempWork = makeTempDir("sdk-build-trap-");
            const markerFile = join(tempWork, "cleaned-paths.log");
            const stubs = [
                `npm() { if [[ "$*" == "run lint" && "${opts.failAtLint ? "1" : "0"}" == "1" ]]; then return 7; fi; return 0; }`,
                "git() { return 0; }",
                'node() { echo "trading"; }',
                "cp() { return 0; }",
                "diff() { return 0; }",
                `mktemp() { echo "${tempWork}/before-dir"; }`,
                `rm() { echo "$*" >> "${markerFile}"; return 0; }`,
            ].join("\n");
            const script = block.replace(
                '[[ -f ".work/adopt/candidate-changeset.md" ]]',
                opts.hasChangeset ? "true" : "false",
            );
            const res = spawnSync("bash", ["-euo", "pipefail"], {
                input: `${stubs}\n${script}\n`,
                encoding: "utf8",
            });
            const cleaned = readFileSync(markerFile, "utf8");
            return { status: res.status, stderr: res.stderr, cleaned };
        };

        // 1. Success with candidate changeset: exits 0 and removes before_dir.
        const okWithCs = runBlock({ hasChangeset: true });
        expect(okWithCs.status, okWithCs.stderr).toBe(0);
        expect(okWithCs.cleaned).toContain("before-dir");

        // 2. Success without candidate changeset: exits 0 (empty tmp_cs must not flip status to 1).
        const okWithoutCs = runBlock({ hasChangeset: false });
        expect(okWithoutCs.status, okWithoutCs.stderr).toBe(0);
        expect(okWithoutCs.cleaned).toContain("before-dir");

        // 3. Failure during verification: preserves non-zero exit code 7 and still runs EXIT cleanup.
        const failMidRun = runBlock({ hasChangeset: true, failAtLint: true });
        expect(failMidRun.status).toBe(7);
        expect(failMidRun.cleaned).toContain("before-dir");
    });
});
