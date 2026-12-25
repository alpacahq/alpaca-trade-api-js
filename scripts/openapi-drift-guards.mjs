import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    closeSync,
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
import { fileURLToPath, pathToFileURL } from "node:url";

export const ADOPT_BRANCH = "bot/openapi-adopt";
export const BASE_BRANCH = "master";
export const BOT_NAME = "github-actions[bot]";
export const BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_SPEC_BYTES = 25 * 1024 * 1024;
const MAX_TS_BYTES = 2 * 1024 * 1024;
const MAX_CHANGESET_BYTES = 8 * 1024;
const MAX_PR_BODY_CHARS = 60_000;

const SAFE_PATH_SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
const SAFE_TS_FILENAME = /^[A-Za-z0-9_.-]+\.ts$/;
const GIT_COMMIT_SHA = /^[0-9a-f]{40}$/;

export const ALLOWED_ALPACA_HOSTS = new Set([
    "api.alpaca.markets",
    "paper-api.alpaca.markets",
    "data.alpaca.markets",
    "data.sandbox.alpaca.markets",
    "stream.data.alpaca.markets",
    "stream.data.sandbox.alpaca.markets",
]);

const UNSAFE_CONTROL_OR_BIDI =
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

const ALLOWED_GENERATED_MODULE =
    /^(?:\.\/(?:apis\/index|models\/index|[A-Za-z0-9_.-]+)|\.\.\/(?:runtime|models\/index))$/;

const FORBIDDEN_LEXICAL_GLOBALS = new Set([
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "process",
    "globalThis",
    "global",
    "window",
    "self",
    "top",
    "parent",
    "frames",
    "document",
    "navigator",
    "Deno",
    "Bun",
    "eval",
    "Function",
    "RegExp",
    "Proxy",
    "Reflect",
    "Buffer",
    "child_process",
    "atob",
    "setTimeout",
    "setInterval",
    "setImmediate",
    "importScripts",
    "require",
]);

const UNCONDITIONALLY_FORBIDDEN_IDENTS = new Set(["eval", "arguments", "with"]);

const FORBIDDEN_MEMBER_NAMES = new Set([
    "constructor",
    "__proto__",
    "getPrototypeOf",
    "setPrototypeOf",
    "defineProperty",
    "defineProperties",
    "getOwnPropertyDescriptor",
    "getOwnPropertyDescriptors",
    "getOwnPropertyNames",
    "getOwnPropertySymbols",
    "fromCharCode",
    "fromCodePoint",
]);

const ALLOWED_BUILTIN_CALLEES = new Set([
    "encodeURIComponent",
    "String",
    "Boolean",
    "Number",
    "btoa",
    "super",
]);

const ALLOWED_INSTANCE_MEMBER_CALLEES = new Set([
    "value",
    "get",
    "has",
    "append",
    "push",
    "map",
    "filter",
    "every",
    "some",
    "forEach",
    "includes",
    "join",
    "replace",
    "slice",
    "substring",
    "startsWith",
    "toUpperCase",
    "toISOString",
    "getTime",
]);

const ALLOWED_THIS_BASE_METHODS = new Set(["request", "requestSse"]);

const RESERVED_DYNAMIC_INDEX_IDENTS = new Set([
    "merged",
    "mergedItem",
    "key",
    "candidate",
]);

const ASSIGNMENT_OPERATORS = new Set([
    "=",
    "+=",
    "-=",
    "*=",
    "/=",
    "%=",
    "??=",
    "||=",
    "&&=",
    "|=",
    "&=",
    "^=",
    "<<=",
    ">>=",
    ">>>=",
    "**=",
]);

const SHADOW_PROTECTED_IDENTS = new Set([
    "Object",
    "Array",
    "Number",
    "String",
    "Boolean",
    "JSON",
    "Date",
    "Headers",
    "Set",
    "Map",
    "TypeError",
    "Error",
    "Blob",
    "FormData",
    "URLSearchParams",
    "encodeURIComponent",
    "btoa",
    "runtime",
]);

const ARRAY_LITERAL_PREV_KEYWORDS = new Set([
    "const",
    "let",
    "var",
    "return",
    "throw",
    "case",
    "yield",
    "await",
    "typeof",
    "keyof",
    "readonly",
    "of",
    "in",
    "as",
    "extends",
    "implements",
    "infer",
    "new",
    "delete",
    "void",
]);

const SAFE_GENERATOR_MANIFEST_LINE =
    /^(?:index\.ts|(?:apis|models)\/(?!runtime\.ts$)[A-Za-z0-9_.-]+\.ts)$/;

const JS_CONTROL_KEYWORDS = new Set([
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "return",
    "throw",
    "typeof",
    "await",
    "async",
    "new",
    "delete",
    "void",
    "yield",
]);

const ALLOWED_NEW_CONSTRUCTORS = new Set([
    "Date",
    "Headers",
    "Set",
    "Map",
    "TypeError",
    "Error",
    "Blob",
    "FormData",
    "URLSearchParams",
]);

const FUNCTION_INVOKE_MEMBERS = new Set(["call", "apply", "bind"]);
const DECLARATION_KEY_PREV_PUNCT = new Set(["{", ",", ";", "("]);
const DECLARATION_KEY_PREV_IDENT = new Set([
    "readonly",
    "public",
    "private",
    "protected",
]);
const DECLARATION_NAME_PREV_IDENT = new Set([
    "interface",
    "type",
    "class",
    "enum",
    "function",
    "async",
]);
const METHOD_HEADER_PREV_IDENT = new Set([
    "function",
    "async",
    "get",
    "set",
    "public",
    "private",
    "protected",
]);

const MAX_SPEC_JSON_DEPTH = 64;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_EXTENSION_PREFIXES = ["x-ts-", "x-typescript-fetch-"];
const SPEC_NAME_KEYED_MAPS = new Set([
    "properties",
    "patternProperties",
    "responses",
    "content",
    "headers",
    "encoding",
    "schemas",
    "requestBodies",
    "variables",
    "links",
    "callbacks",
    "securitySchemes",
    "mapping",
]);
const SPEC_HTTP_METHODS = new Set([
    "get",
    "put",
    "post",
    "delete",
    "options",
    "head",
    "patch",
    "trace",
]);
const LOCAL_REF_PATTERN = /^#\/[A-Za-z0-9_~./%-]+$/;
const SAFE_SCHEMA_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const SAFE_SPEC_PATH_PATTERN =
    /^\/(?![/\\])(?:(?:[A-Za-z0-9._~:-]|\{[A-Za-z0-9_.-]+\})+)(?:\/(?:[A-Za-z0-9._~:-]|\{[A-Za-z0-9_.-]+\})+)*\/?$/;
const SAFE_MEDIA_TYPE_PATTERN =
    /^(?:\*\/\*|[A-Za-z0-9!#$&^_.+-]+\/(?:\*|[A-Za-z0-9!#$&^_.+-]+))(?:\s*;\s*[A-Za-z0-9!#$&^_.+-]+=(?:[A-Za-z0-9!#$&^_.+-]+|"[A-Za-z0-9!#$&^_.+\s/:=,-]+"))*$/;
const SPEC_TEMPLATE_ESCAPE_CHARS = /['"`\\]|\$\{|\*\/|[\r\n]/;

const TRIAGE_LABELS = [
    {
        name: "openapi-drift",
        color: "0E8A16",
        description: "OpenAPI pin/generated drift adopt",
    },
    {
        name: "openapi-adopt",
        color: "1D76DB",
        description: "Automated OpenAPI adopt PR",
    },
    {
        name: "breaking",
        color: "D93F0B",
        description: "Generated TypeScript SDK compatibility changes detected",
    },
    {
        name: "sdk-build-failure",
        color: "B60205",
        description: "Adopted SDK does not compile or pass verification",
    },
    {
        name: "openapi-adopt-failed",
        color: "B60205",
        description: "OpenAPI adoption failed overlay, contract, or codegen checks",
    },
];

function parseRepository(repository) {
    if (typeof repository !== "string") {
        throw new Error(
            "Missing GitHub repository identifier (expected owner/repo).",
        );
    }
    const parts = repository.trim().split("/");
    if (
        parts.length !== 2 ||
        !SAFE_PATH_SEGMENT.test(parts[0]) ||
        !SAFE_PATH_SEGMENT.test(parts[1])
    ) {
        throw new Error(
            `Invalid GitHub repository identifier "${repository}" (expected owner/repo).`,
        );
    }
    return { owner: parts[0], repo: parts[1] };
}

function normalizeRepoPath(relPath) {
    if (typeof relPath !== "string" || relPath.length === 0) {
        return null;
    }
    if (relPath.includes("\\") || relPath.includes("\0") || relPath.startsWith("/")) {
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

export function isAllowedDeletionPath(relPath) {
    const p = normalizeRepoPath(relPath);
    if (!p) return false;
    const match = /^src\/(trading|market-data)\/(apis|models)\/([^/]+)$/.exec(p);
    if (!match) return false;
    const filename = match[3];
    if (filename === "runtime.ts" || filename === "index.ts") return false;
    return SAFE_TS_FILENAME.test(filename);
}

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
    if (p === ".changeset/openapi-adopt.md") {
        return allowChangeset;
    }
    const match = /^src\/(trading|market-data)\/(apis|models)\/([^/]+)$/.exec(p);
    if (!match) return false;
    const filename = match[3];
    if (filename === "runtime.ts") return false;
    return SAFE_TS_FILENAME.test(filename);
}

/**
 * Zero-dependency single-pass JS/TS tokenizer for Job 2's independent artifact
 * audit. Rejects `/` (regex literals / division) and `\` (Unicode escapes)
 * outside comments and string/template literals so parser-differential and
 * identifier-escape bypasses fail closed.
 */
function tokenizeTypeScript(relPath, source) {
    const tokens = [];
    const templateBraceStack = [];
    let i = 0;
    const len = source.length;

    const decodeEscape = (escPos) => {
        const next = source[escPos];
        if (next === undefined) {
            throw new Error(
                `Security audit failed for ${relPath}: trailing backslash at end of file.`,
            );
        }
        if (next === "x" || next === "u") {
            throw new Error(
                `Security audit failed for ${relPath}: hex or Unicode escape sequence (\\${next}) is forbidden in generated literals.`,
            );
        }
        if (next === "n") return "\n";
        if (next === "r") return "\r";
        if (next === "t") return "\t";
        return next;
    };

    const readTemplateChunk = (startAfterDelim, isHead) => {
        let value = "";
        let cur = startAfterDelim;
        while (cur < len) {
            const c = source[cur];
            if (c === "\\") {
                value += decodeEscape(cur + 1);
                cur += 2;
                continue;
            }
            if (c === "`") {
                tokens.push({
                    type: isHead ? "template_nosub" : "template_tail",
                    value,
                });
                return cur + 1;
            }
            if (c === "$" && source[cur + 1] === "{") {
                tokens.push({
                    type: isHead ? "template_head" : "template_middle",
                    value,
                });
                templateBraceStack.push(0);
                return cur + 2;
            }
            value += c;
            cur += 1;
        }
        throw new Error(
            `Security audit failed for ${relPath}: unterminated template literal.`,
        );
    };

    while (i < len) {
        const ch = source[i];
        const next = source[i + 1];

        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
            i += 1;
            continue;
        }
        if (ch === "/" && next === "/") {
            i += 2;
            while (i < len && source[i] !== "\n") i += 1;
            continue;
        }
        if (ch === "/" && next === "*") {
            i += 2;
            let closed = false;
            while (i < len) {
                if (source[i] === "*" && source[i + 1] === "/") {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if (!closed) {
                throw new Error(
                    `Security audit failed for ${relPath}: unterminated block comment.`,
                );
            }
            continue;
        }
        if (ch === "/") {
            throw new Error(
                `Security audit failed for ${relPath}: slash or regex literal outside comments/strings is forbidden.`,
            );
        }
        if (ch === "\\") {
            throw new Error(
                `Security audit failed for ${relPath}: backslash escape outside strings/comments is forbidden.`,
            );
        }
        if (ch === "'" || ch === '"') {
            const quote = ch;
            let value = "";
            i += 1;
            let closed = false;
            while (i < len) {
                const c = source[i];
                if (c === "\\") {
                    value += decodeEscape(i + 1);
                    i += 2;
                    continue;
                }
                if (c === "\n" || c === "\r") {
                    break;
                }
                if (c === quote) {
                    i += 1;
                    closed = true;
                    break;
                }
                value += c;
                i += 1;
            }
            if (!closed) {
                throw new Error(
                    `Security audit failed for ${relPath}: unterminated string literal.`,
                );
            }
            tokens.push({ type: "string", value });
            continue;
        }
        if (ch === "`") {
            i = readTemplateChunk(i + 1, true);
            continue;
        }
        if (ch === "{" && templateBraceStack.length > 0) {
            templateBraceStack[templateBraceStack.length - 1] += 1;
            tokens.push({ type: "punct", value: "{" });
            i += 1;
            continue;
        }
        if (ch === "}" && templateBraceStack.length > 0) {
            const depth = templateBraceStack[templateBraceStack.length - 1];
            if (depth === 0) {
                templateBraceStack.pop();
                i = readTemplateChunk(i + 1, false);
                continue;
            }
            templateBraceStack[templateBraceStack.length - 1] = depth - 1;
            tokens.push({ type: "punct", value: "}" });
            i += 1;
            continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
            let end = i + 1;
            while (end < len && /[A-Za-z0-9_$]/.test(source[end])) end += 1;
            tokens.push({ type: "ident", value: source.slice(i, end) });
            i = end;
            continue;
        }
        if (/[0-9]/.test(ch)) {
            let end = i + 1;
            while (end < len && /[A-Za-z0-9_.]/.test(source[end])) end += 1;
            tokens.push({ type: "number", value: source.slice(i, end) });
            i = end;
            continue;
        }
        const three = source.slice(i, i + 3);
        if (three === "..." || three === "===" || three === "!==") {
            tokens.push({ type: "punct", value: three });
            i += 3;
            continue;
        }
        const two = source.slice(i, i + 2);
        if (
            two === "==" ||
            two === "!=" ||
            two === "<=" ||
            two === ">=" ||
            two === "=>" ||
            two === "&&" ||
            two === "||" ||
            two === "??" ||
            two === "?."
        ) {
            tokens.push({ type: "punct", value: two });
            i += 2;
            continue;
        }
        tokens.push({ type: "punct", value: ch });
        i += 1;
    }

    return tokens;
}

function isStringLikeToken(tok) {
    return (
        tok?.type === "string" ||
        tok?.type === "template_nosub" ||
        tok?.type === "template_head" ||
        tok?.type === "template_middle" ||
        tok?.type === "template_tail"
    );
}

function assertAllowedModuleToken(relPath, tok) {
    if (tok?.type !== "string" || !ALLOWED_GENERATED_MODULE.test(tok.value)) {
        throw new Error(
            `Security audit failed for ${relPath}: disallowed module specifier "${String(tok?.value ?? "")}".`,
        );
    }
}

function skipBalancedBraceList(relPath, tokens, openBraceIdx) {
    if (tokens[openBraceIdx]?.value !== "{") {
        throw new Error(
            `Security audit failed for ${relPath}: malformed brace list in import/export.`,
        );
    }
    let j = openBraceIdx + 1;
    while (j < tokens.length && tokens[j].value !== "}") {
        if (tokens[j].value === "{" || tokens[j].value === ";") {
            throw new Error(
                `Security audit failed for ${relPath}: nested braces or semicolon inside import/export specifier list.`,
            );
        }
        j += 1;
    }
    if (j >= tokens.length) {
        throw new Error(
            `Security audit failed for ${relPath}: unclosed brace list in import/export.`,
        );
    }
    return j + 1;
}

function scanTypeSpanEnd(tokens, startIdx, stopValues) {
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    let angle = 0;
    let j = startIdx;
    while (j < tokens.length) {
        const v = tokens[j].value;
        if (paren === 0 && brace === 0 && bracket === 0 && angle === 0 && stopValues.has(v)) {
            return j;
        }
        if (v === "(") paren += 1;
        else if (v === ")") {
            if (paren === 0) return j;
            paren -= 1;
        } else if (v === "{") brace += 1;
        else if (v === "}") {
            if (brace === 0) return j;
            brace -= 1;
        } else if (v === "[") bracket += 1;
        else if (v === "]") {
            if (bracket === 0) return j;
            bracket -= 1;
        } else if (v === "<") angle += 1;
        else if (v === ">" && angle > 0) angle -= 1;
        j += 1;
    }
    return j;
}

function findMatchingToken(tokens, openIdx, openVal, closeVal) {
    let depth = 0;
    for (let j = openIdx; j < tokens.length; j += 1) {
        if (tokens[j].type === "punct") {
            if (tokens[j].value === openVal) depth += 1;
            else if (tokens[j].value === closeVal) {
                depth -= 1;
                if (depth === 0) return j;
            }
        }
    }
    return -1;
}

function markRange(set, from, to) {
    for (let k = from; k < to; k += 1) {
        set.add(k);
    }
}

function collectParamListMetadata(tokens, openParenIdx, closeParenIdx, typeOnlyTokenIndices) {
    const paramBindings = [];
    let nestedParen = 0;
    let nestedBrace = 0;
    let nestedBracket = 0;
    let nestedAngle = 0;
    let j = openParenIdx + 1;
    let paramIndex = 0;

    while (j < closeParenIdx) {
        const tok = tokens[j];
        if (tok.value === "(") nestedParen += 1;
        else if (tok.value === ")") nestedParen = Math.max(0, nestedParen - 1);
        else if (tok.value === "{") nestedBrace += 1;
        else if (tok.value === "}") nestedBrace = Math.max(0, nestedBrace - 1);
        else if (tok.value === "[") nestedBracket += 1;
        else if (tok.value === "]") nestedBracket = Math.max(0, nestedBracket - 1);
        else if (tok.value === "<") nestedAngle += 1;
        else if (tok.value === ">") nestedAngle = Math.max(0, nestedAngle - 1);

        if (nestedParen === 0 && nestedBrace === 0 && nestedBracket === 0 && nestedAngle === 0) {
            if (tok.value === ",") {
                paramIndex += 1;
                j += 1;
                continue;
            }
            if (tok.value === ":") {
                const typeEnd = scanTypeSpanEnd(
                    tokens,
                    j + 1,
                    new Set([",", ")", "="]),
                );
                markRange(typeOnlyTokenIndices, j + 1, Math.min(typeEnd, closeParenIdx));
                j = Math.min(typeEnd, closeParenIdx);
                continue;
            }
            if (tok.value === "=") {
                // Default initializer value: skip until top-level comma or closeParen without marking type-only.
                let k = j + 1;
                let dp = 0;
                let db = 0;
                let dbr = 0;
                while (k < closeParenIdx) {
                    const v = tokens[k].value;
                    if (dp === 0 && db === 0 && dbr === 0 && v === ",") break;
                    if (v === "(") dp += 1;
                    else if (v === ")") dp = Math.max(0, dp - 1);
                    else if (v === "{") db += 1;
                    else if (v === "}") db = Math.max(0, db - 1);
                    else if (v === "[") dbr += 1;
                    else if (v === "]") dbr = Math.max(0, dbr - 1);
                    k += 1;
                }
                j = k;
                continue;
            }
            if (
                tok.type === "ident" &&
                tok.value !== "public" &&
                tok.value !== "private" &&
                tok.value !== "protected" &&
                tok.value !== "readonly" &&
                tok.value !== "override"
            ) {
                paramBindings.push({ index: j, name: tok.value, paramIndex });
            }
        } else if (tok.type === "ident") {
            // Destructured parameter identifier: treat as bound unless it is an object key followed by `:`.
            const nextVal = tokens[j + 1]?.value;
            if (nextVal !== ":") {
                paramBindings.push({ index: j, name: tok.value, paramIndex });
            }
        }
        j += 1;
    }
    return paramBindings;
}

function scanLexicalDeclarations(tokens) {
    const callees = new Set();
    const accessTokenConsts = new Set();
    const topLevelConstObjects = new Set();
    const classMethods = new Set();
    const typeOnlyTokenIndices = new Set();
    const paramBindingSites = [];
    let hasSafeMergeDecl = false;
    let hasSafeKeyLoop = false;
    let hasSafeCandidateLoop = false;
    let hasSafeMapIndexParam = false;
    let braceDepth = 0;
    let inTopLevelClass = false;
    let classEndDepth = -1;

    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        const prev = tokens[i - 1];
        if (tok.type === "punct") {
            if (tok.value === "{") braceDepth += 1;
            else if (tok.value === "}") {
                braceDepth = Math.max(0, braceDepth - 1);
                if (inTopLevelClass && braceDepth === classEndDepth) {
                    inTopLevelClass = false;
                    classEndDepth = -1;
                }
            }
            continue;
        }
        if (tok.type !== "ident" || prev?.value === "." || prev?.value === "?.") {
            continue;
        }

        // Top-level `interface Foo [extends ...] { ... }`: entire declaration is type-only.
        if (braceDepth === 0 && tok.value === "interface" && tokens[i + 1]?.type === "ident") {
            let j = i + 2;
            while (j < tokens.length && tokens[j].value !== "{") j += 1;
            if (j < tokens.length) {
                const closeIdx = findMatchingToken(tokens, j, "{", "}");
                if (closeIdx !== -1) {
                    markRange(typeOnlyTokenIndices, i + 1, closeIdx + 1);
                    i = closeIdx;
                    continue;
                }
            }
        }

        // Top-level `type Foo = ...;`: entire declaration is type-only.
        if (
            braceDepth === 0 &&
            tok.value === "type" &&
            tokens[i + 1]?.type === "ident" &&
            (tokens[i + 2]?.value === "=" || tokens[i + 2]?.value === "<")
        ) {
            const endIdx = scanTypeSpanEnd(tokens, i + 2, new Set([";"]));
            markRange(typeOnlyTokenIndices, i + 1, endIdx);
            i = endIdx;
            continue;
        }

        // Top-level `class Foo ... { ... }`: record enclosing class scope to collect declared methods.
        if (braceDepth === 0 && tok.value === "class" && tokens[i + 1]?.type === "ident") {
            let j = i + 2;
            while (j < tokens.length && tokens[j].value !== "{") j += 1;
            if (j < tokens.length) {
                inTopLevelClass = true;
                classEndDepth = 0;
            }
            continue;
        }

        // Class method declaration at class body depth (braceDepth === 1).
        if (
            inTopLevelClass &&
            braceDepth === 1 &&
            tokens[i + 1]?.value === "(" &&
            !JS_CONTROL_KEYWORDS.has(tok.value)
        ) {
            classMethods.add(tok.value);
            const closeParen = findMatchingToken(tokens, i + 1, "(", ")");
            if (closeParen !== -1) {
                const params = collectParamListMetadata(
                    tokens,
                    i + 1,
                    closeParen,
                    typeOnlyTokenIndices,
                );
                for (const p of params) {
                    paramBindingSites.push({ ...p, isMapSecondArg: false });
                }
                if (tokens[closeParen + 1]?.value === ":") {
                    const retEnd = scanTypeSpanEnd(
                        tokens,
                        closeParen + 2,
                        new Set(["{", ";"]),
                    );
                    markRange(typeOnlyTokenIndices, closeParen + 2, retEnd);
                }
            }
            continue;
        }

        if (braceDepth === 0 && tok.value === "function" && tokens[i + 1]?.type === "ident") {
            callees.add(tokens[i + 1].value);
            const openParen = tokens[i + 2]?.value === "<"
                ? scanTypeSpanEnd(tokens, i + 3, new Set(["("]))
                : i + 2;
            if (tokens[i + 2]?.value === "<" && openParen > i + 2) {
                markRange(typeOnlyTokenIndices, i + 2, openParen);
            }
            if (tokens[openParen]?.value === "(") {
                const closeParen = findMatchingToken(tokens, openParen, "(", ")");
                if (closeParen !== -1) {
                    const params = collectParamListMetadata(
                        tokens,
                        openParen,
                        closeParen,
                        typeOnlyTokenIndices,
                    );
                    for (const p of params) {
                        paramBindingSites.push({ ...p, isMapSecondArg: false });
                    }
                    if (tokens[closeParen + 1]?.value === ":") {
                        const retEnd = scanTypeSpanEnd(
                            tokens,
                            closeParen + 2,
                            new Set(["{", ";"]),
                        );
                        markRange(typeOnlyTokenIndices, closeParen + 2, retEnd);
                    }
                }
            }
            continue;
        }

        if (
            braceDepth === 0 &&
            tok.value === "enum" &&
            tokens[i + 1]?.type === "ident" &&
            tokens[i + 2]?.value === "{"
        ) {
            topLevelConstObjects.add(tokens[i + 1].value);
            continue;
        }
        if (
            braceDepth === 0 &&
            tok.value === "const" &&
            tokens[i + 1]?.type === "ident" &&
            tokens[i + 2]?.value === "=" &&
            tokens[i + 3]?.value === "{"
        ) {
            topLevelConstObjects.add(tokens[i + 1].value);
            continue;
        }

        // Variable type annotations `const/let/var x: Type = ...;`
        if (
            (tok.value === "const" || tok.value === "let" || tok.value === "var") &&
            tokens[i + 1]?.type === "ident" &&
            tokens[i + 2]?.value === ":"
        ) {
            const typeEnd = scanTypeSpanEnd(tokens, i + 3, new Set(["=", ";", "in", "of"]));
            markRange(typeOnlyTokenIndices, i + 3, typeEnd);
        }

        if (
            tok.value === "const" &&
            tokens[i + 1]?.type === "ident" &&
            tokens[i + 2]?.value === "=" &&
            tokens[i + 3]?.value === "this" &&
            tokens[i + 4]?.value === "." &&
            tokens[i + 5]?.value === "configuration" &&
            (tokens[i + 6]?.value === "." || tokens[i + 6]?.value === "?.") &&
            tokens[i + 7]?.value === "accessToken"
        ) {
            accessTokenConsts.add(tokens[i + 1].value);
            continue;
        }

        if (
            tok.value === "const" &&
            (tokens[i + 1]?.value === "merged" || tokens[i + 1]?.value === "mergedItem") &&
            tokens[i + 2]?.value === "=" &&
            tokens[i + 3]?.value === "{" &&
            tokens[i + 4]?.value === "..."
        ) {
            hasSafeMergeDecl = true;
        }

        if (
            tok.value === "for" &&
            tokens[i + 1]?.value === "(" &&
            tokens[i + 2]?.value === "const"
        ) {
            if (
                tokens[i + 3]?.value === "candidate" &&
                tokens[i + 4]?.value === "of" &&
                tokens[i + 5]?.value === "candidates" &&
                tokens[i + 6]?.value === ")"
            ) {
                hasSafeCandidateLoop = true;
            }
            if (
                tokens[i + 3]?.value === "key" &&
                tokens[i + 4]?.value === "in" &&
                tokens[i + 5]?.type === "ident" &&
                tokens[i + 6]?.value === ")"
            ) {
                hasSafeKeyLoop = true;
            }
            if (
                tokens[i + 3]?.value === "[" &&
                tokens[i + 4]?.value === "key" &&
                (tokens[i + 5]?.value === "]" ||
                    (tokens[i + 5]?.value === "," &&
                        tokens[i + 6]?.type === "ident" &&
                        tokens[i + 7]?.value === "]"))
            ) {
                const closeB = tokens[i + 5]?.value === "]" ? i + 5 : i + 7;
                if (
                    tokens[closeB + 1]?.value === "of" &&
                    tokens[closeB + 2]?.value === "Object" &&
                    tokens[closeB + 3]?.value === "." &&
                    tokens[closeB + 4]?.value === "entries" &&
                    tokens[closeB + 5]?.value === "("
                ) {
                    hasSafeKeyLoop = true;
                }
            }
        }

        if (tok.value === "import") {
            let j = i + 1;
            if (
                tokens[j]?.type === "ident" &&
                tokens[j].value === "type" &&
                tokens[j + 1]?.value !== "from"
            ) {
                let k = j + 1;
                while (k < tokens.length && !(tokens[k].type === "ident" && tokens[k].value === "from")) {
                    k += 1;
                }
                markRange(typeOnlyTokenIndices, j + 1, k);
                continue;
            }
            while (
                j < tokens.length &&
                !(tokens[j].type === "ident" && tokens[j].value === "from")
            ) {
                if (tokens[j].value === "{") {
                    j += 1;
                    while (j < tokens.length && tokens[j].value !== "}") {
                        if (
                            tokens[j].type === "ident" &&
                            tokens[j].value === "type" &&
                            tokens[j + 1]?.type === "ident" &&
                            tokens[j + 1].value !== "as"
                        ) {
                            typeOnlyTokenIndices.add(j + 1);
                            j += 2;
                            if (tokens[j]?.value === "as") {
                                typeOnlyTokenIndices.add(j + 1);
                                j += 2;
                            }
                            if (tokens[j]?.value === ",") j += 1;
                            continue;
                        }
                        if (tokens[j].type === "ident") {
                            let localName = tokens[j].value;
                            if (
                                tokens[j + 1]?.type === "ident" &&
                                tokens[j + 1].value === "as" &&
                                tokens[j + 2]?.type === "ident"
                            ) {
                                localName = tokens[j + 2].value;
                                j += 3;
                            } else {
                                j += 1;
                            }
                            callees.add(localName);
                            continue;
                        }
                        j += 1;
                    }
                    if (j < tokens.length) j += 1;
                    continue;
                }
                j += 1;
            }
            continue;
        }

        if (tok.value === "export" && tokens[i + 1]?.value === "type" && tokens[i + 2]?.value === "{") {
            const closeIdx = findMatchingToken(tokens, i + 2, "{", "}");
            if (closeIdx !== -1) {
                markRange(typeOnlyTokenIndices, i + 3, closeIdx);
            }
            continue;
        }
    }

    // Second lightweight pass: detect arrow-function parameter lists `(...) =>` and single-param `ident =>`,
    // plus `catch (ident)` and nested `function (...)`.
    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (tok.value === "=>") {
            if (tokens[i - 1]?.type === "ident") {
                paramBindingSites.push({
                    index: i - 1,
                    name: tokens[i - 1].value,
                    paramIndex: 0,
                    isMapSecondArg: false,
                });
                continue;
            }
            // Walk back over optional `: ReturnType` to find matching `)` before `=>`.
            let closeParen = i - 1;
            if (tokens[closeParen]?.value !== ")") {
                // Find the `):` preceding `=>` at same depth.
                let dp = 0;
                let db = 0;
                let dbr = 0;
                let da = 0;
                let k = i - 1;
                let colonIdx = -1;
                while (k >= 0) {
                    const v = tokens[k].value;
                    if (v === ")") dp += 1;
                    else if (v === "(") dp = Math.max(0, dp - 1);
                    else if (v === "}") db += 1;
                    else if (v === "{") db = Math.max(0, db - 1);
                    else if (v === "]") dbr += 1;
                    else if (v === "[") dbr = Math.max(0, dbr - 1);
                    else if (v === ">") da += 1;
                    else if (v === "<") da = Math.max(0, da - 1);
                    else if (dp === 0 && db === 0 && dbr === 0 && da === 0 && v === ":") {
                        if (tokens[k - 1]?.value === ")") {
                            colonIdx = k;
                            break;
                        }
                    }
                    if (dp === 0 && db === 0 && dbr === 0 && da === 0 && (v === ";" || v === "{")) {
                        break;
                    }
                    k -= 1;
                }
                if (colonIdx !== -1) {
                    markRange(typeOnlyTokenIndices, colonIdx + 1, i);
                    closeParen = colonIdx - 1;
                }
            }
            if (tokens[closeParen]?.value === ")") {
                // Find matching `(`.
                let depth = 0;
                let openParen = -1;
                for (let k = closeParen; k >= 0; k -= 1) {
                    if (tokens[k].value === ")") depth += 1;
                    else if (tokens[k].value === "(") {
                        depth -= 1;
                        if (depth === 0) {
                            openParen = k;
                            break;
                        }
                    }
                }
                if (openParen !== -1) {
                    const isMapCallback =
                        tokens[openParen - 1]?.value === "(" &&
                        tokens[openParen - 2]?.type === "ident" &&
                        tokens[openParen - 2].value === "map" &&
                        tokens[openParen - 3]?.value === ".";
                    const params = collectParamListMetadata(
                        tokens,
                        openParen,
                        closeParen,
                        typeOnlyTokenIndices,
                    );
                    for (const p of params) {
                        const isMapSecondArg = isMapCallback && p.paramIndex === 1;
                        if (isMapSecondArg && p.name === "index") {
                            hasSafeMapIndexParam = true;
                        }
                        paramBindingSites.push({ ...p, isMapSecondArg });
                    }
                }
            }
        } else if (
            tok.type === "ident" &&
            tok.value === "catch" &&
            tokens[i + 1]?.value === "(" &&
            tokens[i + 2]?.type === "ident"
        ) {
            paramBindingSites.push({
                index: i + 2,
                name: tokens[i + 2].value,
                paramIndex: 0,
                isMapSecondArg: false,
            });
        }
    }

    return {
        callees,
        accessTokenConsts,
        topLevelConstObjects,
        classMethods,
        typeOnlyTokenIndices,
        paramBindingSites,
        hasSafeMergeDecl,
        hasSafeKeyLoop,
        hasSafeCandidateLoop,
        hasSafeMapIndexParam,
    };
}

function findMatchingSquareBracket(relPath, tokens, openIdx) {
    let depth = 0;
    for (let j = openIdx; j < tokens.length; j += 1) {
        if (tokens[j].type === "punct") {
            if (tokens[j].value === "[") depth += 1;
            else if (tokens[j].value === "]") {
                depth -= 1;
                if (depth === 0) return j;
            }
        }
    }
    throw new Error(
        `Security audit failed for ${relPath}: unbalanced "[" bracket.`,
    );
}

function isAllowedStaticMemberCall(tokens, memberIdx) {
    const name = tokens[memberIdx]?.value;
    const recv = tokens[memberIdx - 2];
    const beforeRecv = tokens[memberIdx - 3];
    const isRootIdent =
        recv?.type === "ident" &&
        beforeRecv?.value !== "." &&
        beforeRecv?.value !== "?.";

    if (isObjectPrototypeHasOwnPropertyCall(tokens, memberIdx)) return true;
    if (isRootIdent && recv.value === "Object") {
        return name === "assign" || name === "entries" || name === "values";
    }
    if (isRootIdent && recv.value === "Array") {
        return name === "from" || name === "isArray";
    }
    if (isRootIdent && recv.value === "Number") {
        return name === "isNaN";
    }
    if (isRootIdent && recv.value === "JSON") {
        return name === "stringify";
    }
    if (isRootIdent && recv.value === "runtime") {
        return (
            name === "mapValues" ||
            name === "parseSseJson" ||
            name === "canConsumeForm"
        );
    }
    if (
        name === "open" &&
        recv?.type === "ident" &&
        recv.value === "SSEApiResponse" &&
        tokens[memberIdx - 3]?.value === "." &&
        tokens[memberIdx - 4]?.type === "ident" &&
        tokens[memberIdx - 4].value === "runtime"
    ) {
        return true;
    }
    if (
        (name === "apiKey" || name === "accessToken") &&
        recv?.type === "ident" &&
        recv.value === "configuration" &&
        tokens[memberIdx - 3]?.value === "." &&
        tokens[memberIdx - 4]?.type === "ident" &&
        tokens[memberIdx - 4].value === "this"
    ) {
        return true;
    }
    return false;
}

function validateGeneratorManifest(relPath, text) {
    if (UNSAFE_CONTROL_OR_BIDI.test(text)) {
        throw new Error(`Manifest ${relPath} contains disallowed control/BiDi chars.`);
    }
    for (const line of text.split(/\r?\n/)) {
        if (line.length === 0) continue;
        if (!SAFE_GENERATOR_MANIFEST_LINE.test(line)) {
            throw new Error(
                `Manifest ${relPath} contains disallowed entry ${JSON.stringify(line)}.`,
            );
        }
    }
}

function isObjectPrototypeHasOwnPropertyCall(tokens, memberIdx) {
    return (
        tokens[memberIdx]?.value === "call" &&
        tokens[memberIdx - 1]?.value === "." &&
        tokens[memberIdx - 2]?.type === "ident" &&
        tokens[memberIdx - 2].value === "hasOwnProperty" &&
        tokens[memberIdx - 3]?.value === "." &&
        tokens[memberIdx - 4]?.type === "ident" &&
        tokens[memberIdx - 4].value === "prototype" &&
        tokens[memberIdx - 5]?.value === "." &&
        tokens[memberIdx - 6]?.type === "ident" &&
        tokens[memberIdx - 6].value === "Object"
    );
}

/**
 * Independent zero-dependency lexical audit for generated `.ts` files in Job 2.
 */
export function lexicalAuditTypeScript(relPath, source) {
    if (UNSAFE_CONTROL_OR_BIDI.test(source)) {
        throw new Error(
            `Security audit failed for ${relPath}: contains disallowed control or Unicode BiDi character.`,
        );
    }

    const tokens = tokenizeTypeScript(relPath, source);
    const {
        callees: declaredOrImportedCallees,
        accessTokenConsts,
        topLevelConstObjects,
        classMethods,
        typeOnlyTokenIndices,
        paramBindingSites,
        hasSafeMergeDecl,
        hasSafeKeyLoop,
        hasSafeCandidateLoop,
        hasSafeMapIndexParam,
    } = scanLexicalDeclarations(tokens);

    for (const site of paramBindingSites) {
        const boundName = site.name;
        if (boundName === "index") {
            if (!site.isMapSecondArg) {
                throw new Error(
                    `Security audit failed for ${relPath}: parameter shadowing of "index" is forbidden.`,
                );
            }
            continue;
        }
        if (
            SHADOW_PROTECTED_IDENTS.has(boundName) ||
            RESERVED_DYNAMIC_INDEX_IDENTS.has(boundName) ||
            declaredOrImportedCallees.has(boundName) ||
            accessTokenConsts.has(boundName)
        ) {
            throw new Error(
                `Security audit failed for ${relPath}: parameter shadowing of "${boundName}" is forbidden.`,
            );
        }
    }

    let braceDepth = 0;

    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        const prev = tokens[i - 1];

        if (tok.type === "punct" && tok.value === "{") braceDepth += 1;
        else if (tok.type === "punct" && tok.value === "}") {
            braceDepth = Math.max(0, braceDepth - 1);
        }

        // 1. Validate string & template literal contents (URL hosts, __proto__/constructor, literal concatenation).
        if (isStringLikeToken(tok)) {
            if (FORBIDDEN_MEMBER_NAMES.has(tok.value)) {
                throw new Error(
                    `Security audit failed for ${relPath}: forbidden literal "${tok.value}".`,
                );
            }
            if (/^(?:https?:\/\/|wss?:\/\/|\/\/)/i.test(tok.value.trim())) {
                const rawUrl = tok.value.trim();
                let parsed;
                try {
                    parsed = new URL(rawUrl);
                } catch {
                    throw new Error(
                        `Security audit failed for ${relPath}: malformed or protocol-relative URL literal "${rawUrl}".`,
                    );
                }
                if (
                    parsed.protocol !== "https:" ||
                    !ALLOWED_ALPACA_HOSTS.has(parsed.hostname.toLowerCase())
                ) {
                    throw new Error(
                        `Security audit failed for ${relPath}: URL literal "${rawUrl}" is outside allowlisted Alpaca HTTPS hosts.`,
                    );
                }
            }
            if (
                tokens[i + 1]?.value === "+" &&
                isStringLikeToken(tokens[i + 2])
            ) {
                throw new Error(
                    `Security audit failed for ${relPath}: string literal concatenation is forbidden.`,
                );
            }
            continue;
        }

        // 1b. Block dynamic / indirect invocations like `obj[k](...)` or `(fn())(...)`.
        if (tok.type === "punct" && tok.value === "(") {
            if (prev?.value === "]" || prev?.value === ")") {
                throw new Error(
                    `Security audit failed for ${relPath}: dynamic or indirect call expression "${prev.value}(" is forbidden.`,
                );
            }
        }

        // 1c. Enforce strict bracket rules (block computed property names/destructuring and arbitrary dynamic element access).
        if (tok.type === "punct" && tok.value === "[") {
            if (
                prev?.value === "{" ||
                prev?.value === "," ||
                prev?.value === ";"
            ) {
                const closeIdx = findMatchingSquareBracket(relPath, tokens, i);
                if (tokens[closeIdx + 1]?.value === ":") {
                    const isTsIndexSig =
                        tokens[i + 1]?.type === "ident" &&
                        tokens[i + 2]?.value === ":";
                    if (!isTsIndexSig) {
                        throw new Error(
                            `Security audit failed for ${relPath}: computed property name or destructuring is forbidden.`,
                        );
                    }
                }
            } else if (
                prev?.value === ")" ||
                prev?.value === "]" ||
                isStringLikeToken(prev) ||
                (prev?.type === "ident" &&
                    !ARRAY_LITERAL_PREV_KEYWORDS.has(prev.value))
            ) {
                const first = tokens[i + 1];
                const second = tokens[i + 2];
                const isArrayType = first?.value === "]";
                const isLiteralIndex =
                    (isStringLikeToken(first) || first?.type === "number") &&
                    second?.value === "]";
                const isKeyofIndex =
                    first?.type === "ident" && first.value === "keyof";
                const isCandidateValueIndex =
                    hasSafeCandidateLoop &&
                    hasSafeMapIndexParam &&
                    prev?.type === "ident" &&
                    prev.value === "value" &&
                    tokens[i - 2]?.value === "." &&
                    tokens[i - 3]?.type === "ident" &&
                    tokens[i - 3].value === "candidate" &&
                    first?.type === "ident" &&
                    first.value === "index" &&
                    second?.value === "]";
                const isMergeKeyIndex =
                    hasSafeMergeDecl &&
                    hasSafeKeyLoop &&
                    prev?.type === "ident" &&
                    (prev.value === "merged" || prev.value === "mergedItem") &&
                    first?.type === "ident" &&
                    first.value === "key" &&
                    second?.value === "]";
                const isEnumKeyIndex =
                    hasSafeKeyLoop &&
                    prev?.type === "ident" &&
                    topLevelConstObjects.has(prev.value) &&
                    first?.type === "ident" &&
                    first.value === "key" &&
                    second?.type === "ident" &&
                    second.value === "as" &&
                    tokens[i + 3]?.type === "ident" &&
                    tokens[i + 3].value === "keyof" &&
                    tokens[i + 4]?.type === "ident" &&
                    tokens[i + 4].value === "typeof" &&
                    tokens[i + 5]?.type === "ident" &&
                    tokens[i + 5].value === prev.value &&
                    tokens[i + 6]?.value === "]";

                if (
                    !isArrayType &&
                    !isLiteralIndex &&
                    !isKeyofIndex &&
                    !isCandidateValueIndex &&
                    !isMergeKeyIndex &&
                    !isEnumKeyIndex
                ) {
                    throw new Error(
                        `Security audit failed for ${relPath}: dynamic element access is forbidden.`,
                    );
                }
            }
        }

        if (tok.type !== "ident") continue;

        const isMemberAccess = prev?.value === "." || prev?.value === "?.";

        // 2. Reject prototype / Function-constructor / reflection member names anywhere (including after `.`).
        if (FORBIDDEN_MEMBER_NAMES.has(tok.value)) {
            throw new Error(
                `Security audit failed for ${relPath}: forbidden construct "${tok.value}".`,
            );
        }

        // 2a. Forbid assigning to `this.<prop>` or bracket-indexing `this[...]`.
        if (!isMemberAccess && tok.value === "this") {
            if (tokens[i + 1]?.value === "[") {
                throw new Error(
                    `Security audit failed for ${relPath}: bracket access on "this" is forbidden.`,
                );
            }
            if (
                tokens[i + 1]?.value === "." &&
                tokens[i + 2]?.type === "ident" &&
                ASSIGNMENT_OPERATORS.has(tokens[i + 3]?.value)
            ) {
                throw new Error(
                    `Security audit failed for ${relPath}: assigning to "this.${tokens[i + 2].value}" is forbidden.`,
                );
            }
        }

        // 2b. Enforce member callee allowlist and reject `.call()`/`.apply()`/`.bind()` except `Object.prototype.hasOwnProperty.call`.
        if (isMemberAccess && FUNCTION_INVOKE_MEMBERS.has(tok.value)) {
            if (!isObjectPrototypeHasOwnPropertyCall(tokens, i)) {
                throw new Error(
                    `Security audit failed for ${relPath}: indirect function invocation ".${tok.value}()" is forbidden.`,
                );
            }
        }
        const isNewRuntimeCtor =
            isMemberAccess &&
            tokens[i - 2]?.type === "ident" &&
            tokens[i - 2].value === "runtime" &&
            tokens[i - 3]?.type === "ident" &&
            tokens[i - 3].value === "new";
        if (isMemberAccess && tokens[i + 1]?.value === "(" && !isNewRuntimeCtor) {
            const isThisMethodCall =
                tokens[i - 2]?.type === "ident" &&
                tokens[i - 2].value === "this" &&
                tokens[i - 3]?.value !== "." &&
                tokens[i - 3]?.value !== "?." &&
                (ALLOWED_THIS_BASE_METHODS.has(tok.value) ||
                    classMethods.has(tok.value));
            const isAllowedMemberCall =
                isThisMethodCall ||
                ALLOWED_INSTANCE_MEMBER_CALLEES.has(tok.value) ||
                isAllowedStaticMemberCall(tokens, i);
            if (!isAllowedMemberCall) {
                throw new Error(
                    `Security audit failed for ${relPath}: disallowed member call ".${tok.value}()" is forbidden.`,
                );
            }
        }

        // 2c. Prevent variable/destructuring shadowing of globals/callees and unsafe binding of reserved dynamic-index identifiers.
        if (
            !isMemberAccess &&
            (tok.value === "const" ||
                tok.value === "let" ||
                tok.value === "var" ||
                (tok.value === "function" && braceDepth > 0))
        ) {
            const nextTok = tokens[i + 1];
            if (nextTok?.type === "ident") {
                const boundName = nextTok.value;
                const afterName = tokens[i + 2]?.value;
                const isSafeForInKey =
                    tok.value === "const" &&
                    boundName === "key" &&
                    afterName === "in" &&
                    prev?.value === "(" &&
                    tokens[i - 2]?.value === "for" &&
                    tokens[i + 3]?.type === "ident" &&
                    topLevelConstObjects.has(tokens[i + 3].value) &&
                    tokens[i + 4]?.value === ")";
                const isSafeForOfCandidate =
                    tok.value === "const" &&
                    boundName === "candidate" &&
                    afterName === "of" &&
                    prev?.value === "(" &&
                    tokens[i - 2]?.value === "for" &&
                    tokens[i + 3]?.value === "candidates" &&
                    tokens[i + 4]?.value === ")";
                if (boundName === "key" || boundName === "index" || boundName === "candidate") {
                    if (!isSafeForInKey && !isSafeForOfCandidate) {
                        throw new Error(
                            `Security audit failed for ${relPath}: direct initialization of reserved index "${boundName}" is forbidden.`,
                        );
                    }
                }
                if (
                    (boundName === "merged" || boundName === "mergedItem") &&
                    !(
                        tok.value === "const" &&
                        afterName === "=" &&
                        tokens[i + 3]?.value === "{" &&
                        tokens[i + 4]?.value === "..."
                    )
                ) {
                    throw new Error(
                        `Security audit failed for ${relPath}: unsafe "${boundName}" binding is forbidden.`,
                    );
                }
                const isValidAccessTokenDecl =
                    tok.value === "const" &&
                    accessTokenConsts.has(boundName) &&
                    afterName === "=" &&
                    tokens[i + 3]?.value === "this" &&
                    tokens[i + 4]?.value === "." &&
                    tokens[i + 5]?.value === "configuration" &&
                    (tokens[i + 6]?.value === "." || tokens[i + 6]?.value === "?.") &&
                    tokens[i + 7]?.value === "accessToken";
                if (
                    SHADOW_PROTECTED_IDENTS.has(boundName) ||
                    (!isValidAccessTokenDecl &&
                        (declaredOrImportedCallees.has(boundName) ||
                            accessTokenConsts.has(boundName)))
                ) {
                    throw new Error(
                        `Security audit failed for ${relPath}: local shadowing of "${boundName}" is forbidden.`,
                    );
                }
            } else if (
                (tok.value === "const" || tok.value === "let" || tok.value === "var") &&
                (nextTok?.value === "[" || nextTok?.value === "{")
            ) {
                const closeVal = nextTok.value === "[" ? "]" : "}";
                const closeIdx = findMatchingToken(tokens, i + 1, nextTok.value, closeVal);
                if (closeIdx === -1) {
                    throw new Error(
                        `Security audit failed for ${relPath}: unbalanced destructuring pattern.`,
                    );
                }
                const isSafeObjectEntriesForOf =
                    tok.value === "const" &&
                    nextTok.value === "[" &&
                    prev?.value === "(" &&
                    tokens[i - 2]?.value === "for" &&
                    tokens[closeIdx + 1]?.value === "of" &&
                    tokens[closeIdx + 2]?.value === "Object" &&
                    tokens[closeIdx + 3]?.value === "." &&
                    tokens[closeIdx + 4]?.value === "entries" &&
                    tokens[closeIdx + 5]?.value === "(";
                for (let k = i + 2; k < closeIdx; k += 1) {
                    const patTok = tokens[k];
                    if (patTok.type !== "ident") continue;
                    // Skip object destructuring property key `prop: local`.
                    if (nextTok.value === "{" && tokens[k + 1]?.value === ":") continue;
                    const boundName = patTok.value;
                    if (boundName === "key" && isSafeObjectEntriesForOf && k === i + 2) {
                        continue;
                    }
                    if (
                        SHADOW_PROTECTED_IDENTS.has(boundName) ||
                        RESERVED_DYNAMIC_INDEX_IDENTS.has(boundName) ||
                        boundName === "index" ||
                        declaredOrImportedCallees.has(boundName) ||
                        accessTokenConsts.has(boundName)
                    ) {
                        throw new Error(
                            `Security audit failed for ${relPath}: destructuring binding of "${boundName}" is forbidden.`,
                        );
                    }
                }
            }
        }

        // 3. Reject `new.target` and allowlist `new <Constructor>` targets.
        if (tok.value === "new" && !isMemberAccess) {
            const nextTok = tokens[i + 1];
            if (nextTok?.value === "." && tokens[i + 2]?.value === "target") {
                throw new Error(
                    `Security audit failed for ${relPath}: forbidden meta-property "new.target".`,
                );
            }
            const isAllowedBuiltinNew =
                nextTok?.type === "ident" &&
                ALLOWED_NEW_CONSTRUCTORS.has(nextTok.value);
            const isAllowedRuntimeNew =
                nextTok?.type === "ident" &&
                nextTok.value === "runtime" &&
                tokens[i + 2]?.value === "." &&
                tokens[i + 3]?.type === "ident";
            if (!isAllowedBuiltinNew && !isAllowedRuntimeNew) {
                throw new Error(
                    `Security audit failed for ${relPath}: disallowed constructor invocation "new ${String(nextTok?.value ?? "")}".`,
                );
            }
        }

        // 4. Validate `import` declarations, dynamic `import()`, and `import.meta` (whitespace-independent).
        if (tok.value === "import" && !isMemberAccess) {
            const after = tokens[i + 1];
            if (after?.value === "(") {
                throw new Error(
                    `Security audit failed for ${relPath}: forbidden construct "import(".`,
                );
            }
            if (after?.value === ".") {
                throw new Error(
                    `Security audit failed for ${relPath}: forbidden construct "import.meta".`,
                );
            }
            if (after?.type === "string") {
                assertAllowedModuleToken(relPath, after);
                continue;
            }
            let j = i + 1;
            if (tokens[j]?.type === "ident" && tokens[j].value === "type" && tokens[j + 1]?.value !== "from") {
                j += 1;
            }
            while (j < tokens.length && !(tokens[j].type === "ident" && tokens[j].value === "from")) {
                const cur = tokens[j];
                if (cur.value === "{") {
                    j = skipBalancedBraceList(relPath, tokens, j);
                    continue;
                }
                if (
                    cur.type === "ident" ||
                    cur.value === "*" ||
                    cur.value === ","
                ) {
                    j += 1;
                    continue;
                }
                throw new Error(
                    `Security audit failed for ${relPath}: unsupported or malformed import syntax near "${cur.value}".`,
                );
            }
            if (j >= tokens.length) {
                throw new Error(
                    `Security audit failed for ${relPath}: unterminated import declaration.`,
                );
            }
            assertAllowedModuleToken(relPath, tokens[j + 1]);
            continue;
        }

        // 5. Validate `export * from <spec>` and `export [type] { ... } from <spec>` without crossing into function/class bodies.
        if (tok.value === "export" && !isMemberAccess) {
            let j = i + 1;
            if (tokens[j]?.value === "*") {
                j += 1;
                if (tokens[j]?.type === "ident" && tokens[j].value === "as") {
                    if (tokens[j + 1]?.type !== "ident") {
                        throw new Error(
                            `Security audit failed for ${relPath}: malformed "export * as" clause.`,
                        );
                    }
                    j += 2;
                }
                if (!(tokens[j]?.type === "ident" && tokens[j].value === "from")) {
                    throw new Error(
                        `Security audit failed for ${relPath}: malformed "export *" declaration.`,
                    );
                }
                assertAllowedModuleToken(relPath, tokens[j + 1]);
                continue;
            }
            if (tokens[j]?.type === "ident" && tokens[j].value === "type" && tokens[j + 1]?.value === "{") {
                j += 1;
            }
            if (tokens[j]?.value === "{") {
                const afterBrace = skipBalancedBraceList(relPath, tokens, j);
                if (tokens[afterBrace]?.type === "ident" && tokens[afterBrace].value === "from") {
                    assertAllowedModuleToken(relPath, tokens[afterBrace + 1]);
                }
            }
            continue;
        }

        // 6. Validate `urlPath = ...` assignments.
        if (tok.value === "urlPath" && tokens[i + 1]?.value === "=") {
            const rhs = tokens[i + 2];
            const isReplaceCall =
                rhs?.type === "ident" &&
                rhs.value === "urlPath" &&
                tokens[i + 3]?.value === "." &&
                tokens[i + 4]?.type === "ident" &&
                tokens[i + 4]?.value === "replace" &&
                tokens[i + 5]?.value === "(";
            if (!isReplaceCall) {
                const isSafeLiteral =
                    (rhs?.type === "template_nosub" || rhs?.type === "string") &&
                    /^\/(?![/\\])/.test(rhs.value);
                if (!isSafeLiteral) {
                    throw new Error(
                        `Security audit failed for ${relPath}: unsafe urlPath assignment.`,
                    );
                }
            }
        }

        // 7. Reject forbidden free global identifiers while exempting structural type-only spans and declaration/property-key positions.
        if (!isMemberAccess && (FORBIDDEN_LEXICAL_GLOBALS.has(tok.value) || UNCONDITIONALLY_FORBIDDEN_IDENTS.has(tok.value))) {
            const isStructuralTypePosition =
                !UNCONDITIONALLY_FORBIDDEN_IDENTS.has(tok.value) &&
                tokens[i + 1]?.value !== "(" &&
                typeOnlyTokenIndices.has(i);
            const isDeclarationName =
                !UNCONDITIONALLY_FORBIDDEN_IDENTS.has(tok.value) &&
                prev?.type === "ident" &&
                DECLARATION_NAME_PREV_IDENT.has(prev.value);
            const isPropertyOrParamKey =
                !UNCONDITIONALLY_FORBIDDEN_IDENTS.has(tok.value) &&
                (tokens[i + 1]?.value === ":" ||
                    (tokens[i + 1]?.value === "?" && tokens[i + 2]?.value === ":")) &&
                (DECLARATION_KEY_PREV_PUNCT.has(prev?.value) ||
                    (prev?.type === "ident" &&
                        DECLARATION_KEY_PREV_IDENT.has(prev.value)));
            if (!isStructuralTypePosition && !isDeclarationName && !isPropertyOrParamKey) {
                throw new Error(
                    `Security audit failed for ${relPath}: forbidden construct "${tok.value}".`,
                );
            }
        }

        // 8. Structural identifier callee allowlist (blocks invoking dynamically derived local Function refs).
        if (
            !isMemberAccess &&
            tokens[i + 1]?.value === "(" &&
            !JS_CONTROL_KEYWORDS.has(tok.value) &&
            !(prev?.type === "ident" && (prev.value === "new" || METHOD_HEADER_PREV_IDENT.has(prev.value)))
        ) {
            const allowedCallee =
                !FORBIDDEN_LEXICAL_GLOBALS.has(tok.value) &&
                !UNCONDITIONALLY_FORBIDDEN_IDENTS.has(tok.value) &&
                (declaredOrImportedCallees.has(tok.value) ||
                    accessTokenConsts.has(tok.value) ||
                    ALLOWED_BUILTIN_CALLEES.has(tok.value));
            if (!allowedCallee) {
                throw new Error(
                    `Security audit failed for ${relPath}: calling non-allowlisted identifier "${tok.value}" is forbidden.`,
                );
            }
        }
    }
}

/**
 * Reject duplicate keys within any JSON object before `JSON.parse` collapses
 * them on a last-key-wins basis (preventing parser-differential smuggling
 * between V8 and Java's OpenAPI parser).
 */
function assertNoDuplicateJsonKeys(relPath, raw) {
    const stack = [];
    const len = raw.length;
    let i = 0;

    while (i < len) {
        const ch = raw[i];
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
            i += 1;
            continue;
        }
        if (ch === "{") {
            if (stack.length >= MAX_SPEC_JSON_DEPTH + 1) {
                throw new Error(
                    `Security audit failed for ${relPath}: spec exceeds maximum nesting depth of ${MAX_SPEC_JSON_DEPTH}.`,
                );
            }
            stack.push({ type: "obj", keys: new Set(), expectKey: true });
            i += 1;
            continue;
        }
        if (ch === "[") {
            if (stack.length >= MAX_SPEC_JSON_DEPTH + 1) {
                throw new Error(
                    `Security audit failed for ${relPath}: spec exceeds maximum nesting depth of ${MAX_SPEC_JSON_DEPTH}.`,
                );
            }
            stack.push({ type: "arr" });
            i += 1;
            continue;
        }
        if (ch === "}" || ch === "]") {
            stack.pop();
            i += 1;
            continue;
        }
        if (ch === ",") {
            const top = stack[stack.length - 1];
            if (top?.type === "obj") top.expectKey = true;
            i += 1;
            continue;
        }
        if (ch === ":") {
            const top = stack[stack.length - 1];
            if (top?.type === "obj") top.expectKey = false;
            i += 1;
            continue;
        }
        if (ch === '"') {
            const start = i;
            i += 1;
            while (i < len) {
                const c = raw[i];
                if (c === "\\") {
                    i += 2;
                    continue;
                }
                if (c === '"') {
                    i += 1;
                    break;
                }
                i += 1;
            }
            const top = stack[stack.length - 1];
            if (top?.type === "obj" && top.expectKey) {
                let decoded;
                try {
                    decoded = JSON.parse(raw.slice(start, i));
                } catch (err) {
                    throw new Error(
                        `Security audit failed for ${relPath}: invalid JSON key (${err instanceof Error ? err.message : String(err)}).`,
                    );
                }
                if (top.keys.has(decoded)) {
                    throw new Error(
                        `Security audit failed for ${relPath}: duplicate JSON object key "${decoded}".`,
                    );
                }
                top.keys.add(decoded);
            }
            continue;
        }
        i += 1;
    }
}

function assertAllowedSpecServers(relPath, servers, location) {
    if (servers === undefined) return;
    if (!Array.isArray(servers)) {
        throw new Error(
            `Security audit failed for ${relPath}: ${location} must be an array.`,
        );
    }
    for (let idx = 0; idx < servers.length; idx += 1) {
        const entry = servers[idx];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            throw new Error(
                `Security audit failed for ${relPath}: ${location}[${idx}] must be an object.`,
            );
        }
        const rawUrl = entry.url;
        if (
            typeof rawUrl !== "string" ||
            rawUrl.length === 0 ||
            UNSAFE_CONTROL_OR_BIDI.test(rawUrl) ||
            /[{}'"`\\\s]/.test(rawUrl)
        ) {
            throw new Error(
                `Security audit failed for ${relPath}: invalid server url at ${location}[${idx}].url.`,
            );
        }
        let parsed;
        try {
            parsed = new URL(rawUrl);
        } catch {
            throw new Error(
                `Security audit failed for ${relPath}: malformed server url "${rawUrl}" at ${location}[${idx}].url.`,
            );
        }
        if (
            parsed.protocol !== "https:" ||
            parsed.username !== "" ||
            parsed.password !== "" ||
            parsed.search !== "" ||
            parsed.hash !== "" ||
            !ALLOWED_ALPACA_HOSTS.has(parsed.hostname.toLowerCase())
        ) {
            throw new Error(
                `Security audit failed for ${relPath}: server url "${rawUrl}" is outside allowlisted Alpaca HTTPS hosts.`,
            );
        }
    }
}

function assertSafeSpecToken(relPath, value, location, kind = "codegen token") {
    if (UNSAFE_CONTROL_OR_BIDI.test(value)) {
        throw new Error(
            `Security audit failed for ${relPath}: ${location} contains disallowed control or BiDi character.`,
        );
    }
    if (SPEC_TEMPLATE_ESCAPE_CHARS.test(value)) {
        throw new Error(
            `Security audit failed for ${relPath}: unsafe ${kind} ${JSON.stringify(value)} at ${location}.`,
        );
    }
}

function assertSafeOptionalSpecUrl(relPath, value, location) {
    const trimmed = value.trim();
    if (!/^(?:https?:\/\/|wss?:\/\/|\/\/)/i.test(trimmed)) return;
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error(
            `Security audit failed for ${relPath}: malformed or protocol-relative URL value ${JSON.stringify(value)} at ${location}.`,
        );
    }
    if (
        parsed.protocol !== "https:" ||
        !ALLOWED_ALPACA_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
        throw new Error(
            `Security audit failed for ${relPath}: URL value ${JSON.stringify(value)} at ${location} is outside allowlisted Alpaca HTTPS hosts.`,
        );
    }
}

function assertSafeSpecSecurityRequirements(relPath, security, location) {
    if (!Array.isArray(security)) return;
    for (let idx = 0; idx < security.length; idx += 1) {
        const req = security[idx];
        if (!req || typeof req !== "object" || Array.isArray(req)) continue;
        for (const schemeName of Object.getOwnPropertyNames(req)) {
            assertSafeSpecToken(
                relPath,
                schemeName,
                `${location}[${idx}].${schemeName}`,
                "security scheme",
            );
            const scopes = req[schemeName];
            if (Array.isArray(scopes)) {
                for (let sIdx = 0; sIdx < scopes.length; sIdx += 1) {
                    const scope = scopes[sIdx];
                    if (typeof scope === "string") {
                        assertSafeSpecToken(
                            relPath,
                            scope,
                            `${location}[${idx}].${schemeName}[${sIdx}]`,
                            "security scope",
                        );
                    }
                }
            }
        }
    }
}

export function validatePinnedSpecJson(relPath, raw) {
    if (UNSAFE_CONTROL_OR_BIDI.test(raw)) {
        throw new Error(
            `Security audit failed for ${relPath}: spec contains disallowed control or BiDi character.`,
        );
    }
    assertNoDuplicateJsonKeys(relPath, raw);

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        throw new Error(
            `Security audit failed for ${relPath}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
        );
    }
    if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        typeof parsed.openapi !== "string" ||
        !parsed.paths ||
        typeof parsed.paths !== "object" ||
        Array.isArray(parsed.paths)
    ) {
        throw new Error(
            `Security audit failed for ${relPath}: document is not a valid OpenAPI object.`,
        );
    }

    const walk = (node, depth, inNameKeyedMap) => {
        if (depth > MAX_SPEC_JSON_DEPTH) {
            throw new Error(
                `Security audit failed for ${relPath}: spec exceeds maximum nesting depth of ${MAX_SPEC_JSON_DEPTH}.`,
            );
        }
        if (typeof node === "string") {
            if (UNSAFE_CONTROL_OR_BIDI.test(node)) {
                throw new Error(
                    `Security audit failed for ${relPath}: spec contains disallowed control or BiDi character.`,
                );
            }
            return;
        }
        if (Array.isArray(node)) {
            for (const item of node) {
                walk(item, depth + 1, false);
            }
            return;
        }
        if (!node || typeof node !== "object") return;

        for (const key of Object.getOwnPropertyNames(node)) {
            if (UNSAFE_CONTROL_OR_BIDI.test(key)) {
                throw new Error(
                    `Security audit failed for ${relPath}: spec contains disallowed control or BiDi character in key.`,
                );
            }
            if (FORBIDDEN_JSON_KEYS.has(key)) {
                throw new Error(
                    `Security audit failed for ${relPath}: spec contains forbidden prototype-pollution key "${key}".`,
                );
            }
            const value = node[key];
            if (!inNameKeyedMap) {
                if (RESERVED_EXTENSION_PREFIXES.some((prefix) => key.startsWith(prefix))) {
                    throw new Error(
                        `Security audit failed for ${relPath}: raw pinned spec must not contain x-ts-* or x-typescript-fetch-* extensions ("${key}").`,
                    );
                }
                if (key === "$ref") {
                    if (
                        typeof value !== "string" ||
                        !LOCAL_REF_PATTERN.test(value) ||
                        value.includes("..")
                    ) {
                        throw new Error(
                            `Security audit failed for ${relPath}: only local JSON pointer $refs (#/...) are allowed (received ${JSON.stringify(value)}).`,
                        );
                    }
                }
                if (
                    (key === "description" || key === "summary" || key === "title") &&
                    typeof value === "string" &&
                    value.includes("*/")
                ) {
                    throw new Error(
                        `Security audit failed for ${relPath}: ${key} contains comment-closing sequence "*/".`,
                    );
                }
                if (key === "enum" && Array.isArray(value)) {
                    for (let idx = 0; idx < value.length; idx += 1) {
                        const item = value[idx];
                        if (typeof item === "string") {
                            assertSafeSpecToken(relPath, item, `enum[${idx}]`);
                            assertSafeOptionalSpecUrl(relPath, item, `enum[${idx}]`);
                        }
                    }
                }
                if (key === "default" && typeof value === "string") {
                    assertSafeSpecToken(relPath, value, "default");
                    assertSafeOptionalSpecUrl(relPath, value, "default");
                }
                if (key === "content" && value && typeof value === "object" && !Array.isArray(value)) {
                    for (const mediaType of Object.getOwnPropertyNames(value)) {
                        if (!SAFE_MEDIA_TYPE_PATTERN.test(mediaType)) {
                            throw new Error(
                                `Security audit failed for ${relPath}: unsafe media type key ${JSON.stringify(mediaType)}.`,
                            );
                        }
                    }
                }
                if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
                    for (const propName of Object.getOwnPropertyNames(value)) {
                        assertSafeSpecToken(relPath, propName, `properties.${propName}`);
                    }
                }
                if (key === "discriminator" && value && typeof value === "object" && !Array.isArray(value)) {
                    if (typeof value.propertyName === "string") {
                        assertSafeSpecToken(relPath, value.propertyName, "discriminator.propertyName");
                    }
                    const mapping = value.mapping;
                    if (mapping && typeof mapping === "object" && !Array.isArray(mapping)) {
                        for (const mKey of Object.getOwnPropertyNames(mapping)) {
                            const mVal = mapping[mKey];
                            assertSafeSpecToken(relPath, mKey, `discriminator.mapping.${mKey}`);
                            if (typeof mVal === "string") {
                                const isSafeLocalRef = LOCAL_REF_PATTERN.test(mVal) && !mVal.includes("..");
                                const isSafeBareSchema = SAFE_SCHEMA_NAME_PATTERN.test(mVal) && !mVal.includes("..");
                                if (!isSafeLocalRef && !isSafeBareSchema) {
                                    throw new Error(
                                        `Security audit failed for ${relPath}: unsafe discriminator mapping value ${JSON.stringify(mVal)}.`,
                                    );
                                }
                            }
                        }
                    }
                }
            }
            walk(value, depth + 1, !inNameKeyedMap && SPEC_NAME_KEYED_MAPS.has(key));
        }
    };

    walk(parsed, 0, false);

    assertAllowedSpecServers(relPath, parsed.servers, "servers");
    assertSafeSpecSecurityRequirements(relPath, parsed.security, "security");
    for (const pathKey of Object.getOwnPropertyNames(parsed.paths)) {
        if (
            !SAFE_SPEC_PATH_PATTERN.test(pathKey) ||
            pathKey.split("/").some((seg) => seg === "." || seg === "..")
        ) {
            throw new Error(
                `Security audit failed for ${relPath}: unsafe OpenAPI path key ${JSON.stringify(pathKey)}.`,
            );
        }
        const pathItem = parsed.paths[pathKey];
        if (!pathItem || typeof pathItem !== "object" || Array.isArray(pathItem)) continue;
        assertAllowedSpecServers(relPath, pathItem.servers, `paths[${pathKey}].servers`);
        if (Array.isArray(pathItem.parameters)) {
            for (let idx = 0; idx < pathItem.parameters.length; idx += 1) {
                const param = pathItem.parameters[idx];
                if (param && typeof param === "object" && typeof param.name === "string") {
                    assertSafeSpecToken(
                        relPath,
                        param.name,
                        `paths[${pathKey}].parameters[${idx}].name`,
                    );
                }
            }
        }
        for (const method of Object.getOwnPropertyNames(pathItem)) {
            if (!SPEC_HTTP_METHODS.has(method)) continue;
            const op = pathItem[method];
            if (op && typeof op === "object" && !Array.isArray(op)) {
                assertAllowedSpecServers(
                    relPath,
                    op.servers,
                    `paths[${pathKey}].${method}.servers`,
                );
                if (typeof op.operationId === "string") {
                    assertSafeSpecToken(
                        relPath,
                        op.operationId,
                        `paths[${pathKey}].${method}.operationId`,
                    );
                }
                if (Array.isArray(op.tags)) {
                    for (let idx = 0; idx < op.tags.length; idx += 1) {
                        const tag = op.tags[idx];
                        if (typeof tag === "string") {
                            assertSafeSpecToken(
                                relPath,
                                tag,
                                `paths[${pathKey}].${method}.tags[${idx}]`,
                            );
                        }
                    }
                }
                if (Array.isArray(op.parameters)) {
                    for (let idx = 0; idx < op.parameters.length; idx += 1) {
                        const param = op.parameters[idx];
                        if (param && typeof param === "object" && typeof param.name === "string") {
                            assertSafeSpecToken(
                                relPath,
                                param.name,
                                `paths[${pathKey}].${method}.parameters[${idx}].name`,
                            );
                        }
                    }
                }
                assertSafeSpecSecurityRequirements(
                    relPath,
                    op.security,
                    `paths[${pathKey}].${method}.security`,
                );
            }
        }
    }

    const components = parsed.components;
    if (components && typeof components === "object" && !Array.isArray(components)) {
        const schemas = components.schemas;
        if (schemas && typeof schemas === "object" && !Array.isArray(schemas)) {
            for (const schemaName of Object.getOwnPropertyNames(schemas)) {
                assertSafeSpecToken(
                    relPath,
                    schemaName,
                    `components.schemas.${schemaName}`,
                );
            }
        }
        const securitySchemes = components.securitySchemes;
        if (
            securitySchemes &&
            typeof securitySchemes === "object" &&
            !Array.isArray(securitySchemes)
        ) {
            for (const schemeName of Object.getOwnPropertyNames(securitySchemes)) {
                assertSafeSpecToken(
                    relPath,
                    schemeName,
                    `components.securitySchemes.${schemeName}`,
                );
                const scheme = securitySchemes[schemeName];
                if (scheme && typeof scheme === "object" && typeof scheme.name === "string") {
                    assertSafeSpecToken(
                        relPath,
                        scheme.name,
                        `components.securitySchemes.${schemeName}.name`,
                    );
                }
            }
        }
    }
}

export function validateAutoChangeset(raw, expectedBump) {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_CHANGESET_BYTES) {
        throw new Error("Invalid auto-changeset size.");
    }
    if (UNSAFE_CONTROL_OR_BIDI.test(raw)) {
        throw new Error("Auto-changeset contains disallowed control or BiDi character.");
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
    const bump = match[1];
    const body = match[2].trim();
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

export function computeDraftDecision({
    changed,
    sdkBreaking,
    adoptFailed,
    sdkBuildFailed,
}) {
    const compatIncomplete = Boolean(changed) && typeof sdkBreaking !== "boolean";
    const draft =
        sdkBreaking === true ||
        Boolean(adoptFailed) ||
        Boolean(sdkBuildFailed) ||
        compatIncomplete;
    return { draft, compatIncomplete };
}

function sanitizePrMarkdown(text) {
    return String(text ?? "")
        .replace(UNSAFE_CONTROL_OR_BIDI, "")
        .replace(/(^|[^A-Za-z0-9_])@([A-Za-z0-9-]+)/g, "$1@\\$2");
}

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

export function extractTreeDigestMarker(body) {
    if (typeof body !== "string") return null;
    const match = /<!--\s*openapi-adopt-tree:([0-9a-f]{64})\s*-->/.exec(body);
    return match ? match[1] : null;
}

export function formatPrTitle({ adoptFailed, draft }) {
    if (adoptFailed) {
        return "chore(openapi): adopt upstream OpenAPI specs (broken: needs repair)";
    }
    if (draft) {
        return "chore(openapi): adopt upstream OpenAPI specs (draft: needs review)";
    }
    return "chore(openapi): adopt upstream OpenAPI specs";
}

export function buildPrBody({
    changed,
    sdkBreaking,
    openapiBreaking,
    adoptFailed,
    sdkBuildFailed,
    compatIncomplete,
    draft,
    semver,
    hasChangeset,
    sdkBuildReport,
    adoptReport,
    sdkCompatReport,
    treeDigest,
    runUrl,
}) {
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

    if (adoptFailed) {
        lines.push(
            "> [!WARNING]",
            "> OpenAPI regeneration failed during adopt (overlay drift, custom contract failure, or generator error).",
            "> Candidate pins and any surviving generated output have been retained on this branch for repair.",
            "",
        );
    }

    if (hasChangeset) {
        lines.push(
            `Included \`.changeset/openapi-adopt.md\` (\`${semver}\`). Merging this PR will propose a release through \`.github/workflows/release.yaml\`.`,
            "",
        );
    } else if (!draft && changed && semver === "none") {
        lines.push(
            "No `.changeset/openapi-adopt.md` was generated because shipped runtime JS and public TypeScript declarations did not change (pin or documentation catch-up only).",
            "",
        );
    } else if (draft) {
        lines.push(
            "No `.changeset/openapi-adopt.md` was generated because this PR is a **draft**. Add a changeset after reviewing/wiring any breaking or build changes.",
            "",
        );
    }

    if (sdkBuildReport) {
        lines.push(sanitizePrMarkdown(sdkBuildReport.trim()), "");
    }

    if (draft) {
        lines.push(
            "Opened as a **draft**. Review the reports and generated diff carefully before marking ready to merge.",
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

function runGit(args, { cwd, token, trim = true } = {}) {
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

function githubHeaders(token, extra = {}) {
    return {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "@alpacahq/alpaca-trade-api-openapi-drift",
        "X-GitHub-Api-Version": "2022-11-28",
        ...extra,
    };
}

async function githubRequest(
    fetchImpl,
    url,
    token,
    { method = "GET", body, allowStatuses = [] } = {},
) {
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

function readRegularFileBuffer(fullPath, maxBytes) {
    let fd;
    try {
        fd = openSync(
            fullPath,
            fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
        );
    } catch (err) {
        const code = err && typeof err === "object" ? err.code : undefined;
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

function readRegularFileText(fullPath, maxBytes) {
    return readRegularFileBuffer(fullPath, maxBytes).toString("utf8");
}

function readJsonIfExists(filePath) {
    try {
        return JSON.parse(readRegularFileText(filePath, 2 * 1024 * 1024));
    } catch (err) {
        if (err && typeof err === "object" && err.code === "ENOENT") {
            return null;
        }
        throw err;
    }
}

function readTextIfExists(filePath, maxBytes = 2 * 1024 * 1024) {
    try {
        return readRegularFileText(filePath, maxBytes);
    } catch (err) {
        if (err && typeof err === "object" && err.code === "ENOENT") {
            return "";
        }
        throw err;
    }
}

function parsePorcelainStatus(porcelain) {
    const modified = [];
    const deleted = [];
    for (const rawLine of porcelain.split("\n")) {
        if (!rawLine) continue;
        const code = rawLine.slice(0, 2);
        let filePath = rawLine.slice(3);
        if (filePath.includes(" -> ")) {
            filePath = filePath.split(" -> ").at(-1);
        }
        // Strip optional git quoting around paths.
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
 * Job 1 subcommand: stage only allowlisted files + reports into `<bundleDir>`.
 */
export function stageBundle({
    repoRoot,
    reportDir,
    bundleDir,
    adoptFailed,
    sdkBuildFailed,
}) {
    const adoptStatus = readJsonIfExists(
        resolve(reportDir, "openapi-adopt-status.json"),
    ) ?? {
        adoptFailed: Boolean(adoptFailed),
        breaking: false,
        changed: false,
        changedApis: [],
    };
    const sdkCompatStatus = readJsonIfExists(
        resolve(reportDir, "sdk-api-compatibility-status.json"),
    );

    const effectiveAdoptFailed = Boolean(adoptFailed || adoptStatus.adoptFailed);
    const effectiveSdkBuildFailed = Boolean(sdkBuildFailed);
    const sdkBreaking =
        typeof sdkCompatStatus?.breaking === "boolean"
            ? sdkCompatStatus.breaking
            : null;
    const semver =
        typeof sdkCompatStatus?.semver === "string" ? sdkCompatStatus.semver : "none";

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
    const changed = Boolean(
        adoptStatus.changed || modified.length > 0 || deleted.length > 0,
    );

    const { draft } = computeDraftDecision({
        changed,
        sdkBreaking,
        adoptFailed: effectiveAdoptFailed,
        sdkBuildFailed: effectiveSdkBuildFailed,
    });
    const allowChangeset = !draft && (semver === "minor" || semver === "patch");

    rmSync(bundleDir, { recursive: true, force: true });
    mkdirSync(resolve(bundleDir, "files"), { recursive: true });
    mkdirSync(resolve(bundleDir, "reports"), { recursive: true });

    let stagedFiles = [];
    let fileEntries = [];
    for (const relPath of modified) {
        if (relPath === ".changeset/openapi-adopt.md" && !allowChangeset) {
            continue;
        }
        if (!isAllowedStagedPath(relPath, { allowChangeset })) {
            throw new Error(`Refusing to stage disallowed modified path: ${relPath}`);
        }
        const srcFull = resolve(repoRoot, relPath);
        const maxBytes = relPath.endsWith(".json")
            ? MAX_SPEC_BYTES
            : relPath.endsWith(".md")
              ? MAX_CHANGESET_BYTES
              : MAX_TS_BYTES;
        const content = readRegularFileBuffer(srcFull, maxBytes);
        const dstFull = resolve(bundleDir, "files", relPath);
        mkdirSync(dirname(dstFull), { recursive: true });
        writeFileSync(dstFull, content);
        stagedFiles.push(relPath);
        fileEntries.push({ path: relPath, content });
    }

    let stagedDeletions = [];
    for (const relPath of deleted) {
        if (!isAllowedDeletionPath(relPath)) {
            throw new Error(`Refusing to stage disallowed deleted path: ${relPath}`);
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
            if (!(err && typeof err === "object" && err.code === "ENOENT")) {
                throw err;
            }
        }
    }

    if (effectiveAdoptFailed) {
        const isGeneratedTreePath = (relPath) =>
            relPath.startsWith("src/trading/") || relPath.startsWith("src/market-data/");
        let droppedReason = null;
        for (const entry of fileEntries) {
            if (!isGeneratedTreePath(entry.path)) continue;
            const text = entry.content.toString("utf8");
            try {
                if (entry.path.endsWith(".ts")) {
                    lexicalAuditTypeScript(entry.path, text);
                } else if (entry.path.endsWith("/.openapi-generator/FILES")) {
                    validateGeneratorManifest(entry.path, text);
                }
            } catch (err) {
                droppedReason = err instanceof Error ? err.message : String(err);
                break;
            }
        }
        if (droppedReason) {
            for (const entry of fileEntries) {
                if (isGeneratedTreePath(entry.path)) {
                    rmSync(resolve(bundleDir, "files", entry.path), { force: true });
                }
            }
            stagedFiles = stagedFiles.filter((p) => !isGeneratedTreePath(p));
            fileEntries = fileEntries.filter((e) => !isGeneratedTreePath(e.path));
            stagedDeletions = stagedDeletions.filter((p) => !isGeneratedTreePath(p));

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
                `One or more partially generated files under \`src/trading/\` or \`src/market-data/\` failed the security audit during a failed adopt (${droppedReason}). All generated TypeScript changes were dropped atomically from the staged bundle while retaining validated candidate spec pins and diagnostic reports for repair.`,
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

    const finalChanged = stagedFiles.length > 0 || stagedDeletions.length > 0;
    const treeDigest = computeTreeDigest(fileEntries, stagedDeletions);
    const manifest = {
        schemaVersion: 1,
        baseCommit,
        changed: finalChanged,
        adoptFailed: effectiveAdoptFailed,
        sdkBuildFailed: effectiveSdkBuildFailed,
        openapiBreaking: Boolean(adoptStatus.breaking),
        sdkBreaking,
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
 */
export function validateBundle(bundleDir) {
    const manifest = readJsonIfExists(resolve(bundleDir, "bundle-manifest.json"));
    if (!manifest || manifest.schemaVersion !== 1) {
        throw new Error("Missing or invalid bundle-manifest.json (expected schemaVersion 1).");
    }
    const {
        baseCommit,
        changed,
        adoptFailed,
        sdkBuildFailed,
        sdkBreaking,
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
        throw new Error("bundle-manifest.json must include files and deletions arrays.");
    }
    if (changed && files.length === 0 && deletions.length === 0) {
        throw new Error(
            "bundle-manifest.json reports changed=true but contains no staged files or deletions.",
        );
    }

    const { draft, compatIncomplete } = computeDraftDecision({
        changed,
        sdkBreaking,
        adoptFailed,
        sdkBuildFailed,
    });
    const allowChangeset = !draft && (semver === "minor" || semver === "patch");

    const fileEntries = [];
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
        } else if (relPath.endsWith(".json")) {
            validatePinnedSpecJson(relPath, text);
        } else if (relPath === ".changeset/openapi-adopt.md") {
            validateAutoChangeset(text, semver);
        } else if (relPath.endsWith("/.openapi-generator/FILES")) {
            validateGeneratorManifest(relPath, text);
        }
        fileEntries.push({ path: relPath, content });
    }

    const validatedDeletions = [];
    for (const rawRel of deletions) {
        const relPath = normalizeRepoPath(rawRel);
        if (!relPath || !isAllowedDeletionPath(relPath)) {
            throw new Error(`Bundle contains disallowed deletion path "${String(rawRel)}".`);
        }
        validatedDeletions.push(relPath);
    }

    const recomputedDigest = computeTreeDigest(fileEntries, validatedDeletions);
    if (recomputedDigest !== manifest.treeDigest) {
        throw new Error(
            `Bundle treeDigest mismatch: manifest=${String(manifest.treeDigest)} actual=${recomputedDigest}`,
        );
    }

    return {
        manifest,
        draft,
        compatIncomplete,
        allowChangeset,
        fileEntries,
        deletions: validatedDeletions,
    };
}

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

function computeDesiredTriageLabels({
    adoptFailed,
    sdkBreaking,
    sdkBuildFailed,
}) {
    const desired = ["openapi-drift", "openapi-adopt"];
    const remove = [];
    if (adoptFailed) desired.push("openapi-adopt-failed");
    else remove.push("openapi-adopt-failed");

    if (sdkBreaking === true) desired.push("breaking");
    else remove.push("breaking");

    if (sdkBuildFailed) desired.push("sdk-build-failure");
    else remove.push("sdk-build-failure");

    return { desired, remove };
}

function prLabelsAlreadyMatch(prLabels, desired, remove) {
    if (!Array.isArray(prLabels)) return false;
    const present = new Set(
        prLabels
            .map((lbl) => (typeof lbl === "string" ? lbl : lbl?.name))
            .filter((name) => typeof name === "string"),
    );
    return (
        desired.every((name) => present.has(name)) &&
        remove.every((name) => !present.has(name))
    );
}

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
    const { manifest, draft, compatIncomplete, fileEntries, deletions } = validated;

    if (!manifest.changed && !manifest.adoptFailed) {
        logger("No OpenAPI changes to publish.");
        return { action: "noop" };
    }

    const currentHead = runGit(["rev-parse", "HEAD"], { cwd: repoRoot });
    if (currentHead !== manifest.baseCommit) {
        throw new Error(
            `Publication base mismatch: bundle was verified against ${manifest.baseCommit}, but ${BASE_BRANCH} HEAD is now ${currentHead}. Re-run adoption against current ${BASE_BRANCH}.`,
        );
    }

    const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

    const openPrRes = await githubRequest(
        fetchImpl,
        `${repoApiBase}/pulls?state=open&head=${encodeURIComponent(`${owner}:${ADOPT_BRANCH}`)}&base=${encodeURIComponent(BASE_BRANCH)}&per_page=10`,
        githubToken,
    );
    let openPr = Array.isArray(openPrRes.json) ? openPrRes.json[0] ?? null : null;
    let currentDraft = openPr ? Boolean(openPr.draft) : null;

    if (!manifest.changed && manifest.adoptFailed && !openPr) {
        throw new Error(
            "Adopt failed before writing candidate changes, and no open bot/openapi-adopt PR exists to demote.",
        );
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

    let cachedClosedPrs = null;
    const fetchClosedPrs = async () => {
        if (cachedClosedPrs !== null) return cachedClosedPrs;
        const closedRes = await githubRequest(
            fetchImpl,
            `${repoApiBase}/pulls?state=closed&head=${encodeURIComponent(`${owner}:${ADOPT_BRANCH}`)}&base=${encodeURIComponent(BASE_BRANCH)}&sort=updated&direction=desc&per_page=10`,
            githubToken,
        );
        cachedClosedPrs = Array.isArray(closedRes.json) ? closedRes.json : [];
        return cachedClosedPrs;
    };

    if (inspectedRemoteSha) {
        const commitLines = runGit(
            ["log", "--format=%ae|%ce", `HEAD..origin/${ADOPT_BRANCH}`],
            { cwd: repoRoot },
        )
            .split("\n")
            .filter(Boolean);
        const touchedFiles = runGit(
            ["diff", "--name-only", `HEAD...origin/${ADOPT_BRANCH}`],
            { cwd: repoRoot },
        )
            .split("\n")
            .filter(Boolean);

        if (hasHumanCommitsOnBranch(commitLines, touchedFiles)) {
            if (openPr) {
                logger(
                    `Open PR #${openPr.number} on ${ADOPT_BRANCH} contains maintainer commits; skipping automated force-push.`,
                );
                return { action: "skipped-human-commits", prNumber: openPr.number };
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
                if (eventName === "workflow_dispatch") {
                    throw new Error(msg);
                }
                return { action: "skipped-human-commits" };
            }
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
            return { action: "skipped-closed-snapshot", prNumber: latestClosed.number };
        }
    }

    // 3. Apply candidate files & deletions onto bot/openapi-adopt (if needed).
    runGit(["config", "user.name", BOT_NAME], { cwd: repoRoot });
    runGit(["config", "user.email", BOT_EMAIL], { cwd: repoRoot });

    let pushed = false;
    if (manifest.changed) {
        runGit(["checkout", "-B", ADOPT_BRANCH], { cwd: repoRoot });
        for (const relPath of deletions) {
            const dst = resolve(repoRoot, relPath);
            rmSync(dst, { force: true });
        }
        for (const { path: relPath, content } of fileEntries) {
            const dst = resolve(repoRoot, relPath);
            mkdirSync(dirname(dst), { recursive: true });
            writeFileSync(dst, content);
        }

        const pathsToStage = [
            ...fileEntries.map((f) => f.path),
            ...deletions,
        ];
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
        const remoteTree = inspectedRemoteSha
            ? runGit(["rev-parse", `origin/${ADOPT_BRANCH}^{tree}`], { cwd: repoRoot })
            : null;

        if (openPr && remoteTree && candidateTree === remoteTree) {
            logger(
                `PR #${openPr.number} already has identical tree ${candidateTree}; skipping force-push to preserve CI status and reviews.`,
            );
        } else {
            // Convert an existing Ready PR to Draft BEFORE pushing a failing or
            // breaking candidate so a broken commit can never sit on a Ready PR.
            if (openPr && draft && !currentDraft) {
                if (typeof openPr.node_id !== "string" || openPr.node_id.length === 0) {
                    throw new Error(
                        `Cannot demote Ready PR #${openPr.number} to Draft before push: missing node_id.`,
                    );
                }
                await setPrDraftState(fetchImpl, githubToken, openPr.node_id, true);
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
    const hasChangeset = fileEntries.some(
        (f) => f.path === ".changeset/openapi-adopt.md",
    );
    const effectiveTreeDigest =
        !manifest.changed && manifest.adoptFailed && openPr
            ? extractTreeDigestMarker(openPr.body) || manifest.treeDigest
            : manifest.treeDigest;
    const title = formatPrTitle({ adoptFailed: manifest.adoptFailed, draft });
    const body = buildPrBody({
        changed: manifest.changed,
        sdkBreaking: manifest.sdkBreaking,
        openapiBreaking: manifest.openapiBreaking,
        adoptFailed: manifest.adoptFailed,
        sdkBuildFailed: manifest.sdkBuildFailed,
        compatIncomplete,
        draft,
        semver: manifest.semver,
        hasChangeset,
        sdkBuildReport: readTextIfExists(resolve(reportsDir, "sdk-build-report.md")),
        adoptReport: readTextIfExists(resolve(reportsDir, "openapi-adopt-report.md")),
        sdkCompatReport: readTextIfExists(
            resolve(reportsDir, "sdk-api-compatibility-report.md"),
        ),
        treeDigest: effectiveTreeDigest,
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
        extractTreeDigestMarker(openPr.body) === effectiveTreeDigest &&
        prLabelsAlreadyMatch(openPr.labels, desiredLabels, removeLabels)
    ) {
        logger(
            `Open PR #${openPr.number} already matches scheduled snapshot (${manifest.treeDigest}); skipping redundant PR body and label updates.`,
        );
        if (manifest.adoptFailed || manifest.sdkBuildFailed) {
            throw new Error(
                `Adopt or SDK build failed; PR #${openPr.number} holds the result for review.`,
            );
        }
        return { action: "noop-unchanged-pr", prNumber: openPr.number, draft };
    }

    if (openPr) {
        if (draft && !currentDraft) {
            if (typeof openPr.node_id !== "string" || openPr.node_id.length === 0) {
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
            openPr = Array.isArray(retryRes.json) ? retryRes.json[0] ?? null : null;
            if (!openPr) {
                throw new Error(
                    `Failed to create PR (HTTP 422) and no open PR was found: ${created.text.slice(0, 500)}`,
                );
            }
            currentDraft = Boolean(openPr.draft);
            if (draft && !currentDraft) {
                if (typeof openPr.node_id !== "string" || openPr.node_id.length === 0) {
                    throw new Error(
                        `Cannot demote Ready PR #${openPr.number} to Draft: missing node_id.`,
                    );
                }
                await setPrDraftState(fetchImpl, githubToken, openPr.node_id, true);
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
        throw new Error("Could not resolve pull request number after create/update.");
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

    if (manifest.adoptFailed || manifest.sdkBuildFailed) {
        throw new Error(
            `Adopt or SDK build failed; PR #${openPr.number} holds the result for review.`,
        );
    }

    return { action: pushed ? "published" : "updated", prNumber: openPr.number, draft };
}

/**
 * Fast zero-dependency audit of committed generated TypeScript trees and pinned
 * OpenAPI specs. Designed to run before `npm ci` in CI jobs so tampered trees
 * fail closed in ~300ms before tests or docs builds can import them.
 */
export function auditCommittedTrees(repoRoot) {
    let tsFilesChecked = 0;
    let specsChecked = 0;

    for (const specFile of [
        "tooling/specs/trading-api.json",
        "tooling/specs/market-data-api.json",
    ]) {
        const full = resolve(repoRoot, specFile);
        validatePinnedSpecJson(specFile, readRegularFileText(full, MAX_SPEC_BYTES));
        specsChecked += 1;
    }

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
                if (rel === "src/trading/runtime.ts" || rel === "src/market-data/runtime.ts") {
                    continue;
                }
                lexicalAuditTypeScript(rel, readRegularFileText(full, MAX_TS_BYTES));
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
            if (!(err && typeof err === "object" && err.code === "ENOENT")) {
                throw err;
            }
        }
        walk(resolve(repoRoot, "src", target), `src/${target}`);
    }

    return { tsFilesChecked, specsChecked };
}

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
        const reportDir = resolve(repoRoot, process.env.REPORT_DIR || ".work/adopt");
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
    });
}
