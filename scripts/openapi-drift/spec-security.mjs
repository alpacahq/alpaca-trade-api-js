import { ALLOWED_ALPACA_HOSTS, UNSAFE_CONTROL_OR_BIDI } from "./constants.mjs";

export { ALLOWED_ALPACA_HOSTS };

/**
 * Shared zero-dependency security sanitizer for OpenAPI JSON documents.
 *
 * Used both by `tooling/` (before overlays/codegen) and by zero-npm `scripts/`
 * (`audit-trees` and Job 2 `publish-pr`) so both pipelines execute identical
 * fail-closed validation rules without third-party dependencies.
 */

const MAX_SPEC_JSON_DEPTH = 64;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_EXTENSION_PREFIXES = ["x-ts-", "x-typescript-fetch-"];

const LOCAL_REF_PATTERN = /^#\/[A-Za-z0-9_~./%-]+$/;
const SAFE_SCHEMA_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const SAFE_PATH_PATTERN =
    /^\/(?![/\\])(?:(?:[A-Za-z0-9._~:-]|\{[A-Za-z0-9_.-]+\})+)(?:\/(?:[A-Za-z0-9._~:-]|\{[A-Za-z0-9_.-]+\})+)*\/?$/;
const SAFE_MEDIA_TYPE_PATTERN =
    /^(?:\*\/\*|[A-Za-z0-9!#$&^_.+-]+\/(?:\*|[A-Za-z0-9!#$&^_.+-]+))(?:\s*;\s*[A-Za-z0-9!#$&^_.+-]+=(?:[A-Za-z0-9!#$&^_.+-]+|"[A-Za-z0-9!#$&^_.+\s/:=,-]+"))*$/;
const TEMPLATE_ESCAPE_CHARS = /['"`\\]|\$\{|\*\/|[\r\n]/;
const URL_LIKE_LITERAL = /^(?:https?:\/\/|wss?:\/\/|\/\/)/i;

const HTTP_METHODS = new Set([
    "get",
    "put",
    "post",
    "delete",
    "options",
    "head",
    "patch",
    "trace",
]);

const NAME_KEYED_MAPS = new Set([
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

export class SpecSecurityError extends Error {
    /**
     * @param {string} message
     */
    constructor(message) {
        super(message);
        this.name = "SpecSecurityError";
    }
}

/**
 * @param {string} location
 * @param {string} message
 * @returns {never}
 */
function fail(location, message) {
    throw new SpecSecurityError(
        `Unsafe OpenAPI document at ${location}: ${message}`,
    );
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | undefined}
 */
function asRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? /** @type {Record<string, unknown>} */ (value)
        : undefined;
}

/**
 * Reject duplicate keys within any JSON object before `JSON.parse` collapses
 * them on a last-key-wins basis (preventing parser-differential smuggling
 * between V8 and Java's OpenAPI parser).
 *
 * @param {string} raw
 * @param {string} [label]
 * @returns {void}
 */
export function assertNoDuplicateJsonKeys(raw, label = "OpenAPI spec") {
    /** @type {Array<{ type: "object"; keys: Set<string>; expectKey: boolean } | { type: "array" }>} */
    const stack = [];
    const len = raw.length;
    let i = 0;

    while (i < len) {
        const ch = raw[i];
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
            i += 1;
            continue;
        }
        const top = stack[stack.length - 1];
        if (ch === "{") {
            if (stack.length >= MAX_SPEC_JSON_DEPTH + 1) {
                fail(
                    label,
                    `exceeds maximum nesting depth of ${MAX_SPEC_JSON_DEPTH}`,
                );
            }
            if (top?.type === "object") top.expectKey = false;
            stack.push({ type: "object", keys: new Set(), expectKey: true });
            i += 1;
            continue;
        }
        if (ch === "}") {
            stack.pop();
            i += 1;
            continue;
        }
        if (ch === "[") {
            if (stack.length >= MAX_SPEC_JSON_DEPTH + 1) {
                fail(
                    label,
                    `exceeds maximum nesting depth of ${MAX_SPEC_JSON_DEPTH}`,
                );
            }
            if (top?.type === "object") top.expectKey = false;
            stack.push({ type: "array" });
            i += 1;
            continue;
        }
        if (ch === "]") {
            stack.pop();
            i += 1;
            continue;
        }
        if (ch === ",") {
            if (top?.type === "object") top.expectKey = true;
            i += 1;
            continue;
        }
        if (ch === ":") {
            if (top?.type === "object") top.expectKey = false;
            i += 1;
            continue;
        }
        if (ch === '"') {
            const start = i;
            i += 1;
            while (i < len && raw[i] !== '"') {
                if (raw[i] === "\\") i += 2;
                else i += 1;
            }
            if (i >= len) {
                fail(label, "unterminated JSON string");
            }
            i += 1;
            const literal = raw.slice(start, i);
            if (top?.type === "object" && top.expectKey) {
                /** @type {string} */
                let key;
                try {
                    key = JSON.parse(literal);
                } catch {
                    fail(label, `malformed JSON key ${literal}`);
                }
                if (top.keys.has(key)) {
                    fail(
                        label,
                        `duplicate JSON object key ${JSON.stringify(key)}`,
                    );
                }
                top.keys.add(key);
                top.expectKey = false;
            }
            continue;
        }
        if (
            ch !== "-" &&
            ch !== "t" &&
            ch !== "f" &&
            ch !== "n" &&
            (ch === undefined || ch < "0" || ch > "9")
        ) {
            fail(
                label,
                `unexpected character ${JSON.stringify(ch)} at offset ${i}`,
            );
        }
        while (i < len && /[-0-9eE.+a-z]/.test(raw[i] ?? "")) {
            i += 1;
        }
    }
}

/**
 * @param {string} value
 * @param {string} location
 * @returns {void}
 */
function assertNoControlOrBidi(value, location) {
    if (UNSAFE_CONTROL_OR_BIDI.test(value)) {
        fail(location, "contains disallowed control or Unicode BiDi character");
    }
}

/**
 * @param {string} value
 * @param {string} location
 * @returns {void}
 */
function assertSafeOptionalUrlValue(value, location) {
    const trimmed = value.trim();
    if (!URL_LIKE_LITERAL.test(trimmed)) return;
    /** @type {URL} */
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        fail(
            location,
            `malformed or protocol-relative URL value ${JSON.stringify(value)}`,
        );
    }
    if (
        parsed.protocol !== "https:" ||
        !ALLOWED_ALPACA_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
        fail(
            location,
            `URL value ${JSON.stringify(value)} is outside allowlisted Alpaca HTTPS hosts`,
        );
    }
}

/**
 * @param {string} value
 * @param {string} location
 * @returns {void}
 */
function assertSafeCodegenToken(value, location) {
    assertNoControlOrBidi(value, location);
    if (TEMPLATE_ESCAPE_CHARS.test(value)) {
        fail(
            location,
            `contains disallowed quote, backslash, template-literal, newline, or comment-close characters (${JSON.stringify(value)})`,
        );
    }
}

/**
 * @param {unknown} url
 * @param {string} location
 * @returns {void}
 */
function assertAllowedAlpacaServerUrl(url, location) {
    if (typeof url !== "string" || url.length === 0) {
        fail(location, "server url must be a non-empty string");
    }
    assertNoControlOrBidi(url, location);
    if (/[{}'"`\\\s]/.test(url)) {
        fail(
            location,
            `server url contains disallowed characters: ${JSON.stringify(url)}`,
        );
    }
    /** @type {URL} */
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        fail(location, `server url is not a valid URL: ${JSON.stringify(url)}`);
    }
    if (parsed.protocol !== "https:") {
        fail(location, `server url must use https: (${JSON.stringify(url)})`);
    }
    if (
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.search !== "" ||
        parsed.hash !== ""
    ) {
        fail(
            location,
            `server url must not include credentials, query, or hash: ${JSON.stringify(url)}`,
        );
    }
    if (!ALLOWED_ALPACA_HOSTS.has(parsed.hostname.toLowerCase())) {
        fail(
            location,
            `server host ${JSON.stringify(parsed.hostname)} is not in the allowlisted Alpaca API hosts`,
        );
    }
}

/**
 * @param {unknown} servers
 * @param {string} location
 * @returns {void}
 */
function assertSafeServers(servers, location) {
    if (servers === undefined) return;
    if (!Array.isArray(servers)) {
        fail(location, "servers must be an array");
    }
    for (let index = 0; index < servers.length; index += 1) {
        const rec = asRecord(servers[index]);
        if (!rec) {
            fail(`${location}[${index}]`, "server entry must be an object");
        }
        assertAllowedAlpacaServerUrl(rec.url, `${location}[${index}].url`);
    }
}

/**
 * @param {string} pathKey
 * @param {string} location
 * @returns {void}
 */
function assertSafePathKey(pathKey, location) {
    assertNoControlOrBidi(pathKey, location);
    if (!SAFE_PATH_PATTERN.test(pathKey)) {
        fail(
            location,
            `path ${JSON.stringify(pathKey)} contains disallowed URL or template syntax`,
        );
    }
    const segments = pathKey.split("/").filter(Boolean);
    for (const segment of segments) {
        if (segment === "." || segment === "..") {
            fail(
                location,
                `path ${JSON.stringify(pathKey)} contains path traversal segment`,
            );
        }
    }
}

/**
 * @param {unknown} security
 * @param {string} location
 * @returns {void}
 */
function assertSafeSecurityRequirements(security, location) {
    if (!Array.isArray(security)) return;
    for (let idx = 0; idx < security.length; idx += 1) {
        const rec = asRecord(security[idx]);
        if (!rec) continue;
        for (const schemeName of Object.getOwnPropertyNames(rec)) {
            assertSafeCodegenToken(
                schemeName,
                `${location}[${idx}].${schemeName}`,
            );
            const scopes = rec[schemeName];
            if (Array.isArray(scopes)) {
                for (let sIdx = 0; sIdx < scopes.length; sIdx += 1) {
                    const scope = scopes[sIdx];
                    if (typeof scope === "string") {
                        assertSafeCodegenToken(
                            scope,
                            `${location}[${idx}].${schemeName}[${sIdx}]`,
                        );
                    }
                }
            }
        }
    }
}

/**
 * @typedef {{ forbidReservedExtensions?: boolean }} SpecSecurityOptions
 */

/**
 * Validate a parsed OpenAPI 3.x object against SSRF, Mustache breakout,
 * BiDi/control chars, prototype-pollution keys, non-Alpaca servers, and
 * reserved vendor extension spoofing.
 *
 * @param {unknown} doc
 * @param {string} [label]
 * @param {SpecSecurityOptions} [options]
 * @returns {void}
 */
export function assertSafeOpenApiSpec(
    doc,
    label = "OpenAPI spec",
    options = {},
) {
    const forbidReserved = options.forbidReservedExtensions ?? true;
    const root = asRecord(doc);
    if (!root) {
        fail(label, "document must be a JSON object");
    }
    if (typeof root.openapi !== "string") {
        fail(label, 'missing OpenAPI 3.x "openapi" version string');
    }
    const paths = asRecord(root.paths);
    if (!paths) {
        fail(label, 'missing "paths" object');
    }

    /**
     * @param {unknown} node
     * @param {string} location
     * @param {number} depth
     * @param {boolean} inNameKeyedMap
     * @returns {void}
     */
    const walk = (node, location, depth, inNameKeyedMap) => {
        if (depth > MAX_SPEC_JSON_DEPTH) {
            fail(
                location,
                `exceeds maximum nesting depth of ${MAX_SPEC_JSON_DEPTH}`,
            );
        }
        if (typeof node === "string") {
            assertNoControlOrBidi(node, location);
            return;
        }
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i += 1) {
                walk(node[i], `${location}[${i}]`, depth + 1, false);
            }
            return;
        }
        const rec = asRecord(node);
        if (!rec) return;

        for (const key of Object.getOwnPropertyNames(rec)) {
            const value = rec[key];
            const childLocation = `${location}.${key}`;
            if (FORBIDDEN_KEYS.has(key)) {
                fail(
                    childLocation,
                    `forbidden property key ${JSON.stringify(key)}`,
                );
            }
            assertNoControlOrBidi(key, childLocation);

            if (!inNameKeyedMap) {
                if (
                    forbidReserved &&
                    RESERVED_EXTENSION_PREFIXES.some((prefix) =>
                        key.startsWith(prefix),
                    )
                ) {
                    fail(
                        childLocation,
                        `reserved vendor extension ${JSON.stringify(key)} may only be added by committed overlays`,
                    );
                }

                if (key === "$ref") {
                    if (
                        typeof value !== "string" ||
                        !LOCAL_REF_PATTERN.test(value)
                    ) {
                        fail(
                            childLocation,
                            `only local JSON pointer $refs (#/...) are allowed; received ${JSON.stringify(value)}`,
                        );
                    }
                    if (value.includes("..")) {
                        fail(
                            childLocation,
                            `$ref must not contain "..": ${JSON.stringify(value)}`,
                        );
                    }
                }

                if (
                    (key === "description" ||
                        key === "summary" ||
                        key === "title") &&
                    typeof value === "string" &&
                    value.includes("*/")
                ) {
                    fail(
                        childLocation,
                        'contains comment-closing sequence "*/"',
                    );
                }

                if (key === "enum" && Array.isArray(value)) {
                    for (let index = 0; index < value.length; index += 1) {
                        const item = value[index];
                        if (typeof item === "string") {
                            assertSafeCodegenToken(
                                item,
                                `${childLocation}[${index}]`,
                            );
                            assertSafeOptionalUrlValue(
                                item,
                                `${childLocation}[${index}]`,
                            );
                        }
                    }
                }

                if (key === "default" && typeof value === "string") {
                    assertSafeCodegenToken(value, childLocation);
                    assertSafeOptionalUrlValue(value, childLocation);
                }

                if (key === "discriminator") {
                    const disc = asRecord(value);
                    if (disc) {
                        if (typeof disc.propertyName === "string") {
                            assertSafeCodegenToken(
                                disc.propertyName,
                                `${childLocation}.propertyName`,
                            );
                        }
                        const mapping = asRecord(disc.mapping);
                        if (mapping) {
                            for (const mKey of Object.getOwnPropertyNames(
                                mapping,
                            )) {
                                const mVal = mapping[mKey];
                                assertSafeCodegenToken(
                                    mKey,
                                    `${childLocation}.mapping.${mKey}`,
                                );
                                if (typeof mVal === "string") {
                                    const isSafeLocalRef =
                                        LOCAL_REF_PATTERN.test(mVal) &&
                                        !mVal.includes("..");
                                    const isSafeBareSchema =
                                        SAFE_SCHEMA_NAME_PATTERN.test(mVal) &&
                                        !mVal.includes("..");
                                    if (!isSafeLocalRef && !isSafeBareSchema) {
                                        fail(
                                            `${childLocation}.mapping.${mKey}`,
                                            `discriminator mapping must be a local $ref (#/...) or bare schema name, received ${JSON.stringify(mVal)}`,
                                        );
                                    }
                                }
                            }
                        }
                    }
                }

                if (key === "content") {
                    const contentMap = asRecord(value);
                    if (contentMap) {
                        for (const mediaType of Object.getOwnPropertyNames(
                            contentMap,
                        )) {
                            if (!SAFE_MEDIA_TYPE_PATTERN.test(mediaType)) {
                                fail(
                                    `${childLocation}[${JSON.stringify(mediaType)}]`,
                                    `unsafe media type key ${JSON.stringify(mediaType)}`,
                                );
                            }
                        }
                    }
                }

                if (key === "properties") {
                    const propsMap = asRecord(value);
                    if (propsMap) {
                        for (const propName of Object.getOwnPropertyNames(
                            propsMap,
                        )) {
                            assertSafeCodegenToken(
                                propName,
                                `${childLocation}.${propName}`,
                            );
                        }
                    }
                }
            }

            walk(
                value,
                childLocation,
                depth + 1,
                !inNameKeyedMap && NAME_KEYED_MAPS.has(key),
            );
        }
    };

    walk(root, label, 0, false);

    assertSafeServers(root.servers, `${label}.servers`);
    assertSafeSecurityRequirements(root.security, `${label}.security`);

    for (const pathKey of Object.getOwnPropertyNames(paths)) {
        const pathLoc = `${label}.paths[${JSON.stringify(pathKey)}]`;
        assertSafePathKey(pathKey, pathLoc);
        const pathItem = asRecord(paths[pathKey]);
        if (!pathItem) continue;

        assertSafeServers(pathItem.servers, `${pathLoc}.servers`);
        if (Array.isArray(pathItem.parameters)) {
            for (let idx = 0; idx < pathItem.parameters.length; idx += 1) {
                const rec = asRecord(pathItem.parameters[idx]);
                if (typeof rec?.name === "string") {
                    assertSafeCodegenToken(
                        rec.name,
                        `${pathLoc}.parameters[${idx}].name`,
                    );
                }
            }
        }

        for (const method of Object.getOwnPropertyNames(pathItem)) {
            if (!HTTP_METHODS.has(method)) continue;
            const op = asRecord(pathItem[method]);
            if (!op) continue;
            const opLoc = `${pathLoc}.${method}`;

            assertSafeServers(op.servers, `${opLoc}.servers`);
            if (typeof op.operationId === "string") {
                assertSafeCodegenToken(op.operationId, `${opLoc}.operationId`);
            }
            if (Array.isArray(op.tags)) {
                for (let idx = 0; idx < op.tags.length; idx += 1) {
                    const tag = op.tags[idx];
                    if (typeof tag === "string") {
                        assertSafeCodegenToken(tag, `${opLoc}.tags[${idx}]`);
                    }
                }
            }
            if (Array.isArray(op.parameters)) {
                for (let idx = 0; idx < op.parameters.length; idx += 1) {
                    const rec = asRecord(op.parameters[idx]);
                    if (typeof rec?.name === "string") {
                        assertSafeCodegenToken(
                            rec.name,
                            `${opLoc}.parameters[${idx}].name`,
                        );
                    }
                }
            }
            assertSafeSecurityRequirements(op.security, `${opLoc}.security`);
        }
    }

    const components = asRecord(root.components);
    const schemas = asRecord(components?.schemas);
    if (schemas) {
        for (const schemaName of Object.getOwnPropertyNames(schemas)) {
            assertSafeCodegenToken(
                schemaName,
                `${label}.components.schemas.${schemaName}`,
            );
        }
    }
    const securitySchemes = asRecord(components?.securitySchemes);
    if (securitySchemes) {
        for (const schemeName of Object.getOwnPropertyNames(securitySchemes)) {
            assertSafeCodegenToken(
                schemeName,
                `${label}.components.securitySchemes.${schemeName}`,
            );
            const scheme = asRecord(securitySchemes[schemeName]);
            if (typeof scheme?.name === "string") {
                assertSafeCodegenToken(
                    scheme.name,
                    `${label}.components.securitySchemes.${schemeName}.name`,
                );
            }
        }
    }
}

/**
 * Validate a raw pinned OpenAPI JSON string from disk or a staged bundle.
 *
 * @param {string} relPath
 * @param {string} raw
 * @returns {void}
 */
export function validatePinnedSpecJson(relPath, raw) {
    if (UNSAFE_CONTROL_OR_BIDI.test(raw)) {
        fail(
            relPath,
            "contains disallowed control or Unicode BiDi character",
        );
    }
    assertNoDuplicateJsonKeys(raw, relPath);

    /** @type {unknown} */
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        fail(
            relPath,
            `invalid JSON (${err instanceof Error ? err.message : String(err)})`,
        );
    }
    assertSafeOpenApiSpec(parsed, relPath, { forbidReservedExtensions: true });
}
