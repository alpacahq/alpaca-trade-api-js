/**
 * Pre-codegen security sanitizer for untrusted OpenAPI documents.
 *
 * Upstream specs from docs.alpaca.markets are parsed by OpenAPI Generator
 * (Java Swagger Parser + Mustache templates) and compiled into the published
 * TypeScript SDK. This module fails closed before overlays or codegen run so
 * crafted specs cannot trigger SSRF/file disclosure via external $ref, inject
 * code through triple-brace Mustache placeholders, redirect API keys to
 * attacker-controlled servers or protocol-relative paths, smuggle Trojan Source
 * BiDi characters, or spoof maintainer-only x-ts-* vendor extensions.
 */

export const ALLOWED_ALPACA_HOSTS: ReadonlySet<string> = new Set([
  "api.alpaca.markets",
  "paper-api.alpaca.markets",
  "data.alpaca.markets",
  "data.sandbox.alpaca.markets",
  "stream.data.alpaca.markets",
  "stream.data.sandbox.alpaca.markets",
]);

const MAX_JSON_DEPTH = 64;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const RESERVED_EXTENSION_PREFIXES = ["x-ts-", "x-typescript-fetch-"] as const;

// Unicode BiDi overrides/isolates (CVE-2021-42574) and ASCII control chars
// except tab/LF/CR.
const UNSAFE_CONTROL_OR_BIDI =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

const LOCAL_REF_PATTERN = /^#\/[A-Za-z0-9_~./%-]+$/;
const SAFE_SCHEMA_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const SAFE_PATH_PATTERN =
  /^\/(?![/\\])(?:(?:[A-Za-z0-9._~:-]|\{[A-Za-z0-9_.-]+\})+)(?:\/(?:[A-Za-z0-9._~:-]|\{[A-Za-z0-9_.-]+\})+)*\/?$/;
const SAFE_MEDIA_TYPE_PATTERN =
  /^(?:\*\/\*|[A-Za-z0-9!#$&^_.+-]+\/(?:\*|[A-Za-z0-9!#$&^_.+-]+))(?:\s*;\s*[A-Za-z0-9!#$&^_.+-]+=(?:[A-Za-z0-9!#$&^_.+-]+|"[A-Za-z0-9!#$&^_.+\s/:=,-]+"))*$/;
const TEMPLATE_ESCAPE_CHARS = /['"`\\]|\$\{|\*\/|[\r\n]/;
const URL_LIKE_LITERAL = /^(?:https?:\/\/|wss?:\/\/|\/\/)/i;

/**
 * Reject duplicate keys within any JSON object before `JSON.parse` collapses
 * them on a last-key-wins basis.
 */
export function assertNoDuplicateJsonKeys(raw: string, label = "OpenAPI spec"): void {
  const stack: Array<{ type: "object"; keys: Set<string>; expectKey: boolean } | { type: "array" }> = [];
  const len = raw.length;
  let i = 0;

  while (i < len) {
    const ch = raw[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    const top = stack[stack.length - 1];
    if (ch === "{") {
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
        let key: string;
        try {
          key = JSON.parse(literal) as string;
        } catch {
          fail(label, `malformed JSON key ${literal}`);
        }
        if (top.keys.has(key)) {
          fail(label, `duplicate JSON object key ${JSON.stringify(key)}`);
        }
        top.keys.add(key);
        top.expectKey = false;
      }
      continue;
    }
    while (i < len && !/[\s,}\]:]/.test(raw[i]!)) {
      i += 1;
    }
  }
}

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
  override name = "SpecSecurityError";
}

function fail(location: string, message: string): never {
  throw new SpecSecurityError(`Unsafe OpenAPI document at ${location}: ${message}`);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function assertNoControlOrBidi(value: string, location: string): void {
  if (UNSAFE_CONTROL_OR_BIDI.test(value)) {
    fail(location, "contains disallowed control or Unicode BiDi character");
  }
}

function assertSafeOptionalUrlValue(value: string, location: string): void {
  const trimmed = value.trim();
  if (!URL_LIKE_LITERAL.test(trimmed)) return;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    fail(location, `malformed or protocol-relative URL value ${JSON.stringify(value)}`);
  }
  if (parsed.protocol !== "https:" || !ALLOWED_ALPACA_HOSTS.has(parsed.hostname.toLowerCase())) {
    fail(
      location,
      `URL value ${JSON.stringify(value)} is outside allowlisted Alpaca HTTPS hosts`,
    );
  }
}

function assertSafeCodegenToken(value: string, location: string): void {
  assertNoControlOrBidi(value, location);
  if (TEMPLATE_ESCAPE_CHARS.test(value)) {
    fail(
      location,
      `contains disallowed quote, backslash, template-literal, newline, or comment-close characters (${JSON.stringify(value)})`,
    );
  }
}

function assertAllowedAlpacaServerUrl(url: unknown, location: string): void {
  if (typeof url !== "string" || url.length === 0) {
    fail(location, "server url must be a non-empty string");
  }
  assertNoControlOrBidi(url, location);
  if (/[{}'"`\\\s]/.test(url)) {
    fail(location, `server url contains disallowed characters: ${JSON.stringify(url)}`);
  }
  let parsed: URL;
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
    fail(location, `server url must not include credentials, query, or hash: ${JSON.stringify(url)}`);
  }
  if (!ALLOWED_ALPACA_HOSTS.has(parsed.hostname.toLowerCase())) {
    fail(
      location,
      `server host ${JSON.stringify(parsed.hostname)} is not in the allowlisted Alpaca API hosts`,
    );
  }
}

function assertSafeServers(servers: unknown, location: string): void {
  if (servers === undefined) return;
  if (!Array.isArray(servers)) {
    fail(location, "servers must be an array");
  }
  servers.forEach((entry, index) => {
    const rec = asRecord(entry);
    if (!rec) {
      fail(`${location}[${index}]`, "server entry must be an object");
    }
    assertAllowedAlpacaServerUrl(rec.url, `${location}[${index}].url`);
  });
}

function assertSafePathKey(pathKey: string, location: string): void {
  assertNoControlOrBidi(pathKey, location);
  if (!SAFE_PATH_PATTERN.test(pathKey)) {
    fail(location, `path ${JSON.stringify(pathKey)} contains disallowed URL or template syntax`);
  }
  const segments = pathKey.split("/").filter(Boolean);
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      fail(location, `path ${JSON.stringify(pathKey)} contains path traversal segment`);
    }
  }
}

function assertSafeSecurityRequirements(security: unknown, location: string): void {
  if (!Array.isArray(security)) return;
  security.forEach((req, idx) => {
    const rec = asRecord(req);
    if (!rec) return;
    for (const [schemeName, scopes] of Object.entries(rec)) {
      assertSafeCodegenToken(schemeName, `${location}[${idx}].${schemeName}`);
      if (Array.isArray(scopes)) {
        scopes.forEach((scope, sIdx) => {
          if (typeof scope === "string") {
            assertSafeCodegenToken(scope, `${location}[${idx}].${schemeName}[${sIdx}]`);
          }
        });
      }
    }
  });
}

export interface SpecSecurityOptions {
  /**
   * When true (default for raw upstream specs), reject maintainer-owned
   * `x-ts-*` and `x-typescript-fetch-*` vendor extensions. Set to false only
   * when validating a spec after applying committed overlays.
   */
  forbidReservedExtensions?: boolean;
}

export function assertSafeOpenApiSpec(
  doc: unknown,
  label = "OpenAPI spec",
  options: SpecSecurityOptions = {},
): asserts doc is Record<string, unknown> {
  const forbidReserved = options.forbidReservedExtensions ?? true;
  const root = asRecord(doc);
  if (!root) {
    fail(label, "document must be a JSON object");
  }
  if (typeof root.openapi !== "string" && typeof root.swagger !== "string") {
    fail(label, 'missing "openapi"/"swagger" version field');
  }
  const paths = asRecord(root.paths);
  if (!paths) {
    fail(label, 'missing "paths" object');
  }

  // 1. Structural & character walk across the entire document.
  const walk = (
    node: unknown,
    location: string,
    depth: number,
    inNameKeyedMap: boolean,
  ): void => {
    if (depth > MAX_JSON_DEPTH) {
      fail(location, `exceeds maximum nesting depth of ${MAX_JSON_DEPTH}`);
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

    for (const [key, value] of Object.entries(rec)) {
      const childLocation = `${location}.${key}`;
      if (FORBIDDEN_KEYS.has(key)) {
        fail(childLocation, `forbidden property key ${JSON.stringify(key)}`);
      }
      assertNoControlOrBidi(key, childLocation);

      if (!inNameKeyedMap) {
        if (
          forbidReserved &&
          RESERVED_EXTENSION_PREFIXES.some((prefix) => key.startsWith(prefix))
        ) {
          fail(
            childLocation,
            `reserved vendor extension ${JSON.stringify(key)} may only be added by committed overlays`,
          );
        }

        if (key === "$ref") {
          if (typeof value !== "string" || !LOCAL_REF_PATTERN.test(value)) {
            fail(
              childLocation,
              `only local JSON pointer $refs (#/...) are allowed; received ${JSON.stringify(value)}`,
            );
          }
          if (value.includes("..")) {
            fail(childLocation, `$ref must not contain "..": ${JSON.stringify(value)}`);
          }
        }

        if (
          (key === "description" || key === "summary" || key === "title") &&
          typeof value === "string" &&
          value.includes("*/")
        ) {
          fail(childLocation, 'contains comment-closing sequence "*/"');
        }

        if (key === "enum" && Array.isArray(value)) {
          value.forEach((item, index) => {
            if (typeof item === "string") {
              assertSafeCodegenToken(item, `${childLocation}[${index}]`);
              assertSafeOptionalUrlValue(item, `${childLocation}[${index}]`);
            }
          });
        }

        if (key === "default" && typeof value === "string") {
          assertSafeCodegenToken(value, childLocation);
          assertSafeOptionalUrlValue(value, childLocation);
        }

        if (key === "discriminator") {
          const disc = asRecord(value);
          if (disc) {
            if (typeof disc.propertyName === "string") {
              assertSafeCodegenToken(disc.propertyName, `${childLocation}.propertyName`);
            }
            const mapping = asRecord(disc.mapping);
            if (mapping) {
              for (const [mKey, mVal] of Object.entries(mapping)) {
                assertSafeCodegenToken(mKey, `${childLocation}.mapping.${mKey}`);
                if (typeof mVal === "string") {
                  const isSafeLocalRef = LOCAL_REF_PATTERN.test(mVal) && !mVal.includes("..");
                  const isSafeBareSchema =
                    SAFE_SCHEMA_NAME_PATTERN.test(mVal) && !mVal.includes("..");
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
            for (const mediaType of Object.keys(contentMap)) {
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
            for (const propName of Object.keys(propsMap)) {
              assertSafeCodegenToken(propName, `${childLocation}.${propName}`);
            }
          }
        }
      }

      walk(value, childLocation, depth + 1, !inNameKeyedMap && NAME_KEYED_MAPS.has(key));
    }
  };

  walk(root, label, 0, false);

  // 2. Root, path, and operation servers + path/operation/parameter/security token checks.
  assertSafeServers(root.servers, `${label}.servers`);
  assertSafeSecurityRequirements(root.security, `${label}.security`);

  for (const [pathKey, rawPathItem] of Object.entries(paths)) {
    const pathLoc = `${label}.paths[${JSON.stringify(pathKey)}]`;
    assertSafePathKey(pathKey, pathLoc);
    const pathItem = asRecord(rawPathItem);
    if (!pathItem) continue;

    assertSafeServers(pathItem.servers, `${pathLoc}.servers`);
    if (Array.isArray(pathItem.parameters)) {
      pathItem.parameters.forEach((param, idx) => {
        const rec = asRecord(param);
        if (typeof rec?.name === "string") {
          assertSafeCodegenToken(rec.name, `${pathLoc}.parameters[${idx}].name`);
        }
      });
    }

    for (const [method, rawOp] of Object.entries(pathItem)) {
      if (!HTTP_METHODS.has(method)) continue;
      const op = asRecord(rawOp);
      if (!op) continue;
      const opLoc = `${pathLoc}.${method}`;

      assertSafeServers(op.servers, `${opLoc}.servers`);
      if (typeof op.operationId === "string") {
        assertSafeCodegenToken(op.operationId, `${opLoc}.operationId`);
      }
      if (Array.isArray(op.tags)) {
        op.tags.forEach((tag, idx) => {
          if (typeof tag === "string") {
            assertSafeCodegenToken(tag, `${opLoc}.tags[${idx}]`);
          }
        });
      }
      if (Array.isArray(op.parameters)) {
        op.parameters.forEach((param, idx) => {
          const rec = asRecord(param);
          if (typeof rec?.name === "string") {
            assertSafeCodegenToken(rec.name, `${opLoc}.parameters[${idx}].name`);
          }
        });
      }
      assertSafeSecurityRequirements(op.security, `${opLoc}.security`);
    }
  }

  // 3. Components schema and securityScheme names.
  const components = asRecord(root.components);
  const schemas = asRecord(components?.schemas);
  if (schemas) {
    for (const schemaName of Object.keys(schemas)) {
      assertSafeCodegenToken(schemaName, `${label}.components.schemas.${schemaName}`);
    }
  }
  const securitySchemes = asRecord(components?.securitySchemes);
  if (securitySchemes) {
    for (const [schemeName, rawScheme] of Object.entries(securitySchemes)) {
      assertSafeCodegenToken(schemeName, `${label}.components.securitySchemes.${schemeName}`);
      const scheme = asRecord(rawScheme);
      if (typeof scheme?.name === "string") {
        assertSafeCodegenToken(
          scheme.name,
          `${label}.components.securitySchemes.${schemeName}.name`,
        );
      }
    }
  }
}
