import { ALLOWED_ALPACA_HOSTS, UNSAFE_CONTROL_OR_BIDI } from "./constants.mjs";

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
    "module",
    "exports",
    "__dirname",
    "__filename",
    "DefaultConfig",
]);

const ALLOWED_MUTATION_ROOTS = new Set([
    "queryParameters",
    "headerParameters",
    "streamHeaders",
    "merged",
    "mergedItem",
]);

const SINGLE_ARG_CALLBACK_METHODS = new Set([
    "map",
    "filter",
    "every",
    "some",
    "forEach",
]);

const UNCONDITIONALLY_FORBIDDEN_IDENTS = new Set(["eval", "arguments", "with"]);

const FORBIDDEN_MEMBER_NAMES = new Set([
    "constructor",
    "__proto__",
    "basePath",
    "DefaultConfig",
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

const TAGGED_TEMPLATE_ALLOWED_PREV_KEYWORDS = new Set([
    "return",
    "throw",
    "case",
    "yield",
    "await",
    "typeof",
    "void",
    "delete",
    "in",
    "of",
    "instanceof",
    "else",
    "do",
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

const THREE_CHAR_PUNCTS = new Set([
    "...",
    "===",
    "!==",
    "??=",
    "||=",
    "&&=",
    "**=",
]);

const TWO_CHAR_PUNCTS = new Set([
    "==",
    "!=",
    "<=",
    ">=",
    "=>",
    "&&",
    "||",
    "??",
    "?.",
    "+=",
    "-=",
    "*=",
    "%=",
    "|=",
    "&=",
    "^=",
    "++",
    "--",
]);

/**
 * @typedef {{ type: "ident" | "string" | "number" | "punct" | "template_nosub" | "template_head" | "template_middle" | "template_tail"; value: string }} Token
 */

/**
 * Zero-dependency single-pass JS/TS tokenizer for Job 2's independent artifact
 * audit. Rejects `/` (regex literals / division) and `\` (Unicode escapes)
 * outside comments and string/template literals so parser-differential and
 * identifier-escape bypasses fail closed.
 *
 * @param {string} relPath
 * @param {string} source
 * @returns {Token[]}
 */
function tokenizeTypeScript(relPath, source) {
    /** @type {Token[]} */
    const tokens = [];
    /** @type {number[]} */
    const templateBraceStack = [];
    let i = 0;
    const len = source.length;

    /**
     * @param {number} escPos
     * @returns {string}
     */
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

    /**
     * @param {number} startAfterDelim
     * @param {boolean} isHead
     * @returns {number}
     */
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
        const ch = source[i] ?? "";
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
            templateBraceStack[templateBraceStack.length - 1] =
                (templateBraceStack[templateBraceStack.length - 1] ?? 0) + 1;
            tokens.push({ type: "punct", value: "{" });
            i += 1;
            continue;
        }
        if (ch === "}" && templateBraceStack.length > 0) {
            const depth =
                templateBraceStack[templateBraceStack.length - 1] ?? 0;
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
            while (end < len && /[A-Za-z0-9_$]/.test(source[end] ?? "")) {
                end += 1;
            }
            tokens.push({ type: "ident", value: source.slice(i, end) });
            i = end;
            continue;
        }
        if (/[0-9]/.test(ch)) {
            let end = i + 1;
            while (end < len && /[A-Za-z0-9_.]/.test(source[end] ?? "")) {
                end += 1;
            }
            tokens.push({ type: "number", value: source.slice(i, end) });
            i = end;
            continue;
        }
        const three = source.slice(i, i + 3);
        if (THREE_CHAR_PUNCTS.has(three)) {
            tokens.push({ type: "punct", value: three });
            i += 3;
            continue;
        }
        const two = source.slice(i, i + 2);
        if (TWO_CHAR_PUNCTS.has(two)) {
            tokens.push({ type: "punct", value: two });
            i += 2;
            continue;
        }
        tokens.push({ type: "punct", value: ch });
        i += 1;
    }

    return tokens;
}

/**
 * @param {Token | undefined} tok
 * @returns {boolean}
 */
function isStringLikeToken(tok) {
    return (
        tok?.type === "string" ||
        tok?.type === "template_nosub" ||
        tok?.type === "template_head" ||
        tok?.type === "template_middle" ||
        tok?.type === "template_tail"
    );
}

/**
 * @param {string} relPath
 * @param {Token | undefined} tok
 * @returns {void}
 */
function assertAllowedModuleToken(relPath, tok) {
    if (tok?.type !== "string" || !ALLOWED_GENERATED_MODULE.test(tok.value)) {
        throw new Error(
            `Security audit failed for ${relPath}: disallowed module specifier "${String(tok?.value ?? "")}".`,
        );
    }
}

/**
 * @param {string} relPath
 * @param {Token[]} tokens
 * @param {number} openBraceIdx
 * @returns {number}
 */
function skipBalancedBraceList(relPath, tokens, openBraceIdx) {
    if (tokens[openBraceIdx]?.value !== "{") {
        throw new Error(
            `Security audit failed for ${relPath}: malformed brace list in import/export.`,
        );
    }
    let j = openBraceIdx + 1;
    while (j < tokens.length && tokens[j]?.value !== "}") {
        if (tokens[j]?.value === "{" || tokens[j]?.value === ";") {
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

/**
 * @param {Token[]} tokens
 * @param {number} startIdx
 * @param {Set<string>} stopValues
 * @returns {number}
 */
function scanTypeSpanEnd(tokens, startIdx, stopValues) {
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    let angle = 0;
    let j = startIdx;
    while (j < tokens.length) {
        const v = tokens[j]?.value ?? "";
        if (
            paren === 0 &&
            brace === 0 &&
            bracket === 0 &&
            angle === 0 &&
            stopValues.has(v)
        ) {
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

/**
 * @param {Token[]} tokens
 * @param {number} openIdx
 * @param {string} openVal
 * @param {string} closeVal
 * @returns {number}
 */
function findMatchingToken(tokens, openIdx, openVal, closeVal) {
    let depth = 0;
    for (let j = openIdx; j < tokens.length; j += 1) {
        const tok = tokens[j];
        if (tok?.type === "punct") {
            if (tok.value === openVal) depth += 1;
            else if (tok.value === closeVal) {
                depth -= 1;
                if (depth === 0) return j;
            }
        }
    }
    return -1;
}

/**
 * @param {Set<number>} set
 * @param {number} from
 * @param {number} to
 * @returns {void}
 */
function markRange(set, from, to) {
    for (let k = from; k < to; k += 1) {
        set.add(k);
    }
}

/**
 * Validate that a slice of tokens represents a pure literal expression
 * (strings, numbers, booleans, null, arrays/objects of pure literals, unary
 * +/- on numbers, parentheses, and `as const` / type casts) with zero calls,
 * `new`, or dynamic lookups.
 *
 * @param {string} relPath
 * @param {Token[]} tokens
 * @param {number} startIdx
 * @param {number} endIdx
 * @param {string} contextLabel
 * @returns {void}
 */
function assertPureLiteralExprTokens(
    relPath,
    tokens,
    startIdx,
    endIdx,
    contextLabel,
) {
    if (startIdx >= endIdx) {
        throw new Error(
            `Security audit failed for ${relPath}: ${contextLabel} must have a pure literal initializer.`,
        );
    }

    /**
     * @param {number} idx
     * @param {number} limit
     * @returns {number}
     */
    const parseExpr = (idx, limit) => {
        if (idx >= limit) {
            throw new Error(
                `Security audit failed for ${relPath}: ${contextLabel} must have a pure literal initializer.`,
            );
        }
        let cur = idx;
        const tok = tokens[cur];
        if (!tok) {
            throw new Error(
                `Security audit failed for ${relPath}: ${contextLabel} must have a pure literal initializer.`,
            );
        }

        if (tok.type === "punct" && tok.value === "(") {
            const closeIdx = findMatchingToken(tokens, cur, "(", ")");
            if (closeIdx === -1 || closeIdx >= limit) {
                throw new Error(
                    `Security audit failed for ${relPath}: unbalanced "(" in ${contextLabel}.`,
                );
            }
            const innerNext = parseExpr(cur + 1, closeIdx);
            if (innerNext !== closeIdx) {
                throw new Error(
                    `Security audit failed for ${relPath}: non-literal expression in ${contextLabel}.`,
                );
            }
            cur = closeIdx + 1;
        } else if (
            tok.type === "string" ||
            tok.type === "template_nosub" ||
            tok.type === "number" ||
            (tok.type === "ident" &&
                (tok.value === "true" ||
                    tok.value === "false" ||
                    tok.value === "null"))
        ) {
            cur += 1;
        } else if (
            tok.type === "punct" &&
            (tok.value === "-" || tok.value === "+") &&
            tokens[cur + 1]?.type === "number"
        ) {
            cur += 2;
        } else if (tok.type === "punct" && tok.value === "[") {
            const closeIdx = findMatchingToken(tokens, cur, "[", "]");
            if (closeIdx === -1 || closeIdx >= limit) {
                throw new Error(
                    `Security audit failed for ${relPath}: unbalanced "[" in ${contextLabel}.`,
                );
            }
            let pos = cur + 1;
            while (pos < closeIdx) {
                if (tokens[pos]?.value === "...") {
                    throw new Error(
                        `Security audit failed for ${relPath}: spread element is forbidden in ${contextLabel}.`,
                    );
                }
                pos = parseExpr(pos, closeIdx);
                if (pos < closeIdx) {
                    if (tokens[pos]?.value !== ",") {
                        throw new Error(
                            `Security audit failed for ${relPath}: non-literal array element in ${contextLabel}.`,
                        );
                    }
                    pos += 1;
                }
            }
            cur = closeIdx + 1;
        } else if (tok.type === "punct" && tok.value === "{") {
            const closeIdx = findMatchingToken(tokens, cur, "{", "}");
            if (closeIdx === -1 || closeIdx >= limit) {
                throw new Error(
                    `Security audit failed for ${relPath}: unbalanced "{" in ${contextLabel}.`,
                );
            }
            let pos = cur + 1;
            while (pos < closeIdx) {
                const keyTok = tokens[pos];
                if (
                    !keyTok ||
                    (keyTok.type !== "ident" &&
                        keyTok.type !== "string" &&
                        keyTok.type !== "number") ||
                    tokens[pos + 1]?.value !== ":"
                ) {
                    throw new Error(
                        `Security audit failed for ${relPath}: non-literal object property in ${contextLabel}.`,
                    );
                }
                pos = parseExpr(pos + 2, closeIdx);
                if (pos < closeIdx) {
                    if (tokens[pos]?.value !== ",") {
                        throw new Error(
                            `Security audit failed for ${relPath}: unexpected token in ${contextLabel}.`,
                        );
                    }
                    pos += 1;
                }
            }
            cur = closeIdx + 1;
        } else {
            throw new Error(
                `Security audit failed for ${relPath}: non-literal initializer token "${tok.value}" in ${contextLabel}.`,
            );
        }

        // Allow trailing `as const` or `as <Type>` assertions.
        while (
            cur < limit &&
            tokens[cur]?.type === "ident" &&
            tokens[cur]?.value === "as"
        ) {
            cur = scanTypeSpanEnd(
                tokens,
                cur + 1,
                new Set([",", ")", "]", "}", ";", "as"]),
            );
        }
        return cur;
    };

    const endPos = parseExpr(startIdx, endIdx);
    if (endPos !== endIdx) {
        throw new Error(
            `Security audit failed for ${relPath}: trailing non-literal expression in ${contextLabel}.`,
        );
    }
}

/**
 * Enforce a strict top-level statement allowlist at `braceDepth === 0` so no
 * import-time side effects, non-literal top-level `const` initializers, or
 * class `static { ... }` blocks can slip past Job 2's zero-dep audit.
 *
 * @param {string} relPath
 * @param {Token[]} tokens
 * @returns {void}
 */
function auditTopLevelStatements(relPath, tokens) {
    let i = 0;

    while (i < tokens.length) {
        const tok = tokens[i];
        if (!tok) break;
        if (tok.type === "punct" && tok.value === ";") {
            i += 1;
            continue;
        }
        if (tok.type !== "ident") {
            throw new Error(
                `Security audit failed for ${relPath}: disallowed top-level statement starting with "${tok.value}".`,
            );
        }

        if (tok.value === "import") {
            let j = i + 1;
            if (tokens[j]?.type === "string") {
                if (tokens[j + 1]?.value !== ";") {
                    throw new Error(
                        `Security audit failed for ${relPath}: top-level import must be explicitly terminated with ";".`,
                    );
                }
                i = j + 2;
                continue;
            }
            if (
                tokens[j]?.type === "ident" &&
                tokens[j]?.value === "type" &&
                tokens[j + 1]?.value !== "from"
            ) {
                j += 1;
            }
            while (
                j < tokens.length &&
                !(tokens[j]?.type === "ident" && tokens[j]?.value === "from")
            ) {
                const cur = tokens[j];
                if (!cur) break;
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
                    `Security audit failed for ${relPath}: unsupported or malformed top-level import syntax near "${cur.value}".`,
                );
            }
            if (
                tokens[j]?.value !== "from" ||
                tokens[j + 1]?.type !== "string" ||
                tokens[j + 2]?.value !== ";"
            ) {
                throw new Error(
                    `Security audit failed for ${relPath}: top-level import must end with 'from "<specifier>";'.`,
                );
            }
            i = j + 3;
            continue;
        }

        let kwIdx = i;
        if (tok.value === "export") {
            const after = tokens[i + 1];
            if (!after) {
                throw new Error(
                    `Security audit failed for ${relPath}: truncated export statement.`,
                );
            }
            if (after.value === "*") {
                let j = i + 2;
                if (tokens[j]?.type === "ident" && tokens[j]?.value === "as") {
                    if (tokens[j + 1]?.type !== "ident") {
                        throw new Error(
                            `Security audit failed for ${relPath}: malformed top-level "export * as" clause.`,
                        );
                    }
                    j += 2;
                }
                if (
                    tokens[j]?.value !== "from" ||
                    tokens[j + 1]?.type !== "string" ||
                    tokens[j + 2]?.value !== ";"
                ) {
                    throw new Error(
                        `Security audit failed for ${relPath}: top-level "export *" must end with 'from "<specifier>";'.`,
                    );
                }
                i = j + 3;
                continue;
            }
            if (
                after.value === "{" ||
                (after.type === "ident" &&
                    after.value === "type" &&
                    tokens[i + 2]?.value === "{")
            ) {
                const braceIdx = after.value === "{" ? i + 1 : i + 2;
                const j = skipBalancedBraceList(relPath, tokens, braceIdx);
                if (tokens[j]?.type === "ident" && tokens[j]?.value === "from") {
                    if (
                        tokens[j + 1]?.type !== "string" ||
                        tokens[j + 2]?.value !== ";"
                    ) {
                        throw new Error(
                            `Security audit failed for ${relPath}: top-level re-export must end with 'from "<specifier>";'.`,
                        );
                    }
                    i = j + 3;
                    continue;
                }
                if (tokens[j]?.value !== ";") {
                    throw new Error(
                        `Security audit failed for ${relPath}: top-level named export must be terminated with ";".`,
                    );
                }
                i = j + 1;
                continue;
            }
            kwIdx = i + 1;
        }

        const kw = tokens[kwIdx];
        if (kw?.type !== "ident") {
            throw new Error(
                `Security audit failed for ${relPath}: disallowed top-level export form "${String(kw?.value ?? "")}".`,
            );
        }

        if (kw.value === "interface") {
            let j = kwIdx + 1;
            while (j < tokens.length && tokens[j]?.value !== "{") j += 1;
            const closeIdx =
                j < tokens.length ? findMatchingToken(tokens, j, "{", "}") : -1;
            if (closeIdx === -1) {
                throw new Error(
                    `Security audit failed for ${relPath}: unclosed top-level interface declaration.`,
                );
            }
            i = closeIdx + 1;
            continue;
        }

        if (kw.value === "type") {
            const endIdx = scanTypeSpanEnd(tokens, kwIdx + 1, new Set([";"]));
            i = endIdx + 1;
            continue;
        }

        if (kw.value === "enum") {
            const nameTok = tokens[kwIdx + 1];
            const openBrace = kwIdx + 2;
            if (
                nameTok?.type !== "ident" ||
                tokens[openBrace]?.value !== "{"
            ) {
                throw new Error(
                    `Security audit failed for ${relPath}: malformed top-level enum declaration.`,
                );
            }
            const closeIdx = findMatchingToken(tokens, openBrace, "{", "}");
            if (closeIdx === -1) {
                throw new Error(
                    `Security audit failed for ${relPath}: unclosed top-level enum declaration.`,
                );
            }
            // Validate every enum member initializer is a pure literal.
            let pos = openBrace + 1;
            while (pos < closeIdx) {
                if (tokens[pos]?.value === ",") {
                    pos += 1;
                    continue;
                }
                pos += 1; // member name
                if (tokens[pos]?.value === "=") {
                    let endMember = pos + 1;
                    let dp = 0;
                    let db = 0;
                    let dbr = 0;
                    while (endMember < closeIdx) {
                        const v = tokens[endMember]?.value;
                        if (dp === 0 && db === 0 && dbr === 0 && v === ",") {
                            break;
                        }
                        if (v === "(") dp += 1;
                        else if (v === ")") dp = Math.max(0, dp - 1);
                        else if (v === "{") db += 1;
                        else if (v === "}") db = Math.max(0, db - 1);
                        else if (v === "[") dbr += 1;
                        else if (v === "]") dbr = Math.max(0, dbr - 1);
                        endMember += 1;
                    }
                    assertPureLiteralExprTokens(
                        relPath,
                        tokens,
                        pos + 1,
                        endMember,
                        `enum ${nameTok.value} member`,
                    );
                    pos = endMember;
                }
            }
            i = closeIdx + 1;
            continue;
        }

        if (kw.value === "const") {
            const nameTok = tokens[kwIdx + 1];
            if (nameTok?.type !== "ident") {
                throw new Error(
                    `Security audit failed for ${relPath}: malformed top-level const declaration.`,
                );
            }
            let eqIdx = kwIdx + 2;
            if (tokens[eqIdx]?.value === ":") {
                eqIdx = scanTypeSpanEnd(tokens, eqIdx + 1, new Set(["=", ";"]));
            }
            if (tokens[eqIdx]?.value !== "=") {
                throw new Error(
                    `Security audit failed for ${relPath}: top-level const "${nameTok.value}" must have a pure literal initializer.`,
                );
            }
            let semiIdx = eqIdx + 1;
            let dp = 0;
            let db = 0;
            let dbr = 0;
            while (semiIdx < tokens.length) {
                const v = tokens[semiIdx]?.value;
                if (dp === 0 && db === 0 && dbr === 0 && v === ";") break;
                if (v === "(") dp += 1;
                else if (v === ")") dp = Math.max(0, dp - 1);
                else if (v === "{") db += 1;
                else if (v === "}") db = Math.max(0, db - 1);
                else if (v === "[") dbr += 1;
                else if (v === "]") dbr = Math.max(0, dbr - 1);
                semiIdx += 1;
            }
            assertPureLiteralExprTokens(
                relPath,
                tokens,
                eqIdx + 1,
                semiIdx,
                `top-level const "${nameTok.value}"`,
            );
            i = semiIdx + 1;
            continue;
        }

        if (
            kw.value === "function" ||
            (kw.value === "async" && tokens[kwIdx + 1]?.value === "function")
        ) {
            let j = kwIdx + (kw.value === "async" ? 2 : 1);
            if (tokens[j]?.type === "ident") j += 1;
            if (tokens[j]?.value === "<") {
                j = scanTypeSpanEnd(tokens, j + 1, new Set(["("]));
            }
            if (tokens[j]?.value !== "(") {
                throw new Error(
                    `Security audit failed for ${relPath}: malformed top-level function declaration.`,
                );
            }
            const closeParen = findMatchingToken(tokens, j, "(", ")");
            if (closeParen === -1) {
                throw new Error(
                    `Security audit failed for ${relPath}: unclosed function parameter list.`,
                );
            }
            let bodyIdx = closeParen + 1;
            if (tokens[bodyIdx]?.value === ":") {
                bodyIdx = scanTypeSpanEnd(
                    tokens,
                    bodyIdx + 1,
                    new Set(["{", ";"]),
                );
            }
            if (tokens[bodyIdx]?.value === "{") {
                const closeBody = findMatchingToken(tokens, bodyIdx, "{", "}");
                if (closeBody === -1) {
                    throw new Error(
                        `Security audit failed for ${relPath}: unclosed top-level function body.`,
                    );
                }
                i = closeBody + 1;
                continue;
            }
            if (tokens[bodyIdx]?.value === ";") {
                i = bodyIdx + 1;
                continue;
            }
            throw new Error(
                `Security audit failed for ${relPath}: malformed top-level function body.`,
            );
        }

        if (kw.value === "class") {
            const nameTok = tokens[kwIdx + 1];
            let j = kwIdx + 2;
            let openBrace = -1;
            while (j < tokens.length) {
                if (tokens[j]?.value === "{") {
                    openBrace = j;
                    break;
                }
                j += 1;
            }
            if (openBrace === -1) {
                throw new Error(
                    `Security audit failed for ${relPath}: unclosed top-level class declaration.`,
                );
            }
            // Enforce extends runtime.BaseAPI or extends BaseAPI.
            let hasValidBase = false;
            for (let k = kwIdx + 2; k < openBrace; k += 1) {
                if (
                    tokens[k]?.type === "ident" &&
                    tokens[k]?.value === "extends"
                ) {
                    const isRuntimeBase =
                        tokens[k + 1]?.type === "ident" &&
                        tokens[k + 1]?.value === "runtime" &&
                        tokens[k + 2]?.value === "." &&
                        tokens[k + 3]?.type === "ident" &&
                        tokens[k + 3]?.value === "BaseAPI";
                    const isDirectBase =
                        tokens[k + 1]?.type === "ident" &&
                        tokens[k + 1]?.value === "BaseAPI";
                    if (isRuntimeBase || isDirectBase) {
                        hasValidBase = true;
                        break;
                    }
                }
            }
            if (!hasValidBase) {
                throw new Error(
                    `Security audit failed for ${relPath}: generated class ${String(nameTok?.value ?? "(anonymous)")} must extend runtime.BaseAPI.`,
                );
            }
            const closeClass = findMatchingToken(tokens, openBrace, "{", "}");
            if (closeClass === -1) {
                throw new Error(
                    `Security audit failed for ${relPath}: unclosed class body.`,
                );
            }
            // Inspect class body members at depth 1 (reject static {} blocks and non-literal property initializers).
            let pos = openBrace + 1;
            while (pos < closeClass) {
                const mTok = tokens[pos];
                if (!mTok) break;
                if (mTok.value === ";") {
                    pos += 1;
                    continue;
                }
                if (
                    mTok.type === "ident" &&
                    mTok.value === "static" &&
                    tokens[pos + 1]?.value === "{"
                ) {
                    throw new Error(
                        `Security audit failed for ${relPath}: class static initializer block is forbidden.`,
                    );
                }
                // Walk modifiers (public/private/protected/readonly/static/async/override/get/set).
                while (
                    pos < closeClass &&
                    tokens[pos]?.type === "ident" &&
                    (tokens[pos]?.value === "public" ||
                        tokens[pos]?.value === "private" ||
                        tokens[pos]?.value === "protected" ||
                        tokens[pos]?.value === "readonly" ||
                        tokens[pos]?.value === "static" ||
                        tokens[pos]?.value === "async" ||
                        tokens[pos]?.value === "override" ||
                        tokens[pos]?.value === "get" ||
                        tokens[pos]?.value === "set")
                ) {
                    if (
                        tokens[pos]?.value === "static" &&
                        tokens[pos + 1]?.value === "{"
                    ) {
                        throw new Error(
                            `Security audit failed for ${relPath}: class static initializer block is forbidden.`,
                        );
                    }
                    pos += 1;
                }
                // Member name (ident or string).
                const memberNameTok = tokens[pos];
                if (
                    !memberNameTok ||
                    (memberNameTok.type !== "ident" &&
                        memberNameTok.type !== "string")
                ) {
                    throw new Error(
                        `Security audit failed for ${relPath}: unsupported class member starting with "${String(memberNameTok?.value ?? "")}".`,
                    );
                }
                pos += 1;
                if (tokens[pos]?.value === "?" || tokens[pos]?.value === "!") {
                    pos += 1;
                }
                if (tokens[pos]?.value === "<") {
                    pos = scanTypeSpanEnd(tokens, pos + 1, new Set(["("]));
                }
                if (tokens[pos]?.value === "(") {
                    // Method or constructor.
                    const closeP = findMatchingToken(tokens, pos, "(", ")");
                    if (closeP === -1 || closeP >= closeClass) {
                        throw new Error(
                            `Security audit failed for ${relPath}: unclosed class method parameter list.`,
                        );
                    }
                    pos = closeP + 1;
                    if (tokens[pos]?.value === ":") {
                        pos = scanTypeSpanEnd(
                            tokens,
                            pos + 1,
                            new Set(["{", ";"]),
                        );
                    }
                    if (tokens[pos]?.value === "{") {
                        const closeM = findMatchingToken(tokens, pos, "{", "}");
                        if (closeM === -1 || closeM >= closeClass) {
                            throw new Error(
                                `Security audit failed for ${relPath}: unclosed class method body.`,
                            );
                        }
                        pos = closeM + 1;
                    } else if (tokens[pos]?.value === ";") {
                        pos += 1;
                    }
                    continue;
                }
                // Property declaration.
                if (tokens[pos]?.value === ":") {
                    pos = scanTypeSpanEnd(
                        tokens,
                        pos + 1,
                        new Set(["=", ";"]),
                    );
                }
                if (tokens[pos]?.value === "=") {
                    let semiIdx = pos + 1;
                    let dp = 0;
                    let db = 0;
                    let dbr = 0;
                    while (semiIdx < closeClass) {
                        const v = tokens[semiIdx]?.value;
                        if (dp === 0 && db === 0 && dbr === 0 && v === ";") {
                            break;
                        }
                        if (v === "(") dp += 1;
                        else if (v === ")") dp = Math.max(0, dp - 1);
                        else if (v === "{") db += 1;
                        else if (v === "}") db = Math.max(0, db - 1);
                        else if (v === "[") dbr += 1;
                        else if (v === "]") dbr = Math.max(0, dbr - 1);
                        semiIdx += 1;
                    }
                    assertPureLiteralExprTokens(
                        relPath,
                        tokens,
                        pos + 1,
                        semiIdx,
                        `class property "${memberNameTok.value}"`,
                    );
                    pos = semiIdx + 1;
                } else if (tokens[pos]?.value === ";") {
                    pos += 1;
                } else {
                    throw new Error(
                        `Security audit failed for ${relPath}: unexpected class property syntax near "${String(tokens[pos]?.value ?? "")}".`,
                    );
                }
            }
            i = closeClass + 1;
            continue;
        }

        throw new Error(
            `Security audit failed for ${relPath}: disallowed top-level statement "${kw.value}".`,
        );
    }
}

/**
 * @param {Token[]} tokens
 * @param {number} openParenIdx
 * @param {number} closeParenIdx
 * @param {Set<number>} typeOnlyTokenIndices
 * @returns {Array<{ index: number; name: string; paramIndex: number }>}
 */
function collectParamListMetadata(
    tokens,
    openParenIdx,
    closeParenIdx,
    typeOnlyTokenIndices,
) {
    /** @type {Array<{ index: number; name: string; paramIndex: number }>} */
    const paramBindings = [];
    let nestedParen = 0;
    let nestedBrace = 0;
    let nestedBracket = 0;
    let nestedAngle = 0;
    let j = openParenIdx + 1;
    let paramIndex = 0;

    while (j < closeParenIdx) {
        const tok = tokens[j];
        if (!tok) break;
        if (tok.value === "(") nestedParen += 1;
        else if (tok.value === ")") nestedParen = Math.max(0, nestedParen - 1);
        else if (tok.value === "{") nestedBrace += 1;
        else if (tok.value === "}") nestedBrace = Math.max(0, nestedBrace - 1);
        else if (tok.value === "[") nestedBracket += 1;
        else if (tok.value === "]") {
            nestedBracket = Math.max(0, nestedBracket - 1);
        } else if (tok.value === "<") nestedAngle += 1;
        else if (tok.value === ">") nestedAngle = Math.max(0, nestedAngle - 1);

        if (
            nestedParen === 0 &&
            nestedBrace === 0 &&
            nestedBracket === 0 &&
            nestedAngle === 0
        ) {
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
                markRange(
                    typeOnlyTokenIndices,
                    j + 1,
                    Math.min(typeEnd, closeParenIdx),
                );
                j = Math.min(typeEnd, closeParenIdx);
                continue;
            }
            if (tok.value === "=") {
                let k = j + 1;
                let dp = 0;
                let db = 0;
                let dbr = 0;
                while (k < closeParenIdx) {
                    const v = tokens[k]?.value;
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
            const nextVal = tokens[j + 1]?.value;
            if (nextVal !== ":") {
                paramBindings.push({ index: j, name: tok.value, paramIndex });
            }
        }
        j += 1;
    }
    return paramBindings;
}

/**
 * @param {Token[]} tokens
 */
function scanLexicalDeclarations(tokens) {
    /** @type {Set<string>} */
    const callees = new Set();
    /** @type {Set<string>} */
    const accessTokenConsts = new Set();
    /** @type {Set<string>} */
    const topLevelConstObjects = new Set();
    /** @type {Set<string>} */
    const classMethods = new Set();
    /** @type {Set<number>} */
    const typeOnlyTokenIndices = new Set();
    /** @type {Array<{ index: number; name: string; paramIndex: number; isMapSecondArg: boolean }>} */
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
        if (!tok) break;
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
        if (
            tok.type !== "ident" ||
            prev?.value === "." ||
            prev?.value === "?."
        ) {
            continue;
        }

        // Top-level `interface Foo [extends ...] { ... }`: entire declaration is type-only.
        if (
            braceDepth === 0 &&
            tok.value === "interface" &&
            tokens[i + 1]?.type === "ident"
        ) {
            let j = i + 2;
            while (j < tokens.length && tokens[j]?.value !== "{") j += 1;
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
        if (
            braceDepth === 0 &&
            tok.value === "class" &&
            tokens[i + 1]?.type === "ident"
        ) {
            let j = i + 2;
            while (j < tokens.length && tokens[j]?.value !== "{") j += 1;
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

        if (
            braceDepth === 0 &&
            tok.value === "function" &&
            tokens[i + 1]?.type === "ident"
        ) {
            callees.add(tokens[i + 1]?.value ?? "");
            const openParen =
                tokens[i + 2]?.value === "<"
                    ? scanTypeSpanEnd(tokens, i + 3, new Set(["("]))
                    : i + 2;
            if (tokens[i + 2]?.value === "<" && openParen > i + 2) {
                markRange(typeOnlyTokenIndices, i + 2, openParen);
            }
            if (tokens[openParen]?.value === "(") {
                const closeParen = findMatchingToken(
                    tokens,
                    openParen,
                    "(",
                    ")",
                );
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
            topLevelConstObjects.add(tokens[i + 1]?.value ?? "");
            continue;
        }
        if (
            braceDepth === 0 &&
            tok.value === "const" &&
            tokens[i + 1]?.type === "ident" &&
            tokens[i + 2]?.value === "=" &&
            tokens[i + 3]?.value === "{"
        ) {
            topLevelConstObjects.add(tokens[i + 1]?.value ?? "");
            continue;
        }

        // Variable type annotations `const/let/var x: Type = ...;`
        if (
            (tok.value === "const" ||
                tok.value === "let" ||
                tok.value === "var") &&
            tokens[i + 1]?.type === "ident" &&
            tokens[i + 2]?.value === ":"
        ) {
            const typeEnd = scanTypeSpanEnd(
                tokens,
                i + 3,
                new Set(["=", ";", "in", "of"]),
            );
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
            accessTokenConsts.add(tokens[i + 1]?.value ?? "");
            continue;
        }

        if (
            tok.value === "const" &&
            (tokens[i + 1]?.value === "merged" ||
                tokens[i + 1]?.value === "mergedItem") &&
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
                tokens[j]?.value === "type" &&
                tokens[j + 1]?.value !== "from"
            ) {
                let k = j + 1;
                while (
                    k < tokens.length &&
                    !(tokens[k]?.type === "ident" && tokens[k]?.value === "from")
                ) {
                    k += 1;
                }
                markRange(typeOnlyTokenIndices, j + 1, k);
                continue;
            }
            while (
                j < tokens.length &&
                !(tokens[j]?.type === "ident" && tokens[j]?.value === "from")
            ) {
                if (tokens[j]?.value === "{") {
                    j += 1;
                    while (j < tokens.length && tokens[j]?.value !== "}") {
                        if (
                            tokens[j]?.type === "ident" &&
                            tokens[j]?.value === "type" &&
                            tokens[j + 1]?.type === "ident" &&
                            tokens[j + 1]?.value !== "as"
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
                        if (tokens[j]?.type === "ident") {
                            let localName = tokens[j]?.value ?? "";
                            if (
                                tokens[j + 1]?.type === "ident" &&
                                tokens[j + 1]?.value === "as" &&
                                tokens[j + 2]?.type === "ident"
                            ) {
                                localName = tokens[j + 2]?.value ?? "";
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

        if (
            tok.value === "export" &&
            tokens[i + 1]?.value === "type" &&
            tokens[i + 2]?.value === "{"
        ) {
            const closeIdx = findMatchingToken(tokens, i + 2, "{", "}");
            if (closeIdx !== -1) {
                markRange(typeOnlyTokenIndices, i + 3, closeIdx);
            }
        }
    }

    // Second lightweight pass: detect arrow-function parameter lists `(...) =>` and single-param `ident =>`,
    // plus `catch (ident)`.
    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (!tok) break;
        if (tok.value === "=>") {
            const prevTok = tokens[i - 1];
            if (prevTok?.type === "ident") {
                paramBindingSites.push({
                    index: i - 1,
                    name: prevTok.value,
                    paramIndex: 0,
                    isMapSecondArg: false,
                });
                continue;
            }
            let closeParen = i - 1;
            if (tokens[closeParen]?.value !== ")") {
                let dp = 0;
                let db = 0;
                let dbr = 0;
                let da = 0;
                let k = i - 1;
                let colonIdx = -1;
                while (k >= 0) {
                    const v = tokens[k]?.value ?? "";
                    if (v === ")") dp += 1;
                    else if (v === "(") dp = Math.max(0, dp - 1);
                    else if (v === "}") db += 1;
                    else if (v === "{") db = Math.max(0, db - 1);
                    else if (v === "]") dbr += 1;
                    else if (v === "[") dbr = Math.max(0, dbr - 1);
                    else if (v === ">") da += 1;
                    else if (v === "<") da = Math.max(0, da - 1);
                    else if (
                        dp === 0 &&
                        db === 0 &&
                        dbr === 0 &&
                        da === 0 &&
                        v === ":"
                    ) {
                        if (tokens[k - 1]?.value === ")") {
                            colonIdx = k;
                            break;
                        }
                    }
                    if (
                        dp === 0 &&
                        db === 0 &&
                        dbr === 0 &&
                        da === 0 &&
                        (v === ";" || v === "{")
                    ) {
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
                let depth = 0;
                let openParen = -1;
                for (let k = closeParen; k >= 0; k -= 1) {
                    if (tokens[k]?.value === ")") depth += 1;
                    else if (tokens[k]?.value === "(") {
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
                        tokens[openParen - 2]?.value === "map" &&
                        tokens[openParen - 3]?.value === ".";
                    const params = collectParamListMetadata(
                        tokens,
                        openParen,
                        closeParen,
                        typeOnlyTokenIndices,
                    );
                    for (const p of params) {
                        const isMapSecondArg =
                            isMapCallback && p.paramIndex === 1;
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
                name: tokens[i + 2]?.value ?? "",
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

/**
 * @param {string} relPath
 * @param {Token[]} tokens
 * @param {number} openIdx
 * @returns {number}
 */
function findMatchingSquareBracket(relPath, tokens, openIdx) {
    let depth = 0;
    for (let j = openIdx; j < tokens.length; j += 1) {
        const tok = tokens[j];
        if (tok?.type === "punct") {
            if (tok.value === "[") depth += 1;
            else if (tok.value === "]") {
                depth -= 1;
                if (depth === 0) return j;
            }
        }
    }
    throw new Error(
        `Security audit failed for ${relPath}: unbalanced "[" bracket.`,
    );
}

/**
 * @param {Token[]} tokens
 * @param {number} memberIdx
 * @returns {boolean}
 */
function isObjectPrototypeHasOwnPropertyCall(tokens, memberIdx) {
    return (
        tokens[memberIdx]?.value === "call" &&
        tokens[memberIdx - 1]?.value === "." &&
        tokens[memberIdx - 2]?.type === "ident" &&
        tokens[memberIdx - 2]?.value === "hasOwnProperty" &&
        tokens[memberIdx - 3]?.value === "." &&
        tokens[memberIdx - 4]?.type === "ident" &&
        tokens[memberIdx - 4]?.value === "prototype" &&
        tokens[memberIdx - 5]?.value === "." &&
        tokens[memberIdx - 6]?.type === "ident" &&
        tokens[memberIdx - 6]?.value === "Object"
    );
}

/**
 * @param {Token[]} tokens
 * @param {number} memberIdx
 * @returns {boolean}
 */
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
        tokens[memberIdx - 4]?.value === "runtime"
    ) {
        return true;
    }
    if (
        (name === "apiKey" || name === "accessToken") &&
        recv?.type === "ident" &&
        recv.value === "configuration" &&
        tokens[memberIdx - 3]?.value === "." &&
        tokens[memberIdx - 4]?.type === "ident" &&
        tokens[memberIdx - 4]?.value === "this"
    ) {
        return true;
    }
    return false;
}

/**
 * @param {Token[]} tokens
 * @param {number} memberIdx
 * @returns {boolean}
 */
function isNewRuntimeCtorAt(tokens, memberIdx) {
    const prev = tokens[memberIdx - 1];
    const isMemberAccess = prev?.value === "." || prev?.value === "?.";
    return (
        isMemberAccess &&
        tokens[memberIdx - 2]?.type === "ident" &&
        tokens[memberIdx - 2]?.value === "runtime" &&
        tokens[memberIdx - 3]?.type === "ident" &&
        tokens[memberIdx - 3]?.value === "new"
    );
}

/**
 * Enforce end-to-end request-path custody on `this.request(...)` and
 * `this.requestSse(...)`: first argument must be an inline object literal with
 * no top-level spreads and an exact `path: urlPath` property.
 *
 * @param {string} relPath
 * @param {Token[]} tokens
 * @param {number} openParenIdx
 * @param {string} methodName
 * @returns {void}
 */
function auditThisRequestOptions(relPath, tokens, openParenIdx, methodName) {
    const objOpen = openParenIdx + 1;
    if (tokens[objOpen]?.value !== "{") {
        throw new Error(
            `Security audit failed for ${relPath}: this.${methodName}() first argument must be an inline object literal.`,
        );
    }
    const objClose = findMatchingToken(tokens, objOpen, "{", "}");
    if (objClose === -1) {
        throw new Error(
            `Security audit failed for ${relPath}: unclosed options object in this.${methodName}().`,
        );
    }

    let pathCount = 0;
    let pos = objOpen + 1;
    let dp = 0;
    let db = 0;
    let dbr = 0;

    while (pos < objClose) {
        const cur = tokens[pos];
        if (!cur) break;
        if (dp === 0 && db === 0 && dbr === 0) {
            if (cur.value === "...") {
                throw new Error(
                    `Security audit failed for ${relPath}: spread property is forbidden in this.${methodName}() options.`,
                );
            }
            if (
                (cur.type === "ident" || cur.type === "string") &&
                cur.value === "path" &&
                tokens[pos + 1]?.value === ":"
            ) {
                pathCount += 1;
                const valTok = tokens[pos + 2];
                const afterVal = tokens[pos + 3];
                if (
                    valTok?.type !== "ident" ||
                    valTok.value !== "urlPath" ||
                    (afterVal?.value !== "," && afterVal?.value !== "}")
                ) {
                    throw new Error(
                        `Security audit failed for ${relPath}: this.${methodName}() "path" property must be the exact identifier "urlPath".`,
                    );
                }
            }
        }
        if (cur.value === "(") dp += 1;
        else if (cur.value === ")") dp = Math.max(0, dp - 1);
        else if (cur.value === "{") db += 1;
        else if (cur.value === "}") db = Math.max(0, db - 1);
        else if (cur.value === "[") dbr += 1;
        else if (cur.value === "]") dbr = Math.max(0, dbr - 1);
        pos += 1;
    }

    if (pathCount !== 1) {
        throw new Error(
            `Security audit failed for ${relPath}: this.${methodName}() options must define exactly one "path: urlPath" property.`,
        );
    }
}

/**
 * Validate `urlPath = urlPath.replace(<placeholder>, encodeURIComponent(...));`.
 *
 * @param {string} relPath
 * @param {Token[]} tokens
 * @param {number} urlPathIdx
 * @returns {void}
 */
function auditUrlPathReassignment(relPath, tokens, urlPathIdx) {
    const rhs = tokens[urlPathIdx + 2];
    if (
        !(
            rhs?.type === "ident" &&
            rhs.value === "urlPath" &&
            tokens[urlPathIdx + 3]?.value === "." &&
            tokens[urlPathIdx + 4]?.type === "ident" &&
            tokens[urlPathIdx + 4]?.value === "replace" &&
            tokens[urlPathIdx + 5]?.value === "("
        )
    ) {
        throw new Error(
            `Security audit failed for ${relPath}: unsafe urlPath reassignment (only urlPath.replace(..., encodeURIComponent(...)) is allowed).`,
        );
    }
    const openParen = urlPathIdx + 5;
    const closeParen = findMatchingToken(tokens, openParen, "(", ")");
    if (closeParen === -1 || tokens[closeParen + 1]?.value !== ";") {
        throw new Error(
            `Security audit failed for ${relPath}: unsafe urlPath.replace() statement.`,
        );
    }
    // Locate top-level comma separating the 2 arguments of `.replace(placeholder, replacement)`.
    let commaIdx = -1;
    let dp = 0;
    let db = 0;
    let dbr = 0;
    for (let k = openParen + 1; k < closeParen; k += 1) {
        const v = tokens[k]?.value;
        if (dp === 0 && db === 0 && dbr === 0 && v === ",") {
            if (commaIdx !== -1) {
                throw new Error(
                    `Security audit failed for ${relPath}: urlPath.replace() must take exactly 2 arguments.`,
                );
            }
            commaIdx = k;
        } else if (v === "(") dp += 1;
        else if (v === ")") dp = Math.max(0, dp - 1);
        else if (v === "{") db += 1;
        else if (v === "}") db = Math.max(0, db - 1);
        else if (v === "[") dbr += 1;
        else if (v === "]") dbr = Math.max(0, dbr - 1);
    }
    if (commaIdx === -1) {
        throw new Error(
            `Security audit failed for ${relPath}: urlPath.replace() must take exactly 2 arguments.`,
        );
    }
    const arg2Start = commaIdx + 1;
    const arg2Tok = tokens[arg2Start];
    if (
        arg2Tok?.type !== "ident" ||
        arg2Tok.value !== "encodeURIComponent" ||
        tokens[arg2Start + 1]?.value !== "("
    ) {
        throw new Error(
            `Security audit failed for ${relPath}: urlPath.replace() replacement must be wrapped in encodeURIComponent(...).`,
        );
    }
    const encClose = findMatchingToken(tokens, arg2Start + 1, "(", ")");
    if (encClose !== closeParen - 1) {
        throw new Error(
            `Security audit failed for ${relPath}: urlPath.replace() replacement must be a single encodeURIComponent(...) call.`,
        );
    }
}

/**
 * Split the top-level comma-separated argument ranges of a call starting at `openParenIdx`.
 *
 * @param {string} relPath
 * @param {Token[]} tokens
 * @param {number} openParenIdx
 * @returns {Array<{ start: number; end: number }>}
 */
function splitCallArguments(relPath, tokens, openParenIdx) {
    const closeParenIdx = findMatchingToken(tokens, openParenIdx, "(", ")");
    if (closeParenIdx === -1) {
        throw new Error(
            `Security audit failed for ${relPath}: unclosed call argument list.`,
        );
    }
    /** @type {Array<{ start: number; end: number }>} */
    const args = [];
    let start = openParenIdx + 1;
    let dp = 0;
    let db = 0;
    let dbr = 0;
    for (let k = openParenIdx + 1; k < closeParenIdx; k += 1) {
        const v = tokens[k]?.value;
        if (dp === 0 && db === 0 && dbr === 0 && v === "...") {
            throw new Error(
                `Security audit failed for ${relPath}: spread argument is forbidden in call expression.`,
            );
        }
        if (dp === 0 && db === 0 && dbr === 0 && v === ",") {
            if (k > start) args.push({ start, end: k });
            start = k + 1;
            continue;
        }
        if (v === "(") dp += 1;
        else if (v === ")") dp = Math.max(0, dp - 1);
        else if (v === "{") db += 1;
        else if (v === "}") db = Math.max(0, db - 1);
        else if (v === "[") dbr += 1;
        else if (v === "]") dbr = Math.max(0, dbr - 1);
    }
    if (closeParenIdx > start) {
        args.push({ start, end: closeParenIdx });
    }
    return args;
}

/**
 * Strip matching outer parentheses around a token range `[start, end)`.
 *
 * @param {Token[]} tokens
 * @param {number} start
 * @param {number} end
 * @returns {{ start: number; end: number }}
 */
function unwrapParenRange(tokens, start, end) {
    let s = start;
    let e = end;
    while (
        s < e &&
        tokens[s]?.value === "(" &&
        findMatchingToken(tokens, s, "(", ")") === e - 1
    ) {
        s += 1;
        e -= 1;
    }
    return { start: s, end: e };
}

/**
 * Verify a higher-order callback argument range is either an inline arrow
 * function or a non-shadowed top-level/imported callee identifier.
 *
 * @param {string} relPath
 * @param {Token[]} tokens
 * @param {{ start: number; end: number }} range
 * @param {ReadonlySet<string>} declaredOrImportedCallees
 * @param {string} callLabel
 * @returns {void}
 */
function assertAllowedCallbackArgRange(
    relPath,
    tokens,
    range,
    declaredOrImportedCallees,
    callLabel,
) {
    const { start, end } = unwrapParenRange(tokens, range.start, range.end);
    if (start >= end) {
        throw new Error(
            `Security audit failed for ${relPath}: empty callback argument in ${callLabel}.`,
        );
    }
    // Reject comma-operator or spread expressions hidden inside parenthesized callbacks (e.g. `((x => x, fn))`).
    let dp = 0;
    let db = 0;
    let dbr = 0;
    for (let k = start; k < end; k += 1) {
        const v = tokens[k]?.value;
        if (dp === 0 && db === 0 && dbr === 0 && (v === "," || v === "...")) {
            throw new Error(
                `Security audit failed for ${relPath}: "${v}" operator is forbidden in callback argument of ${callLabel}.`,
            );
        }
        if (v === "(") dp += 1;
        else if (v === ")") dp = Math.max(0, dp - 1);
        else if (v === "{") db += 1;
        else if (v === "}") db = Math.max(0, db - 1);
        else if (v === "[") dbr += 1;
        else if (v === "]") dbr = Math.max(0, dbr - 1);
    }
    if (end === start + 1) {
        const only = tokens[start];
        if (
            only?.type === "ident" &&
            !FORBIDDEN_LEXICAL_GLOBALS.has(only.value) &&
            !UNCONDITIONALLY_FORBIDDEN_IDENTS.has(only.value) &&
            declaredOrImportedCallees.has(only.value)
        ) {
            return;
        }
        throw new Error(
            `Security audit failed for ${relPath}: disallowed callback argument "${String(only?.value ?? "")}" in ${callLabel}.`,
        );
    }
    // Check for an inline arrow function: `[async] (<params>) [: <ret>] => ...` or `[async] <ident> => ...`.
    let pos = start;
    if (tokens[pos]?.type === "ident" && tokens[pos]?.value === "async") {
        pos += 1;
    }
    let arrowPos = -1;
    if (tokens[pos]?.type === "ident" && tokens[pos + 1]?.value === "=>") {
        arrowPos = pos + 1;
    } else if (tokens[pos]?.value === "(") {
        const closeParams = findMatchingToken(tokens, pos, "(", ")");
        if (closeParams !== -1 && closeParams < end) {
            let candidateArrow = closeParams + 1;
            if (tokens[candidateArrow]?.value === ":") {
                candidateArrow = scanTypeSpanEnd(
                    tokens,
                    candidateArrow + 1,
                    new Set(["=>"]),
                );
            }
            if (candidateArrow < end && tokens[candidateArrow]?.value === "=>") {
                arrowPos = candidateArrow;
            }
        }
    }
    if (arrowPos !== -1 && arrowPos + 1 < end) {
        if (tokens[arrowPos + 1]?.value === "{") {
            const closeBody = findMatchingToken(tokens, arrowPos + 1, "{", "}");
            if (closeBody === end - 1) {
                return;
            }
        } else {
            return;
        }
    }
    throw new Error(
        `Security audit failed for ${relPath}: callback argument in ${callLabel} must be an inline arrow function or top-level/imported converter identifier.`,
    );
}

/**
 * Validate `.openapi-generator/FILES` manifests.
 *
 * @param {string} relPath
 * @param {string} text
 * @returns {void}
 */
export function validateGeneratorManifest(relPath, text) {
    if (UNSAFE_CONTROL_OR_BIDI.test(text)) {
        throw new Error(
            `Manifest ${relPath} contains disallowed control/BiDi chars.`,
        );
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

/**
 * Independent zero-dependency lexical audit for generated `.ts` files in Job 2.
 *
 * @param {string} relPath
 * @param {string} source
 * @returns {void}
 */
export function lexicalAuditTypeScript(relPath, source) {
    const isModelFile = relPath.replaceAll("\\", "/").includes("/models/");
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
            boundName === "urlPath" ||
            ALLOWED_MUTATION_ROOTS.has(boundName) ||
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

    /**
     * Validate a member call at `memberIdx` (preceded by `.` or `?.`).
     *
     * @param {number} memberIdx
     * @returns {void}
     */
    const assertAllowedMemberCallAt = (memberIdx) => {
        const memberTok = tokens[memberIdx];
        if (!memberTok) return;
        if (isNewRuntimeCtorAt(tokens, memberIdx)) {
            return;
        }
        const isThisMethodCall =
            tokens[memberIdx - 2]?.type === "ident" &&
            tokens[memberIdx - 2]?.value === "this" &&
            tokens[memberIdx - 3]?.value !== "." &&
            tokens[memberIdx - 3]?.value !== "?." &&
            (ALLOWED_THIS_BASE_METHODS.has(memberTok.value) ||
                classMethods.has(memberTok.value));
        const isAllowedMemberCall =
            isThisMethodCall ||
            ALLOWED_INSTANCE_MEMBER_CALLEES.has(memberTok.value) ||
            isAllowedStaticMemberCall(tokens, memberIdx);
        if (!isAllowedMemberCall) {
            throw new Error(
                `Security audit failed for ${relPath}: disallowed member call ".${memberTok.value}()" is forbidden.`,
            );
        }
        const openParenIdx =
            tokens[memberIdx + 1]?.value === "("
                ? memberIdx + 1
                : tokens[memberIdx + 1]?.value === "<"
                  ? (() => {
                        let d = 1;
                        for (let k = memberIdx + 2; k < tokens.length; k += 1) {
                            if (tokens[k]?.value === "<") d += 1;
                            else if (tokens[k]?.value === ">") {
                                d -= 1;
                                if (d === 0) {
                                    return tokens[k + 1]?.value === "("
                                        ? k + 1
                                        : -1;
                                }
                            }
                        }
                        return -1;
                    })()
                  : -1;
        if (openParenIdx !== -1) {
            const recvTok = tokens[memberIdx - 2];
            const isRuntimeMapValues =
                memberTok.value === "mapValues" &&
                recvTok?.type === "ident" &&
                recvTok.value === "runtime";
            const isJsonStringify =
                memberTok.value === "stringify" &&
                recvTok?.type === "ident" &&
                recvTok.value === "JSON";
            const isArrayFrom =
                memberTok.value === "from" &&
                recvTok?.type === "ident" &&
                recvTok.value === "Array";
            if (isRuntimeMapValues) {
                const args = splitCallArguments(relPath, tokens, openParenIdx);
                if (args.length !== 2) {
                    throw new Error(
                        `Security audit failed for ${relPath}: runtime.mapValues() must take exactly 2 arguments.`,
                    );
                }
                assertAllowedCallbackArgRange(
                    relPath,
                    tokens,
                    args[1],
                    declaredOrImportedCallees,
                    "runtime.mapValues()",
                );
            } else if (isJsonStringify || isArrayFrom) {
                const args = splitCallArguments(relPath, tokens, openParenIdx);
                if (args.length !== 1) {
                    throw new Error(
                        `Security audit failed for ${relPath}: ${recvTok.value}.${memberTok.value}() must take exactly 1 argument.`,
                    );
                }
            } else if (SINGLE_ARG_CALLBACK_METHODS.has(memberTok.value)) {
                const args = splitCallArguments(relPath, tokens, openParenIdx);
                if (args.length !== 1) {
                    throw new Error(
                        `Security audit failed for ${relPath}: .${memberTok.value}() must take exactly 1 argument.`,
                    );
                }
                assertAllowedCallbackArgRange(
                    relPath,
                    tokens,
                    args[0],
                    declaredOrImportedCallees,
                    `.${memberTok.value}()`,
                );
            } else if (memberTok.value === "replace") {
                const args = splitCallArguments(relPath, tokens, openParenIdx);
                if (args.length !== 2) {
                    throw new Error(
                        `Security audit failed for ${relPath}: .replace() must take exactly 2 arguments.`,
                    );
                }
                const arg2 = unwrapParenRange(tokens, args[1].start, args[1].end);
                const firstArg2 = tokens[arg2.start];
                const isSafeLiteral =
                    arg2.end === arg2.start + 1 &&
                    isStringLikeToken(firstArg2);
                const isSafeCall =
                    firstArg2?.type === "ident" &&
                    tokens[arg2.start + 1]?.value === "(" &&
                    findMatchingToken(tokens, arg2.start + 1, "(", ")") ===
                        arg2.end - 1;
                if (!isSafeLiteral && !isSafeCall) {
                    throw new Error(
                        `Security audit failed for ${relPath}: .replace() replacement must be a string literal or call expression.`,
                    );
                }
            }
        }
    };

    /**
     * Validate a bare identifier call at `identIdx`.
     *
     * @param {number} identIdx
     * @returns {void}
     */
    const assertAllowedIdentCallAt = (identIdx) => {
        const identTok = tokens[identIdx];
        const prevTok = tokens[identIdx - 1];
        if (!identTok) return;
        if (
            JS_CONTROL_KEYWORDS.has(identTok.value) ||
            (prevTok?.type === "ident" &&
                (prevTok.value === "new" ||
                    METHOD_HEADER_PREV_IDENT.has(prevTok.value)))
        ) {
            return;
        }
        const allowedCallee =
            !FORBIDDEN_LEXICAL_GLOBALS.has(identTok.value) &&
            !UNCONDITIONALLY_FORBIDDEN_IDENTS.has(identTok.value) &&
            (declaredOrImportedCallees.has(identTok.value) ||
                accessTokenConsts.has(identTok.value) ||
                ALLOWED_BUILTIN_CALLEES.has(identTok.value));
        if (!allowedCallee) {
            throw new Error(
                `Security audit failed for ${relPath}: calling non-allowlisted identifier "${identTok.value}" is forbidden.`,
            );
        }
        if (identTok.value === "mapValues" && tokens[identIdx + 1]?.value === "(") {
            const args = splitCallArguments(relPath, tokens, identIdx + 1);
            if (args.length !== 2) {
                throw new Error(
                    `Security audit failed for ${relPath}: mapValues() must take exactly 2 arguments.`,
                );
            }
            assertAllowedCallbackArgRange(
                relPath,
                tokens,
                args[1],
                declaredOrImportedCallees,
                "mapValues()",
            );
        }
    };

    let braceDepth = 0;
    /** @type {Array<"{" | "(" | "[">} */
    const containerStack = [];

    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        const prev = tokens[i - 1];
        if (!tok) break;

        if (tok.type === "punct") {
            if (tok.value === "{" || tok.value === "(" || tok.value === "[") {
                containerStack.push(tok.value);
                if (tok.value === "{") braceDepth += 1;
            } else if (
                tok.value === "}" ||
                tok.value === ")" ||
                tok.value === "]"
            ) {
                containerStack.pop();
                if (tok.value === "}") braceDepth = Math.max(0, braceDepth - 1);
            } else if (tok.value === "..." && containerStack.at(-1) !== "{") {
                throw new Error(
                    `Security audit failed for ${relPath}: spread/rest "..." outside object literal is forbidden.`,
                );
            }
        }

        // 0. Reject tagged template expressions (`fn\`...\``, `obj.m\`...\``, `(f)\`...\``, `a[0]\`...\``, `fn<T>\`...\``).
        if (tok.type === "template_nosub" || tok.type === "template_head") {
            const isTaggedByIdent =
                prev?.type === "ident" &&
                !TAGGED_TEMPLATE_ALLOWED_PREV_KEYWORDS.has(prev.value);
            const isTaggedByPunct =
                prev?.type === "punct" &&
                (prev.value === ")" || prev.value === "]" || prev.value === ">");
            if (isTaggedByIdent || isTaggedByPunct) {
                throw new Error(
                    `Security audit failed for ${relPath}: tagged template expression after "${prev.value}" is forbidden.`,
                );
            }
        }

        // 0b. Reject optional-chaining calls, generic calls, and bracket accesses (`?.(`, `?.[`, `?.<`).
        if (tok.type === "punct" && tok.value === "?.") {
            const afterOpt = tokens[i + 1]?.value;
            if (afterOpt === "(" || afterOpt === "[" || afterOpt === "<") {
                throw new Error(
                    `Security audit failed for ${relPath}: optional-chaining "${tok.value}${afterOpt}" is forbidden.`,
                );
            }
        }

        // 0c. Enforce callee allowlists on generic calls (`callee<Type>(...)`) without marking `<...>` as type-only.
        if (
            tok.type === "punct" &&
            tok.value === ">" &&
            tokens[i + 1]?.value === "(" &&
            !typeOnlyTokenIndices.has(i)
        ) {
            let depth = 1;
            let openAngle = -1;
            for (let k = i - 1; k >= 0; k -= 1) {
                const v = tokens[k]?.value;
                if (v === ";") break;
                if (v === ">") depth += 1;
                else if (v === "<") {
                    depth -= 1;
                    if (depth === 0) {
                        openAngle = k;
                        break;
                    }
                }
            }
            if (openAngle === -1) {
                throw new Error(
                    `Security audit failed for ${relPath}: disallowed generic or ">(" expression is forbidden.`,
                );
            }
            const calleeIdx = openAngle - 1;
            const calleeTok = tokens[calleeIdx];
            const calleePrev = tokens[calleeIdx - 1];
            if (calleeTok?.type !== "ident") {
                throw new Error(
                    `Security audit failed for ${relPath}: dynamic or indirect generic call is forbidden.`,
                );
            }
            if (calleePrev?.value === "." || calleePrev?.value === "?.") {
                assertAllowedMemberCallAt(calleeIdx);
            } else {
                assertAllowedIdentCallAt(calleeIdx);
            }
        }

        // 1. Validate string & template literal contents (URL hosts, __proto__/constructor/basePath, literal concatenation).
        if (isStringLikeToken(tok)) {
            const isAllowedBasePathLiteral =
                tok.value === "basePath" &&
                (typeOnlyTokenIndices.has(i) ||
                    (isModelFile &&
                        (((prev?.value === "{" || prev?.value === ",") &&
                            tokens[i + 1]?.value === ":") ||
                            (tokens[i + 1]?.value === "in" &&
                                tokens[i + 2]?.type === "ident" &&
                                tokens[i + 2]?.value === "value") ||
                            (prev?.value === "[" &&
                                tokens[i + 1]?.value === "]" &&
                                tokens[i - 2]?.type === "ident" &&
                                (tokens[i - 2]?.value === "value" ||
                                    tokens[i - 2]?.value === "json" ||
                                    tokens[i - 2]?.value === "result")))));
            if (
                (FORBIDDEN_MEMBER_NAMES.has(tok.value) &&
                    !isAllowedBasePathLiteral) ||
                (tok.value === "prototype" &&
                    prev?.value === "[" &&
                    tokens[i + 1]?.value === "]")
            ) {
                throw new Error(
                    `Security audit failed for ${relPath}: forbidden literal "${tok.value}".`,
                );
            }
            if (/^(?:https?:\/\/|wss?:\/\/|\/\/)/i.test(tok.value.trim())) {
                const rawUrl = tok.value.trim();
                /** @type {URL} */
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
                    tokens[i - 3]?.value === "candidate" &&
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
                    tokens[i + 3]?.value === "keyof" &&
                    tokens[i + 4]?.type === "ident" &&
                    tokens[i + 4]?.value === "typeof" &&
                    tokens[i + 5]?.type === "ident" &&
                    tokens[i + 5]?.value === prev.value &&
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

        // 1d. Whitelist assignment LHS shapes and restrict 1-level member/element mutation roots to ALLOWED_MUTATION_ROOTS.
        if (
            tok.type === "punct" &&
            ASSIGNMENT_OPERATORS.has(tok.value) &&
            !typeOnlyTokenIndices.has(i) &&
            !typeOnlyTokenIndices.has(i - 1) &&
            (braceDepth > 0 || tok.value !== "=")
        ) {
            let isAllowedAssignmentLhs = false;
            if (
                prev?.type === "ident" &&
                tokens[i - 2]?.value !== "." &&
                tokens[i - 2]?.value !== "?." &&
                tokens[i - 2]?.value !== "as" &&
                tokens[i - 2]?.value !== "satisfies"
            ) {
                const isConstMutationDecl =
                    tok.value === "=" && tokens[i - 2]?.value === "const";
                if (!ALLOWED_MUTATION_ROOTS.has(prev.value) || isConstMutationDecl) {
                    isAllowedAssignmentLhs = true;
                }
            } else if (
                tok.value === "=" &&
                prev?.type === "string" &&
                (tokens[i - 2]?.value === "{" || tokens[i - 2]?.value === ",")
            ) {
                // Quoted enum member name, e.g. `'foo' = 'foo'`.
                isAllowedAssignmentLhs = true;
            } else if (
                tok.value === "=" &&
                prev?.type === "ident" &&
                tokens[i - 2]?.value === "."
            ) {
                const rootTok = tokens[i - 3];
                const beforeRoot = tokens[i - 4]?.value;
                if (
                    rootTok?.type === "ident" &&
                    ALLOWED_MUTATION_ROOTS.has(rootTok.value) &&
                    beforeRoot !== "." &&
                    beforeRoot !== "?." &&
                    beforeRoot !== "]" &&
                    beforeRoot !== ")" &&
                    beforeRoot !== "!"
                ) {
                    isAllowedAssignmentLhs = true;
                }
            } else if (
                tok.value === "=" &&
                (prev?.value === "]" || prev?.value === "}")
            ) {
                const openSym = prev.value === "]" ? "[" : "{";
                let depth = 1;
                let k = i - 2;
                while (k >= 0 && depth > 0) {
                    if (tokens[k]?.value === prev.value) depth += 1;
                    else if (tokens[k]?.value === openSym) depth -= 1;
                    if (depth === 0) break;
                    k -= 1;
                }
                const beforeOpen = k > 0 ? tokens[k - 1] : undefined;
                if (
                    beforeOpen?.type === "ident" &&
                    (beforeOpen.value === "const" ||
                        beforeOpen.value === "let" ||
                        beforeOpen.value === "var")
                ) {
                    isAllowedAssignmentLhs = true;
                } else if (prev.value === "]") {
                    const beforeRoot = k > 1 ? tokens[k - 2]?.value : undefined;
                    if (
                        beforeOpen?.type === "ident" &&
                        ALLOWED_MUTATION_ROOTS.has(beforeOpen.value) &&
                        beforeRoot !== "." &&
                        beforeRoot !== "?." &&
                        beforeRoot !== "]" &&
                        beforeRoot !== ")" &&
                        beforeRoot !== "!"
                    ) {
                        isAllowedAssignmentLhs = true;
                    }
                }
            }
            if (!isAllowedAssignmentLhs) {
                throw new Error(
                    `Security audit failed for ${relPath}: assigning to non-allowlisted target before "${tok.value}" is forbidden.`,
                );
            }
        }

        if (tok.type !== "ident") continue;

        const isMemberAccess = prev?.value === "." || prev?.value === "?.";

        // 2. Reject prototype / Function-constructor / reflection / basePath member names anywhere (including after `.`).
        const isAllowedBasePathIdent =
            tok.value === "basePath" &&
            !isMemberAccess &&
            (typeOnlyTokenIndices.has(i) ||
                (isModelFile &&
                    (prev?.value === "{" || prev?.value === ",") &&
                    tokens[i + 1]?.value === ":"));
        if (FORBIDDEN_MEMBER_NAMES.has(tok.value) && !isAllowedBasePathIdent) {
            throw new Error(
                `Security audit failed for ${relPath}: forbidden construct "${tok.value}".`,
            );
        }
        if (isMemberAccess && tok.value === "prototype") {
            const isAllowedObjectProto =
                tokens[i - 2]?.type === "ident" &&
                tokens[i - 2]?.value === "Object" &&
                tokens[i + 1]?.value === "." &&
                tokens[i + 2]?.type === "ident" &&
                tokens[i + 2]?.value === "hasOwnProperty" &&
                tokens[i + 3]?.value === "." &&
                tokens[i + 4]?.type === "ident" &&
                tokens[i + 4]?.value === "call";
            if (!isAllowedObjectProto) {
                throw new Error(
                    `Security audit failed for ${relPath}: forbidden construct ".prototype".`,
                );
            }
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
                ASSIGNMENT_OPERATORS.has(tokens[i + 3]?.value ?? "")
            ) {
                throw new Error(
                    `Security audit failed for ${relPath}: assigning to "this.${tokens[i + 2]?.value}" is forbidden.`,
                );
            }
        }

        // 2b. Enforce member callee allowlist, `this.request`/`this.requestSse` origin custody, and reject `.call()`/`.apply()`/`.bind()`.
        if (isMemberAccess && FUNCTION_INVOKE_MEMBERS.has(tok.value)) {
            if (!isObjectPrototypeHasOwnPropertyCall(tokens, i)) {
                throw new Error(
                    `Security audit failed for ${relPath}: indirect function invocation ".${tok.value}()" is forbidden.`,
                );
            }
        }
        if (isMemberAccess && tokens[i + 1]?.value === "(") {
            assertAllowedMemberCallAt(i);
            if (
                ALLOWED_THIS_BASE_METHODS.has(tok.value) &&
                tokens[i - 2]?.type === "ident" &&
                tokens[i - 2]?.value === "this" &&
                tokens[i - 3]?.value !== "." &&
                tokens[i - 3]?.value !== "?."
            ) {
                auditThisRequestOptions(relPath, tokens, i + 1, tok.value);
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
                    topLevelConstObjects.has(tokens[i + 3]?.value ?? "") &&
                    tokens[i + 4]?.value === ")";
                const isSafeForOfCandidate =
                    tok.value === "const" &&
                    boundName === "candidate" &&
                    afterName === "of" &&
                    prev?.value === "(" &&
                    tokens[i - 2]?.value === "for" &&
                    tokens[i + 3]?.value === "candidates" &&
                    tokens[i + 4]?.value === ")";
                if (
                    boundName === "key" ||
                    boundName === "index" ||
                    boundName === "candidate"
                ) {
                    if (!isSafeForInKey && !isSafeForOfCandidate) {
                        throw new Error(
                            `Security audit failed for ${relPath}: direct initialization of reserved index "${boundName}" is forbidden.`,
                        );
                    }
                }
                if (ALLOWED_MUTATION_ROOTS.has(boundName)) {
                    let eqIdx = -1;
                    if (afterName === "=") {
                        eqIdx = i + 2;
                    } else if (afterName === ":") {
                        eqIdx = scanTypeSpanEnd(
                            tokens,
                            i + 3,
                            new Set(["=", ";"]),
                        );
                    }
                    const closeObjIdx =
                        eqIdx !== -1 &&
                        tokens[eqIdx]?.value === "=" &&
                        tokens[eqIdx + 1]?.value === "{"
                            ? findMatchingToken(tokens, eqIdx + 1, "{", "}")
                            : -1;
                    const requiresSpread =
                        boundName === "merged" || boundName === "mergedItem";
                    const hasRequiredSpread =
                        !requiresSpread || tokens[eqIdx + 2]?.value === "...";
                    const hasCleanEnd =
                        closeObjIdx !== -1 &&
                        (tokens[closeObjIdx + 1]?.value === ";" ||
                            (tokens[closeObjIdx + 1]?.type === "ident" &&
                                tokens[closeObjIdx + 1]?.value === "as" &&
                                tokens[
                                    scanTypeSpanEnd(
                                        tokens,
                                        closeObjIdx + 2,
                                        new Set([";"]),
                                    )
                                ]?.value === ";"));
                    if (
                        tok.value !== "const" ||
                        closeObjIdx === -1 ||
                        !hasRequiredSpread ||
                        !hasCleanEnd
                    ) {
                        throw new Error(
                            `Security audit failed for ${relPath}: "${boundName}" must be a const initialized to a fresh object literal.`,
                        );
                    }
                }
                const isValidAccessTokenDecl =
                    tok.value === "const" &&
                    accessTokenConsts.has(boundName) &&
                    afterName === "=" &&
                    tokens[i + 3]?.value === "this" &&
                    tokens[i + 4]?.value === "." &&
                    tokens[i + 5]?.value === "configuration" &&
                    (tokens[i + 6]?.value === "." ||
                        tokens[i + 6]?.value === "?.") &&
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
                (tok.value === "const" ||
                    tok.value === "let" ||
                    tok.value === "var") &&
                (nextTok?.value === "[" || nextTok?.value === "{")
            ) {
                const closeVal = nextTok.value === "[" ? "]" : "}";
                const closeIdx = findMatchingToken(
                    tokens,
                    i + 1,
                    nextTok.value,
                    closeVal,
                );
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
                    if (patTok?.type !== "ident") continue;
                    if (nextTok.value === "{" && tokens[k + 1]?.value === ":") {
                        continue;
                    }
                    const boundName = patTok.value;
                    if (
                        boundName === "key" &&
                        isSafeObjectEntriesForOf &&
                        k === i + 2
                    ) {
                        continue;
                    }
                    if (
                        boundName === "urlPath" ||
                        ALLOWED_MUTATION_ROOTS.has(boundName) ||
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
            if (
                tokens[j]?.type === "ident" &&
                tokens[j]?.value === "type" &&
                tokens[j + 1]?.value !== "from"
            ) {
                j += 1;
            }
            while (
                j < tokens.length &&
                !(tokens[j]?.type === "ident" && tokens[j]?.value === "from")
            ) {
                const cur = tokens[j];
                if (!cur) break;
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
                if (tokens[j]?.type === "ident" && tokens[j]?.value === "as") {
                    if (tokens[j + 1]?.type !== "ident") {
                        throw new Error(
                            `Security audit failed for ${relPath}: malformed "export * as" clause.`,
                        );
                    }
                    j += 2;
                }
                if (
                    !(
                        tokens[j]?.type === "ident" &&
                        tokens[j]?.value === "from"
                    )
                ) {
                    throw new Error(
                        `Security audit failed for ${relPath}: malformed "export *" declaration.`,
                    );
                }
                assertAllowedModuleToken(relPath, tokens[j + 1]);
                continue;
            }
            if (
                tokens[j]?.type === "ident" &&
                tokens[j]?.value === "type" &&
                tokens[j + 1]?.value === "{"
            ) {
                j += 1;
            }
            if (tokens[j]?.value === "{") {
                const afterBrace = skipBalancedBraceList(relPath, tokens, j);
                if (
                    tokens[afterBrace]?.type === "ident" &&
                    tokens[afterBrace]?.value === "from"
                ) {
                    assertAllowedModuleToken(relPath, tokens[afterBrace + 1]);
                }
            }
            continue;
        }

        // 6. Validate `urlPath` declarations, reassignments, compound writes, and destructuring targets.
        if (!isMemberAccess && tok.value === "urlPath") {
            const nextVal = tokens[i + 1]?.value;
            const isDecl =
                prev?.type === "ident" &&
                (prev.value === "let" ||
                    prev.value === "const" ||
                    prev.value === "var");
            if (isDecl) {
                const rhs = tokens[i + 2];
                const isSafeLiteral =
                    nextVal === "=" &&
                    (rhs?.type === "template_nosub" ||
                        rhs?.type === "string") &&
                    /^\/(?![/\\])/.test(rhs.value) &&
                    tokens[i + 3]?.value === ";";
                if (!isSafeLiteral) {
                    throw new Error(
                        `Security audit failed for ${relPath}: unsafe urlPath declaration (must be a single-slash literal terminated by ";").`,
                    );
                }
            } else if (nextVal === "=") {
                auditUrlPathReassignment(relPath, tokens, i);
            } else if (
                ASSIGNMENT_OPERATORS.has(nextVal ?? "") ||
                nextVal === "++" ||
                nextVal === "--" ||
                prev?.value === "++" ||
                prev?.value === "--"
            ) {
                throw new Error(
                    `Security audit failed for ${relPath}: compound or update mutation of urlPath is forbidden.`,
                );
            } else if (
                (prev?.value === "[" ||
                    prev?.value === "," ||
                    prev?.value === "{" ||
                    prev?.value === ":") &&
                (nextVal === "]" || nextVal === "}") &&
                tokens[i + 2]?.value === "="
            ) {
                throw new Error(
                    `Security audit failed for ${relPath}: destructuring assignment to urlPath is forbidden.`,
                );
            }
        }

        // 7. Reject forbidden free global identifiers while exempting structural type-only spans and declaration/property-key positions.
        if (
            !isMemberAccess &&
            (FORBIDDEN_LEXICAL_GLOBALS.has(tok.value) ||
                UNCONDITIONALLY_FORBIDDEN_IDENTS.has(tok.value))
        ) {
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
                    (tokens[i + 1]?.value === "?" &&
                        tokens[i + 2]?.value === ":")) &&
                (DECLARATION_KEY_PREV_PUNCT.has(prev?.value ?? "") ||
                    (prev?.type === "ident" &&
                        DECLARATION_KEY_PREV_IDENT.has(prev.value)));
            if (
                !isStructuralTypePosition &&
                !isDeclarationName &&
                !isPropertyOrParamKey
            ) {
                throw new Error(
                    `Security audit failed for ${relPath}: forbidden construct "${tok.value}".`,
                );
            }
        }

        // 8. Structural identifier callee allowlist (blocks invoking dynamically derived local Function refs).
        if (!isMemberAccess && tokens[i + 1]?.value === "(") {
            assertAllowedIdentCallAt(i);
        }
    }

    auditTopLevelStatements(relPath, tokens);
}
