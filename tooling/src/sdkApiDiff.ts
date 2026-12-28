import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

import { sanitizeMarkdownInline } from "./adoptReport.js";
import { diffExports, parseExports } from "./exportsSnapshot.js";
import { capture, captureRaw } from "./proc.js";

/**
 * Compare the public TypeScript surface of generated SDK trees (`src/trading`
 * and `src/market-data`) between a git baseline (`HEAD`) and the working tree.
 *
 * This is the authoritative SDK compatibility gate for `bot/openapi-adopt`:
 * upstream OpenAPI contract changes mark the PR as Draft (`breaking: true`)
 * only when they remove or incompatibly alter public TypeScript declarations
 * consumers compile against.
 */

export type SemverBump = "major" | "minor" | "patch" | "none";

export interface SurfaceChange {
  kind: "breaking" | "additive";
  category:
    | "export"
    | "class"
    | "method"
    | "interface"
    | "property"
    | "enum"
    | "enum-member"
    | "type"
    | "function";
  symbol: string;
  detail: string;
}

export interface SdkApiDiffResult {
  breaking: boolean;
  semver: SemverBump;
  runtimeChanged: boolean;
  unclassifiedRuntimeFiles: string[];
  breakingChanges: SurfaceChange[];
  additiveChanges: SurfaceChange[];
  changedFiles: string[];
}

export interface CompareGeneratedFileMapsOptions {
  covariantOutputModels?: ReadonlySet<string>;
}

interface ParamSig {
  optional: boolean;
  type: string;
}

interface MethodSig {
  name: string;
  params: ParamSig[];
  returnType: string;
  httpMethod?: string;
  urlPath?: string;
  requiredRuntimeParams?: string[];
  queryKeys?: string[];
  headerKeys?: string[];
  queryParamSpecs?: Record<string, string>;
  staticHeaders?: Record<string, string>;
  authHeaders?: string[];
  responseWrapper?: string;
  sseContract?: string;
}

interface FromJsonFieldContract {
  wireKeys: string[];
  dateMode: "date" | "none";
  converters: string[];
  containerKind: string;
}

interface ToJsonFieldContract {
  wireKey: string;
  dateMode: "date" | "date-time" | "none";
  converters: string[];
  containerKind: string;
}

interface OneOfDiscriminatorContract {
  propertyName: string;
  mapping: Record<string, string>;
}

interface ModelWireContract {
  fromJsonFields: Map<string, Map<string, FromJsonFieldContract>>;
  toJsonFieldsByTsProp: Map<string, Map<string, ToJsonFieldContract>>;
  discriminators: Map<string, OneOfDiscriminatorContract>;
  instanceOfRequiredKeys: Map<string, string[]>;
}

interface PropertySig {
  name: string;
  optional: boolean;
  readonly: boolean;
  type: string;
}

interface IndexSig {
  keyType: string;
  readonly: boolean;
  valueType: string;
}

interface FileDeclarations {
  exports: Set<string>;
  classes: Map<string, Map<string, MethodSig>>;
  interfaces: Map<
    string,
    {
      isApiFile: boolean;
      extendsTypes: string[];
      props: Map<string, PropertySig>;
      indexSignatures: Map<string, IndexSig>;
    }
  >;
  enums: Map<string, Map<string, string>>;
  consts: Map<string, string>;
  namedReExports: Set<string>;
  typeAliases: Map<string, string>;
  functions: Map<string, { params: ParamSig[]; returnType: string }>;
}

const PRINTER = ts.createPrinter({ removeComments: true });

function isExported(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function printNodeNormalized(node: ts.Node, sf: ts.SourceFile): string {
  return PRINTER.printNode(ts.EmitHint.Unspecified, node, sf)
    .replace(/\s+/g, " ")
    .trim();
}

function extractParams(
  params: ts.NodeArray<ts.ParameterDeclaration>,
  sf: ts.SourceFile,
): ParamSig[] {
  return params.map((p) => ({
    optional: Boolean(p.questionToken || p.initializer || p.dotDotDotToken),
    type: p.type ? printNodeNormalized(p.type, sf) : "any",
  }));
}

function splitTopLevelUnion(typeText: string): string[] | null {
  const parts: string[] = [];
  let current = "";
  let depthAngle = 0;
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let inQuote: string | null = null;

  for (let i = 0; i < typeText.length; i += 1) {
    const ch = typeText[i]!;
    if (inQuote) {
      current += ch;
      if (ch === "\\" && i + 1 < typeText.length) {
        current += typeText[++i]!;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      current += ch;
      continue;
    }
    if (ch === "<") depthAngle += 1;
    else if (ch === ">") depthAngle = Math.max(0, depthAngle - 1);
    else if (ch === "(") depthParen += 1;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);

    if (
      ch === "|" &&
      depthAngle === 0 &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0
    ) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts.length > 0 ? parts : null;
}

function stripOuterParens(typeText: string): string {
  let cur = typeText.trim();
  while (cur.startsWith("(") && cur.endsWith(")")) {
    let depth = 0;
    let inQuote: string | null = null;
    let wrapsAll = true;
    for (let i = 0; i < cur.length; i += 1) {
      const ch = cur[i]!;
      if (inQuote) {
        if (ch === "\\" && i + 1 < cur.length) i += 1;
        else if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        inQuote = ch;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0 && i < cur.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    cur = cur.slice(1, -1).trim();
  }
  return cur;
}

function flattenTopLevelUnion(typeText: string): string[] | null {
  const stripped = stripOuterParens(typeText);
  if (!stripped) return null;
  const parts = splitTopLevelUnion(stripped);
  if (!parts) return null;
  if (parts.length === 1) {
    return [stripOuterParens(parts[0]!)];
  }
  const out: string[] = [];
  for (const part of parts) {
    const nested = flattenTopLevelUnion(part);
    if (nested) out.push(...nested);
  }
  return out.length > 0 ? out : null;
}

function normalizeUnionMembers(typeText: string): Set<string> | null {
  const members = flattenTopLevelUnion(typeText);
  if (!members) return null;
  // In TypeScript, `any` absorbs every other union member (`T | any` reduces to `any`),
  // and `never` is the identity element of a union (`T | never` reduces to `T`).
  if (members.includes("any")) {
    return new Set(["any"]);
  }
  const nonNever = members.filter((m) => m !== "never");
  return new Set(nonNever.length > 0 ? nonNever : ["never"]);
}

function isSameTopLevelUnion(oldType: string, newType: string): boolean {
  if (oldType === newType) return true;
  const oldSet = normalizeUnionMembers(oldType);
  const newSet = normalizeUnionMembers(newType);
  if (!oldSet || !newSet) return false;
  return oldSet.size === newSet.size && [...oldSet].every((m) => newSet.has(m));
}

function isPureUnionWidening(
  oldType: string,
  newType: string,
  { requireMultiMemberOld = false }: { requireMultiMemberOld?: boolean } = {},
): boolean {
  if (isSameTopLevelUnion(oldType, newType)) return true;
  const oldSet = normalizeUnionMembers(oldType);
  const newSet = normalizeUnionMembers(newType);
  if (!oldSet || !newSet) return false;
  if (requireMultiMemberOld && oldSet.size < 2) return false;
  if (oldSet.has("any")) return false;
  if (newSet.has("any")) {
    // Degrading a typed parameter, property, or alias to `any` erases caller
    // type safety and must always be classified as breaking.
    return false;
  }
  // Adding `null` or `undefined` to a type is a breaking change for callers reading it;
  // only allow widening with concrete non-nullish members.
  const oldHasNullish = oldSet.has("null") || oldSet.has("undefined");
  const newAddsNullish = !oldHasNullish && (newSet.has("null") || newSet.has("undefined"));
  if (newAddsNullish) return false;
  return [...oldSet].every((m) => newSet.has(m)) && newSet.size > oldSet.size;
}

function isAnyIndexValueType(typeText: string): boolean {
  const normalized = normalizeUnionMembers(typeText);
  return normalized !== null && normalized.has("any");
}

const BUILTIN_TYPE_NAMES = new Set([
  "any",
  "unknown",
  "void",
  "never",
  "null",
  "undefined",
  "string",
  "number",
  "boolean",
  "object",
  "symbol",
  "bigint",
  "Array",
  "ReadonlyArray",
  "Promise",
  "Record",
  "Omit",
  "Pick",
  "Partial",
  "Required",
  "Set",
  "Map",
  "Date",
  "Blob",
  "Response",
  "RequestInit",
  "runtime",
  "ApiResponse",
  "SSEApiResponse",
  "SseSubscription",
  "SseOptions",
  "InitOverrideFunction",
]);

function extractTypeIdentifiers(typeText: string): string[] {
  const withoutStrings = typeText
    .replace(/'(?:\\.|[^'\\])*'/g, " ")
    .replace(/"(?:\\.|[^"\\])*"/g, " ")
    .replace(/`(?:\\.|[^`\\])*`/g, " ");
  const ids: string[] = [];
  for (const match of withoutStrings.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
    const id = match[0];
    if (!BUILTIN_TYPE_NAMES.has(id)) ids.push(id);
  }
  return ids;
}

function expandTypeClosure(
  seeds: ReadonlySet<string>,
  deps: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const visited = new Set<string>();
  const queue = [...seeds];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const next = deps.get(cur);
    if (!next) continue;
    for (const ref of next) {
      if (!visited.has(ref)) queue.push(ref);
    }
  }
  return visited;
}

/**
 * Determine which `/models/*.ts` interfaces in each target scope (`src/trading`
 * or `src/market-data`) are strictly contravariant request inputs by tracing
 * `/apis/*.ts` parameter vs return types (avoiding brittle `*Request` name
 * heuristics that misclassify response models like `TokenizationRequest`).
 */
function computeRequestOnlyModelsByScope(
  files: ReadonlyMap<string, string>,
  covariantOutputModels?: ReadonlySet<string>,
): Map<string, Set<string>> {
  const scopes = new Map<
    string,
    {
      inputSeeds: Set<string>;
      outputSeeds: Set<string>;
      modelDeps: Map<string, Set<string>>;
    }
  >();

  const getScope = (scope: string) => {
    let entry = scopes.get(scope);
    if (!entry) {
      entry = {
        inputSeeds: new Set(),
        outputSeeds: new Set(covariantOutputModels ?? []),
        modelDeps: new Map(),
      };
      scopes.set(scope, entry);
    }
    return entry;
  };

  for (const [relPath, src] of files) {
    if (relPath.endsWith("/runtime.ts") || relPath.endsWith("/index.ts")) continue;
    const scope = targetPrefix(relPath);
    const bucket = getScope(scope);
    const decls = extractDeclarations(relPath, src);

    if (relPath.includes("/apis/")) {
      for (const iface of decls.interfaces.values()) {
        for (const ext of iface.extendsTypes) {
          for (const id of extractTypeIdentifiers(ext)) bucket.inputSeeds.add(id);
        }
        for (const prop of iface.props.values()) {
          for (const id of extractTypeIdentifiers(prop.type)) bucket.inputSeeds.add(id);
        }
        for (const idx of iface.indexSignatures.values()) {
          for (const id of extractTypeIdentifiers(idx.valueType)) bucket.inputSeeds.add(id);
        }
      }
      for (const methods of decls.classes.values()) {
        for (const m of methods.values()) {
          for (const p of m.params) {
            for (const id of extractTypeIdentifiers(p.type)) bucket.inputSeeds.add(id);
          }
          for (const id of extractTypeIdentifiers(m.returnType)) bucket.outputSeeds.add(id);
        }
      }
    } else if (relPath.includes("/models/")) {
      for (const [ifaceName, iface] of decls.interfaces) {
        let depSet = bucket.modelDeps.get(ifaceName);
        if (!depSet) {
          depSet = new Set();
          bucket.modelDeps.set(ifaceName, depSet);
        }
        for (const ext of iface.extendsTypes) {
          for (const id of extractTypeIdentifiers(ext)) depSet.add(id);
        }
        for (const prop of iface.props.values()) {
          for (const id of extractTypeIdentifiers(prop.type)) depSet.add(id);
        }
        for (const idx of iface.indexSignatures.values()) {
          for (const id of extractTypeIdentifiers(idx.valueType)) depSet.add(id);
        }
      }
      for (const [typeName, typeText] of decls.typeAliases) {
        let depSet = bucket.modelDeps.get(typeName);
        if (!depSet) {
          depSet = new Set();
          bucket.modelDeps.set(typeName, depSet);
        }
        for (const id of extractTypeIdentifiers(typeText)) depSet.add(id);
      }
    }
  }

  const result = new Map<string, Set<string>>();
  for (const [scope, bucket] of scopes) {
    const allInputs = expandTypeClosure(bucket.inputSeeds, bucket.modelDeps);
    const allOutputs = expandTypeClosure(bucket.outputSeeds, bucket.modelDeps);
    const requestOnly = new Set<string>();
    for (const modelName of allInputs) {
      if (!allOutputs.has(modelName)) {
        requestOnly.add(modelName);
      }
    }
    result.set(scope, requestOnly);
  }
  return result;
}

function extractConstEnumObject(expr: ts.Expression, sf: ts.SourceFile): Map<string, string> | null {
  let inner = expr;
  while (ts.isAsExpression(inner) || ts.isParenthesizedExpression(inner)) {
    inner = inner.expression;
  }
  if (!ts.isObjectLiteralExpression(inner)) return null;
  const members = new Map<string, string>();
  for (const prop of inner.properties) {
    if (!ts.isPropertyAssignment(prop)) return null;
    const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
      ? prop.name.text
      : printNodeNormalized(prop.name, sf);
    members.set(key, printNodeNormalized(prop.initializer, sf));
  }
  return members;
}

function classifyQueryParamSerialization(expr: ts.Expression, sf: ts.SourceFile): string {
  const text = printNodeNormalized(expr, sf);
  if (/\.toISOString\(\)\s*\.substring\(\s*0\s*,\s*10\s*\)/.test(text) || /\.substring\(\s*0\s*,\s*10\s*\)/.test(text)) {
    return "date";
  }
  if (/\.toISOString\(\)/.test(text)) {
    return "date-time";
  }
  if (/\.join\s*\(/.test(text)) {
    return "csv";
  }
  return "raw";
}

function extractWireContract(
  body: ts.Block | undefined,
  sf: ts.SourceFile,
): {
  httpMethod?: string;
  urlPath?: string;
  requiredRuntimeParams?: string[];
  queryKeys?: string[];
  headerKeys?: string[];
  queryParamSpecs?: Record<string, string>;
  staticHeaders?: Record<string, string>;
  authHeaders?: string[];
  responseWrapper?: string;
  sseContract?: string;
} {
  if (!body) return {};
  let httpMethod: string | undefined;
  let urlPath: string | undefined;
  const requiredSet = new Set<string>();
  const queryKeySet = new Set<string>();
  const headerKeySet = new Set<string>();
  const queryParamSpecs: Record<string, string> = {};
  const staticHeaders: Record<string, string> = {};
  const authHeaderSet = new Set<string>();
  const localObjectLiterals = new Map<string, ts.ObjectLiteralExpression>();
  let responseWrapper: string | undefined;
  let sseContract: string | undefined;

  const SSE_CONTRACT_KEYS = new Set([
    "reconnect",
    "bounded",
    "hasInitialQueryCursor",
    "defaultIdleTimeoutMs",
    "configuredLastEventId",
    "initialLastEventId",
    "initialCursorQueryParams",
    "sandboxServerIndex",
    "servers",
    "initialCursorParam",
    "terminalParam",
    "lastEventIdHeader",
  ]);

  const collectSseParts = (obj: ts.ObjectLiteralExpression): string[] => {
    const parts: string[] = [];
    for (const prop of obj.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
        SSE_CONTRACT_KEYS.has(prop.name.text)
      ) {
        parts.push(`${prop.name.text}=${printNodeNormalized(prop.initializer, sf)}`);
      }
    }
    return parts;
  };

  const visit = (node: ts.Node, inAuthBlock: boolean, inSseAuthCallback: boolean): void => {
    const nextInAuth =
      inAuthBlock ||
      (ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "resolveRequestAuth") ||
      (ts.isPropertyAssignment(node) &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
        (node.name.text === "resolveRequestAuth" || node.name.text === "resolveAuth"));

    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      localObjectLiterals.set(node.name.text, node.initializer);
    }

    if (
      urlPath === undefined &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "urlPath" &&
      node.initializer &&
      (ts.isStringLiteral(node.initializer) ||
        ts.isNoSubstitutionTemplateLiteral(node.initializer))
    ) {
      urlPath = node.initializer.text;
    }

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      let target: string | undefined;
      let wireKey: string | undefined;
      if (
        ts.isElementAccessExpression(node.left) &&
        ts.isIdentifier(node.left.expression) &&
        (ts.isStringLiteral(node.left.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(node.left.argumentExpression))
      ) {
        target = node.left.expression.text;
        wireKey = node.left.argumentExpression.text;
      } else if (
        ts.isPropertyAccessExpression(node.left) &&
        ts.isIdentifier(node.left.expression)
      ) {
        target = node.left.expression.text;
        wireKey = node.left.name.text;
      }
      if (target && wireKey) {
        if (target === "queryParameters") {
          queryKeySet.add(wireKey);
          const mode = classifyQueryParamSerialization(node.right, sf);
          const prevMode = queryParamSpecs[wireKey];
          if (!prevMode || prevMode === "raw") {
            queryParamSpecs[wireKey] = mode;
          } else if (prevMode !== mode) {
            queryParamSpecs[wireKey] = [prevMode, mode].sort().join("|");
          }
        } else if (target === "headerParameters" || target === "streamHeaders") {
          headerKeySet.add(wireKey);
          const isSseAuthHeader =
            inSseAuthCallback &&
            target === "streamHeaders" &&
            wireKey.toLowerCase() !== "last-event-id";
          if (nextInAuth || isSseAuthHeader) {
            authHeaderSet.add(wireKey);
          } else if (
            ts.isStringLiteral(node.right) ||
            ts.isNoSubstitutionTemplateLiteral(node.right)
          ) {
            staticHeaders[wireKey] = node.right.text;
          }
        }
      }
    }

    if (
      ts.isNewExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "runtime"
    ) {
      const ctorName = node.expression.name.text;
      if (
        ctorName === "RequiredError" &&
        node.arguments &&
        node.arguments.length >= 1
      ) {
        const firstArg = node.arguments[0]!;
        if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
          requiredSet.add(firstArg.text);
        }
      } else if (ctorName.endsWith("ApiResponse")) {
        responseWrapper = ctorName;
      }
    }

    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "open" &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      ts.isIdentifier(node.expression.expression.expression) &&
      node.expression.expression.expression.text === "runtime" &&
      node.expression.expression.name.text === "SSEApiResponse"
    ) {
      responseWrapper = "SSEApiResponse";
    }

    let sseAuthCallbackArg: ts.Expression | undefined;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
      (node.expression.name.text === "request" ||
        node.expression.name.text === "requestSse")
    ) {
      const isSseCall = node.expression.name.text === "requestSse";
      const firstArg = node.arguments[0];
      const sseParts: string[] = [];
      if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
        for (const prop of firstArg.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
          ) {
            const propName = prop.name.text;
            if (
              httpMethod === undefined &&
              propName === "method" &&
              (ts.isStringLiteral(prop.initializer) ||
                ts.isNoSubstitutionTemplateLiteral(prop.initializer))
            ) {
              httpMethod = prop.initializer.text.toUpperCase();
            }
          }
        }
        if (isSseCall) {
          sseParts.push(...collectSseParts(firstArg));
        }
      }
      if (isSseCall) {
        const thirdArg = node.arguments[2];
        const metadataObj =
          thirdArg && ts.isObjectLiteralExpression(thirdArg)
            ? thirdArg
            : thirdArg && ts.isIdentifier(thirdArg)
              ? localObjectLiterals.get(thirdArg.text)
              : undefined;
        if (metadataObj) {
          sseParts.push(...collectSseParts(metadataObj));
        }
        if (sseParts.length > 0) {
          sseContract = [...new Set(sseParts)].sort().join(";");
        }
        sseAuthCallbackArg = node.arguments[4];
      }
    }

    ts.forEachChild(node, (child) =>
      visit(
        child,
        nextInAuth,
        inSseAuthCallback || (sseAuthCallbackArg !== undefined && child === sseAuthCallbackArg),
      ),
    );
  };

  visit(body, false, false);
  return {
    httpMethod,
    urlPath,
    requiredRuntimeParams: requiredSet.size > 0 ? [...requiredSet].sort() : undefined,
    queryKeys: queryKeySet.size > 0 ? [...queryKeySet].sort() : undefined,
    headerKeys: headerKeySet.size > 0 ? [...headerKeySet].sort() : undefined,
    queryParamSpecs: Object.keys(queryParamSpecs).length > 0 ? queryParamSpecs : undefined,
    staticHeaders: Object.keys(staticHeaders).length > 0 ? staticHeaders : undefined,
    authHeaders: authHeaderSet.size > 0 ? [...authHeaderSet].sort() : undefined,
    responseWrapper,
    sseContract,
  };
}

function extractModelWireContract(filePath: string, source: string): ModelWireContract {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const fromJsonFields = new Map<string, Map<string, FromJsonFieldContract>>();
  const toJsonFieldsByTsProp = new Map<string, Map<string, ToJsonFieldContract>>();
  const discriminators = new Map<string, OneOfDiscriminatorContract>();
  const instanceOfRequiredKeys = new Map<string, string[]>();

  const analyzeExpr = (expr: ts.Expression, baseIdent: string) => {
    const keys = new Set<string>();
    const converters = new Set<string>();
    let hasNewDate = false;
    let hasDateOnly = false;
    let hasIsoString = false;
    let containerKind = "scalar";

    const walk = (n: ts.Node): void => {
      if (
        ts.isElementAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === baseIdent &&
        (ts.isStringLiteral(n.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(n.argumentExpression))
      ) {
        keys.add(n.argumentExpression.text);
      }
      if (ts.isNewExpression(n) && ts.isIdentifier(n.expression)) {
        if (n.expression.text === "Date") hasNewDate = true;
        if (n.expression.text === "Set") containerKind = "set";
      }
      if (ts.isCallExpression(n)) {
        if (ts.isIdentifier(n.expression)) {
          const name = n.expression.text;
          if (name === "mapValues") containerKind = "mapValues";
          else if (/(?:FromJSON|FromJSONTyped|ToJSON|ToJSONTyped)$/.test(name)) {
            converters.add(name);
          }
        } else if (ts.isPropertyAccessExpression(n.expression)) {
          const m = n.expression.name.text;
          if (m === "mapValues") containerKind = "mapValues";
          else if (m === "map" && containerKind === "scalar") containerKind = "array";
          else if (m === "from" && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === "Array") {
            containerKind = "set";
          } else if (m === "toISOString") {
            hasIsoString = true;
          } else if (m === "substring") {
            const argsText = n.arguments.map((a) => printNodeNormalized(a, sf)).join(",");
            if (argsText === "0,10") hasDateOnly = true;
          }
        }
        for (const arg of n.arguments) {
          if (ts.isIdentifier(arg) && /(?:FromJSON|FromJSONTyped|ToJSON|ToJSONTyped)$/.test(arg.text)) {
            converters.add(arg.text);
          }
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(expr);
    return {
      keys: [...keys].sort(),
      converters: [...converters].sort(),
      hasNewDate,
      hasDateOnly,
      hasIsoString,
      containerKind,
    };
  };

  // Pre-collect `'key' in value` guards and helper calls inside non-exported
  // validation helpers (e.g. `findInvalidActivityEventV2Field`) so strict SSE
  // `instanceOf*` predicates inherit their required field contracts.
  const helperDirectInKeys = new Map<string, Set<string>>();
  const helperCalls = new Map<string, Set<string>>();
  for (const stmt of sf.statements) {
    if (isExported(stmt) || !ts.isFunctionDeclaration(stmt) || !stmt.name || !stmt.body) {
      continue;
    }
    const helperName = stmt.name.text;
    const inKeys = new Set<string>();
    const calls = new Set<string>();
    const walkHelper = (n: ts.Node): void => {
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.InKeyword &&
        (ts.isStringLiteral(n.left) || ts.isNoSubstitutionTemplateLiteral(n.left))
      ) {
        inKeys.add(n.left.text);
      }
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        calls.add(n.expression.text);
      }
      ts.forEachChild(n, walkHelper);
    };
    walkHelper(stmt.body);
    helperDirectInKeys.set(helperName, inKeys);
    helperCalls.set(helperName, calls);
  }

  const collectHelperInKeys = (helperName: string, seen = new Set<string>()): Set<string> => {
    const out = new Set<string>();
    if (seen.has(helperName)) return out;
    seen.add(helperName);
    for (const k of helperDirectInKeys.get(helperName) ?? []) out.add(k);
    for (const callee of helperCalls.get(helperName) ?? []) {
      if (helperDirectInKeys.has(callee)) {
        for (const k of collectHelperInKeys(callee, seen)) out.add(k);
      }
    }
    return out;
  };

  for (const stmt of sf.statements) {
    if (!isExported(stmt) || !ts.isFunctionDeclaration(stmt) || !stmt.name || !stmt.body) {
      continue;
    }
    const fnName = stmt.name.text;

    if (fnName.startsWith("instanceOf")) {
      const reqKeys = new Set<string>();
      const walkInst = (n: ts.Node): void => {
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.InKeyword &&
          (ts.isStringLiteral(n.left) || ts.isNoSubstitutionTemplateLiteral(n.left))
        ) {
          reqKeys.add(n.left.text);
        }
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          helperDirectInKeys.has(n.expression.text)
        ) {
          for (const k of collectHelperInKeys(n.expression.text)) {
            reqKeys.add(k);
          }
        }
        ts.forEachChild(n, walkInst);
      };
      walkInst(stmt.body);
      instanceOfRequiredKeys.set(fnName, [...reqKeys].sort());
      continue;
    }

    if (fnName.endsWith("FromJSONTyped") || fnName.endsWith("FromJSON")) {
      const fieldMap = new Map<string, FromJsonFieldContract>();
      const extractFromObjectLiteral = (obj: ts.ObjectLiteralExpression): void => {
        for (const prop of obj.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
          ) {
            const tsProp = prop.name.text;
            const info = analyzeExpr(prop.initializer, "json");
            if (info.keys.length > 0 || info.converters.length > 0) {
              fieldMap.set(tsProp, {
                wireKeys: info.keys,
                dateMode: info.hasNewDate ? "date" : "none",
                converters: info.converters,
                containerKind: info.containerKind,
              });
            }
          }
        }
      };
      const walkFrom = (n: ts.Node): void => {
        if (ts.isSwitchStatement(n)) {
          let propName: string | undefined;
          if (
            ts.isElementAccessExpression(n.expression) &&
            ts.isIdentifier(n.expression.expression) &&
            n.expression.expression.text === "json" &&
            (ts.isStringLiteral(n.expression.argumentExpression) ||
              ts.isNoSubstitutionTemplateLiteral(n.expression.argumentExpression))
          ) {
            propName = n.expression.argumentExpression.text;
          }
          if (propName) {
            const mapping: Record<string, string> = {};
            for (const clause of n.caseBlock.clauses) {
              if (
                ts.isCaseClause(clause) &&
                (ts.isStringLiteral(clause.expression) ||
                  ts.isNoSubstitutionTemplateLiteral(clause.expression))
              ) {
                const tag = clause.expression.text;
                const targetCalls: string[] = [];
                const findCalls = (cn: ts.Node): void => {
                  if (
                    ts.isCallExpression(cn) &&
                    ts.isIdentifier(cn.expression) &&
                    /(?:FromJSON|FromJSONTyped)$/.test(cn.expression.text)
                  ) {
                    targetCalls.push(cn.expression.text);
                  }
                  ts.forEachChild(cn, findCalls);
                };
                for (const cs of clause.statements) findCalls(cs);
                mapping[tag] = targetCalls.sort().join(",") || "unknown";
              }
            }
            if (Object.keys(mapping).length > 0) {
              discriminators.set(fnName, { propertyName: propName, mapping });
            }
          }
        }
        const unwrapObjectLiteral = (
          expr: ts.Expression | undefined,
        ): ts.ObjectLiteralExpression | null => {
          let cur = expr;
          while (
            cur &&
            (ts.isAsExpression(cur) ||
              ts.isParenthesizedExpression(cur) ||
              ts.isSatisfiesExpression(cur) ||
              ts.isTypeAssertionExpression(cur))
          ) {
            cur = cur.expression;
          }
          return cur && ts.isObjectLiteralExpression(cur) ? cur : null;
        };
        if (ts.isReturnStatement(n)) {
          const retObj = unwrapObjectLiteral(n.expression);
          if (retObj) extractFromObjectLiteral(retObj);
        } else if (
          ts.isVariableDeclaration(n) &&
          ts.isIdentifier(n.name) &&
          n.name.text === "result"
        ) {
          const initObj = unwrapObjectLiteral(n.initializer);
          if (initObj) extractFromObjectLiteral(initObj);
        }
        ts.forEachChild(n, walkFrom);
      };
      walkFrom(stmt.body);
      if (fieldMap.size > 0) {
        fromJsonFields.set(fnName, fieldMap);
      }
      continue;
    }

    if (fnName.endsWith("ToJSONTyped") || fnName.endsWith("ToJSON")) {
      const byTsProp = new Map<string, ToJsonFieldContract>();
      const walkTo = (n: ts.Node): void => {
        let retObj: ts.ObjectLiteralExpression | null = null;
        if (ts.isReturnStatement(n) && n.expression) {
          let cur: ts.Expression = n.expression;
          while (
            ts.isAsExpression(cur) ||
            ts.isParenthesizedExpression(cur) ||
            ts.isSatisfiesExpression(cur) ||
            ts.isTypeAssertionExpression(cur)
          ) {
            cur = cur.expression;
          }
          if (ts.isObjectLiteralExpression(cur)) retObj = cur;
        }
        if (retObj) {
          for (const prop of retObj.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
            ) {
              const wireKey = prop.name.text;
              const info = analyzeExpr(prop.initializer, "value");
              if (info.keys.length === 1) {
                const tsProp = info.keys[0]!;
                const dateMode: "date" | "date-time" | "none" = info.hasDateOnly
                  ? "date"
                  : info.hasIsoString
                    ? "date-time"
                    : "none";
                byTsProp.set(tsProp, {
                  wireKey,
                  dateMode,
                  converters: info.converters,
                  containerKind: info.containerKind,
                });
              }
            }
          }
        }
        ts.forEachChild(n, walkTo);
      };
      walkTo(stmt.body);
      if (byTsProp.size > 0) {
        toJsonFieldsByTsProp.set(fnName, byTsProp);
      }
    }
  }

  return {
    fromJsonFields,
    toJsonFieldsByTsProp,
    discriminators,
    instanceOfRequiredKeys,
  };
}

function compareModelWireContracts(
  scope: string,
  oldContract: ModelWireContract,
  newContract: ModelWireContract,
  newDecls: FileDeclarations,
  breaking: SurfaceChange[],
): void {
  const stillPresentInterfaceProps = new Set<string>();
  const stillMutableInterfaceProps = new Set<string>();
  const stillRequiredInterfaceProps = new Set<string>();
  for (const iface of newDecls.interfaces.values()) {
    for (const [pName, prop] of iface.props) {
      stillPresentInterfaceProps.add(pName);
      if (!prop.readonly) stillMutableInterfaceProps.add(pName);
      if (!prop.optional) stillRequiredInterfaceProps.add(pName);
    }
  }

  for (const [fnName, oldFields] of oldContract.fromJsonFields) {
    const newFields = newContract.fromJsonFields.get(fnName);
    if (!newFields) {
      if (
        newDecls.functions.has(fnName) &&
        [...oldFields.keys()].some((p) => stillPresentInterfaceProps.has(p))
      ) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}`,
          detail: `deserialization field mapping removed from ${fnName}`,
        });
      }
      continue;
    }
    for (const [tsProp, oldF] of oldFields) {
      const newF = newFields.get(tsProp);
      if (!newF) {
        if (stillPresentInterfaceProps.has(tsProp)) {
          breaking.push({
            kind: "breaking",
            category: "function",
            symbol: `${scope}:${fnName}.${tsProp}`,
            detail: `deserialization mapping for "${tsProp}" (wire key(s) [${oldF.wireKeys.join(", ")}]) removed`,
          });
        }
        continue;
      }
      if (oldF.wireKeys.join(",") !== newF.wireKeys.join(",")) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}.${tsProp}`,
          detail: `deserialization wire key(s) changed from [${oldF.wireKeys.join(", ")}] to [${newF.wireKeys.join(", ")}]`,
        });
      }
      if (oldF.dateMode !== newF.dateMode) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}.${tsProp}`,
          detail: `deserialization date mode changed from ${oldF.dateMode} to ${newF.dateMode}`,
        });
      }
      if (oldF.containerKind !== newF.containerKind) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}.${tsProp}`,
          detail: `deserialization container kind changed from ${oldF.containerKind} to ${newF.containerKind}`,
        });
      }
      if (oldF.converters.join(",") !== newF.converters.join(",")) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}.${tsProp}`,
          detail: `deserialization converter(s) changed from [${oldF.converters.join(", ")}] to [${newF.converters.join(", ")}]`,
        });
      }
    }
  }

  for (const [fnName, oldByProp] of oldContract.toJsonFieldsByTsProp) {
    const newByProp = newContract.toJsonFieldsByTsProp.get(fnName);
    if (!newByProp) {
      if (
        newDecls.functions.has(fnName) &&
        [...oldByProp.keys()].some((p) => stillMutableInterfaceProps.has(p))
      ) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}`,
          detail: `serialization field mapping removed from ${fnName}`,
        });
      }
      continue;
    }
    for (const [tsProp, oldF] of oldByProp) {
      const newF = newByProp.get(tsProp);
      if (!newF) {
        if (stillMutableInterfaceProps.has(tsProp)) {
          breaking.push({
            kind: "breaking",
            category: "function",
            symbol: `${scope}:${fnName}.${tsProp}`,
            detail: `serialization mapping for "${tsProp}" (wire key "${oldF.wireKey}") removed`,
          });
        }
        continue;
      }
      if (oldF.wireKey !== newF.wireKey) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}.${tsProp}`,
          detail: `serialization wire key changed from "${oldF.wireKey}" to "${newF.wireKey}"`,
        });
      }
      if (oldF.dateMode !== newF.dateMode) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}.${tsProp}`,
          detail: `serialization date format changed from ${oldF.dateMode} to ${newF.dateMode}`,
        });
      }
      if (oldF.containerKind !== newF.containerKind) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}.${tsProp}`,
          detail: `serialization container kind changed from ${oldF.containerKind} to ${newF.containerKind}`,
        });
      }
      if (oldF.converters.join(",") !== newF.converters.join(",")) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}.${tsProp}`,
          detail: `serialization converter(s) changed from [${oldF.converters.join(", ")}] to [${newF.converters.join(", ")}]`,
        });
      }
    }
  }

  for (const [fnName, oldDisc] of oldContract.discriminators) {
    const newDisc = newContract.discriminators.get(fnName);
    if (!newDisc) {
      breaking.push({
        kind: "breaking",
        category: "function",
        symbol: `${scope}:${fnName}`,
        detail: `oneOf discriminator switch on "${oldDisc.propertyName}" removed`,
      });
      continue;
    }
    if (oldDisc.propertyName !== newDisc.propertyName) {
      breaking.push({
        kind: "breaking",
        category: "function",
        symbol: `${scope}:${fnName}`,
        detail: `oneOf discriminator property changed from "${oldDisc.propertyName}" to "${newDisc.propertyName}"`,
      });
    }
    for (const [tag, oldTarget] of Object.entries(oldDisc.mapping)) {
      const newTarget = newDisc.mapping[tag];
      if (newTarget === undefined) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}`,
          detail: `oneOf discriminator case "${tag}" removed`,
        });
      } else if (newTarget !== oldTarget) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}`,
          detail: `oneOf discriminator case "${tag}" changed target from ${oldTarget} to ${newTarget}`,
        });
      }
    }
  }

  for (const [fnName, oldKeys] of oldContract.instanceOfRequiredKeys) {
    const newKeys = newContract.instanceOfRequiredKeys.get(fnName);
    if (!newKeys) {
      if (
        newDecls.functions.has(fnName) &&
        oldKeys.some((k) => stillRequiredInterfaceProps.has(k))
      ) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}`,
          detail: `instanceOf runtime guard removed required key checks`,
        });
      }
      continue;
    }
    const oldSet = new Set(oldKeys);
    const newSet = new Set(newKeys);
    for (const key of newKeys) {
      if (!oldSet.has(key)) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}`,
          detail: `instanceOf runtime guard added required key "${key}"`,
        });
      }
    }
    for (const oldKey of oldKeys) {
      if (!newSet.has(oldKey) && stillRequiredInterfaceProps.has(oldKey)) {
        breaking.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}`,
          detail: `instanceOf runtime guard dropped required key "${oldKey}"`,
        });
      }
    }
  }
}

function extractDeclarations(filePath: string, source: string): FileDeclarations {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const decls: FileDeclarations = {
    exports: new Set(),
    classes: new Map(),
    interfaces: new Map(),
    enums: new Map(),
    consts: new Map(),
    namedReExports: new Set(),
    typeAliases: new Map(),
    functions: new Map(),
  };

  const isApiFile = filePath.includes("/apis/");

  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        const prefix = stmt.isTypeOnly || el.isTypeOnly ? "type-export" : "export";
        const key = `${prefix}:${el.name.text}`;
        decls.namedReExports.add(key);
        decls.exports.add(key);
      }
      continue;
    }
    if (!isExported(stmt)) continue;

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const className = stmt.name.text;
      decls.exports.add(`class:${className}`);
      const methods = new Map<string, MethodSig>();
      for (const member of stmt.members) {
        if (!ts.isMethodDeclaration(member)) continue;
        const mods = ts.getModifiers(member);
        if (
          mods?.some(
            (m) =>
              m.kind === ts.SyntaxKind.PrivateKeyword ||
              m.kind === ts.SyntaxKind.ProtectedKeyword,
          )
        ) {
          continue;
        }
        const name = ts.isIdentifier(member.name)
          ? member.name.text
          : printNodeNormalized(member.name, sf);
        const wire = isApiFile ? extractWireContract(member.body, sf) : {};
        methods.set(name, {
          name,
          params: extractParams(member.parameters, sf),
          returnType: member.type ? printNodeNormalized(member.type, sf) : "any",
          ...wire,
        });
      }
      decls.classes.set(className, methods);
    } else if (ts.isInterfaceDeclaration(stmt)) {
      const ifaceName = stmt.name.text;
      decls.exports.add(`interface:${ifaceName}`);
      const extendsTypes: string[] = [];
      for (const clause of stmt.heritageClauses ?? []) {
        if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        for (const expr of clause.types) {
          extendsTypes.push(printNodeNormalized(expr, sf));
        }
      }
      extendsTypes.sort();
      const props = new Map<string, PropertySig>();
      const indexSignatures = new Map<string, IndexSig>();
      for (const member of stmt.members) {
        if (ts.isIndexSignatureDeclaration(member)) {
          const keyParam = member.parameters[0];
          const keyType = keyParam?.type ? printNodeNormalized(keyParam.type, sf) : "any";
          const mods = ts.getModifiers(member);
          indexSignatures.set(keyType, {
            keyType,
            readonly: Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword)),
            valueType: member.type ? printNodeNormalized(member.type, sf) : "any",
          });
          continue;
        }
        if (!ts.isPropertySignature(member)) continue;
        const name =
          ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
            ? member.name.text
            : printNodeNormalized(member.name, sf);
        const mods = ts.getModifiers(member);
        props.set(name, {
          name,
          optional: Boolean(member.questionToken),
          readonly: Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword)),
          type: member.type ? printNodeNormalized(member.type, sf) : "any",
        });
      }
      decls.interfaces.set(ifaceName, {
        isApiFile,
        extendsTypes,
        props,
        indexSignatures,
      });
    } else if (ts.isEnumDeclaration(stmt)) {
      const enumName = stmt.name.text;
      decls.exports.add(`enum:${enumName}`);
      const members = new Map<string, string>();
      for (const m of stmt.members) {
        const key =
          ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)
            ? m.name.text
            : printNodeNormalized(m.name, sf);
        members.set(key, m.initializer ? printNodeNormalized(m.initializer, sf) : key);
      }
      decls.enums.set(enumName, members);
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const name = d.name.text;
        decls.exports.add(`const:${name}`);
        const enumObj = d.initializer ? extractConstEnumObject(d.initializer, sf) : null;
        if (enumObj) {
          decls.enums.set(name, enumObj);
        } else {
          const sig = d.type
            ? printNodeNormalized(d.type, sf)
            : d.initializer
              ? printNodeNormalized(d.initializer, sf)
              : "unknown";
          decls.consts.set(name, sig);
        }
      }
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      const name = stmt.name.text;
      decls.exports.add(`type:${name}`);
      decls.typeAliases.set(name, printNodeNormalized(stmt.type, sf));
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      decls.exports.add(`function:${name}`);
      decls.functions.set(name, {
        params: extractParams(stmt.parameters, sf),
        returnType: stmt.type ? printNodeNormalized(stmt.type, sf) : "any",
      });
    }
  }

  return decls;
}

function compareMethods(
  owner: string,
  oldM: MethodSig,
  newM: MethodSig,
  breaking: SurfaceChange[],
  additive: SurfaceChange[],
): void {
  const symbol = `${owner}.${oldM.name}`;
  if (
    oldM.httpMethod !== undefined &&
    newM.httpMethod !== undefined &&
    oldM.httpMethod !== newM.httpMethod
  ) {
    breaking.push({
      kind: "breaking",
      category: "method",
      symbol,
      detail: `HTTP method changed from ${oldM.httpMethod} to ${newM.httpMethod}`,
    });
  }
  if (
    oldM.urlPath !== undefined &&
    newM.urlPath !== undefined &&
    oldM.urlPath !== newM.urlPath
  ) {
    breaking.push({
      kind: "breaking",
      category: "method",
      symbol,
      detail: `URL path changed from ${oldM.urlPath} to ${newM.urlPath}`,
    });
  }
  const oldReqRuntime = new Set(oldM.requiredRuntimeParams ?? []);
  for (const paramName of newM.requiredRuntimeParams ?? []) {
    if (!oldReqRuntime.has(paramName)) {
      breaking.push({
        kind: "breaking",
        category: "method",
        symbol,
        detail: `runtime required parameter check added for "${paramName}"`,
      });
    }
  }
  const newQueryKeys = new Set(newM.queryKeys ?? []);
  for (const qKey of oldM.queryKeys ?? []) {
    if (!newQueryKeys.has(qKey)) {
      breaking.push({
        kind: "breaking",
        category: "method",
        symbol,
        detail: `query parameter wire key "${qKey}" removed`,
      });
    }
  }
  const newHeaderKeys = new Set(newM.headerKeys ?? []);
  for (const hKey of oldM.headerKeys ?? []) {
    if (!newHeaderKeys.has(hKey)) {
      breaking.push({
        kind: "breaking",
        category: "method",
        symbol,
        detail: `header parameter wire key "${hKey}" removed`,
      });
    }
  }
  const oldQuerySpecs = oldM.queryParamSpecs ?? {};
  const newQuerySpecs = newM.queryParamSpecs ?? {};
  for (const [qKey, oldMode] of Object.entries(oldQuerySpecs)) {
    const newMode = newQuerySpecs[qKey];
    if (newMode !== undefined && newMode !== oldMode) {
      breaking.push({
        kind: "breaking",
        category: "method",
        symbol,
        detail: `query parameter "${qKey}" serialization changed from ${oldMode} to ${newMode}`,
      });
    }
  }
  const oldStaticHeaders = oldM.staticHeaders ?? {};
  const newStaticHeaders = newM.staticHeaders ?? {};
  for (const [hKey, oldVal] of Object.entries(oldStaticHeaders)) {
    const newVal = newStaticHeaders[hKey];
    if (newVal !== undefined && newVal !== oldVal) {
      breaking.push({
        kind: "breaking",
        category: "method",
        symbol,
        detail: `static header "${hKey}" changed from "${oldVal}" to "${newVal}"`,
      });
    }
  }
  const oldAuth = oldM.authHeaders ?? [];
  const newAuth = newM.authHeaders ?? [];
  if (oldAuth.length === 0 && newAuth.length > 0) {
    breaking.push({
      kind: "breaking",
      category: "method",
      symbol,
      detail: `authentication header(s) added to previously unauthenticated method: ${newAuth.join(", ")}`,
    });
  } else if (oldAuth.length > 0) {
    const newAuthSet = new Set(newAuth);
    for (const h of oldAuth) {
      if (!newAuthSet.has(h)) {
        breaking.push({
          kind: "breaking",
          category: "method",
          symbol,
          detail: `authentication header "${h}" removed`,
        });
      }
    }
  }
  if (
    oldM.responseWrapper !== undefined &&
    newM.responseWrapper !== undefined &&
    oldM.responseWrapper !== newM.responseWrapper
  ) {
    breaking.push({
      kind: "breaking",
      category: "method",
      symbol,
      detail: `response wrapper changed from ${oldM.responseWrapper} to ${newM.responseWrapper}`,
    });
  }
  if (
    oldM.sseContract !== undefined &&
    newM.sseContract !== undefined &&
    oldM.sseContract !== newM.sseContract
  ) {
    breaking.push({
      kind: "breaking",
      category: "method",
      symbol,
      detail: `SSE contract changed from (${oldM.sseContract}) to (${newM.sseContract})`,
    });
  }

  // Adding a parameter to a previously 0-param `*Api` method shifts `initOverrides`
  // from argument 0 to argument 1 (or removes it from position 0).
  const oldReqCount = oldM.params.length;
  const newReqCount = newM.params.length;
  if (oldReqCount !== newReqCount) {
    // Only compatible if new params are appended AND optional AND old didn't end with initOverrides/sseOptions.
    const oldLastType = oldM.params.at(-1)?.type ?? "";
    const shiftsOverrides =
      oldLastType.includes("InitOverrideFunction") || oldLastType.includes("SseOptions");
    const pureAppendedOptional =
      !shiftsOverrides &&
      newReqCount > oldReqCount &&
      newM.params.slice(oldReqCount).every((p) => p.optional);
    if (!pureAppendedOptional) {
      breaking.push({
        kind: "breaking",
        category: "method",
        symbol,
        detail: `parameter list changed from (${oldM.params.map((p) => `${p.optional ? "?" : ""}${p.type}`).join(", ")}) to (${newM.params.map((p) => `${p.optional ? "?" : ""}${p.type}`).join(", ")})`,
      });
      return;
    }
    additive.push({
      kind: "additive",
      category: "method",
      symbol,
      detail: `optional parameter(s) appended (${newM.params.slice(oldReqCount).map((p) => `?${p.type}`).join(", ")})`,
    });
  }

  for (let i = 0; i < oldM.params.length; i += 1) {
    const oP = oldM.params[i]!;
    const nP = newM.params[i]!;
    if (oP.optional && !nP.optional) {
      breaking.push({
        kind: "breaking",
        category: "method",
        symbol,
        detail: `parameter ${i + 1} changed from optional to required`,
      });
    } else if (!oP.optional && nP.optional) {
      additive.push({
        kind: "additive",
        category: "method",
        symbol,
        detail: `parameter ${i + 1} relaxed from required to optional`,
      });
    }
    if (oP.type !== nP.type && !isSameTopLevelUnion(oP.type, nP.type)) {
      if (isPureUnionWidening(oP.type, nP.type)) {
        additive.push({
          kind: "additive",
          category: "method",
          symbol,
          detail: `parameter ${i + 1} type widened from ${oP.type} to ${nP.type}`,
        });
      } else {
        breaking.push({
          kind: "breaking",
          category: "method",
          symbol,
          detail: `parameter ${i + 1} type changed from ${oP.type} to ${nP.type}`,
        });
      }
    }
  }

  if (oldM.returnType !== newM.returnType && !isSameTopLevelUnion(oldM.returnType, newM.returnType)) {
    breaking.push({
      kind: "breaking",
      category: "method",
      symbol,
      detail: `return type changed from ${oldM.returnType} to ${newM.returnType}`,
    });
  }
}

function transpileRuntimeJs(filePath: string, source: string): string {
  return ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ESNext,
      removeComments: true,
    },
  }).outputText.trim();
}

function targetPrefix(relPath: string): string {
  const parts = relPath.split("/");
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : relPath;
}

const BENIGN_NULLISH_GUARD_AT =
  /([A-Za-z_$][\w$]*\[['"][^'"]+['"]\])\s*==\s*null\s*\?\s*(undefined|\[\]|\{\})\s*:\s*\1/y;

function matchBenignNullishGuardAt(
  normJs: string,
  index: number,
): { fullLength: number; expr: string; fallback: string } | null {
  if (index > 0 && /[A-Za-z0-9_$]/.test(normJs[index - 1]!)) return null;
  BENIGN_NULLISH_GUARD_AT.lastIndex = index;
  const match = BENIGN_NULLISH_GUARD_AT.exec(normJs);
  if (!match) return null;
  return {
    fullLength: match[0].length,
    expr: match[1]!,
    fallback: match[2]!,
  };
}

function isBenignRuntimePatchOnly(oldJs: string, newJs: string): boolean {
  // Verify positional nullish-guard monotonicity:
  // - Identical runtime JS is always benign (even when pre-existing nullish guards exist).
  // - Every pre-existing `x == null ? (undefined|[]|{}) : x` guard in `oldJs` must remain
  //   intact with the identical fallback in `newJs`.
  // - An unguarded `x` in `oldJs` may gain a benign nullish guard in `newJs`.
  // Removing or altering an existing guard fails closed into `unclassifiedRuntimeFiles`.
  const oldNorm = oldJs.replace(/\s+/g, " ").trim();
  const newNorm = newJs.replace(/\s+/g, " ").trim();
  if (oldNorm === newNorm) return true;

  let oi = 0;
  let ni = 0;
  while (oi < oldNorm.length || ni < newNorm.length) {
    const oldGuard = oi < oldNorm.length ? matchBenignNullishGuardAt(oldNorm, oi) : null;
    const newGuard = ni < newNorm.length ? matchBenignNullishGuardAt(newNorm, ni) : null;

    if (oldGuard) {
      if (
        !newGuard ||
        newGuard.expr !== oldGuard.expr ||
        newGuard.fallback !== oldGuard.fallback
      ) {
        return false;
      }
      oi += oldGuard.fullLength;
      ni += newGuard.fullLength;
      continue;
    }

    if (newGuard) {
      if (!oldNorm.startsWith(newGuard.expr, oi)) {
        return false;
      }
      oi += newGuard.expr.length;
      ni += newGuard.fullLength;
      continue;
    }

    if (oi >= oldNorm.length || ni >= newNorm.length || oldNorm[oi] !== newNorm[ni]) {
      return false;
    }
    oi += 1;
    ni += 1;
  }

  return true;
}

function transpileExprJs(filePath: string, exprText: string): string {
  return transpileRuntimeJs(filePath, `const __v = (${exprText});`);
}

interface IndexedRuntimeStmt {
  key: string;
  exported: boolean;
  stmt: ts.Statement;
  js: string;
}

function indexTopLevelRuntimeStatements(
  relPath: string,
  sf: ts.SourceFile,
): Map<string, IndexedRuntimeStmt> | null {
  const out = new Map<string, IndexedRuntimeStmt>();
  for (const stmt of sf.statements) {
    // Pure binding imports have no runtime body of their own; bare side-effect
    // imports (`import "./x"`) have no `importClause` and fail closed below.
    if (ts.isImportDeclaration(stmt) && stmt.importClause) continue;
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) continue;
    if (ts.isExportDeclaration(stmt) && stmt.isTypeOnly) continue;

    const js = transpileRuntimeJs(relPath, stmt.getText(sf));
    if (js.length === 0) continue;

    let key: string | null = null;
    if (ts.isClassDeclaration(stmt) && stmt.name) {
      key = `class:${stmt.name.text}`;
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      key = `fn:${stmt.name.text}`;
    } else if (ts.isEnumDeclaration(stmt) && stmt.name) {
      key = `enum:${stmt.name.text}`;
    } else if (ts.isVariableStatement(stmt)) {
      const names: string[] = [];
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) return null;
        names.push(decl.name.text);
      }
      if (names.length === 0) return null;
      key = `var:${names.join(",")}`;
    } else if (ts.isExportDeclaration(stmt)) {
      key = `reexport:${js}`;
    }

    if (!key || out.has(key)) return null;
    out.set(key, { key, exported: isExported(stmt), stmt, js });
  }
  return out;
}

function findCodecObjectLiteral(fn: ts.FunctionDeclaration): ts.ObjectLiteralExpression | null {
  if (!fn.body) return null;
  const unwrap = (expr: ts.Expression | undefined): ts.ObjectLiteralExpression | null => {
    let cur = expr;
    while (
      cur &&
      (ts.isAsExpression(cur) ||
        ts.isParenthesizedExpression(cur) ||
        ts.isSatisfiesExpression(cur) ||
        ts.isTypeAssertionExpression(cur))
    ) {
      cur = cur.expression;
    }
    return cur && ts.isObjectLiteralExpression(cur) ? cur : null;
  };
  let found: ts.ObjectLiteralExpression | null = null;
  for (const stmt of fn.body.statements) {
    if (ts.isReturnStatement(stmt)) {
      const obj = unwrap(stmt.expression);
      if (obj) {
        if (found) return null;
        found = obj;
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === "result") {
          const obj = unwrap(decl.initializer);
          if (obj) {
            if (found) return null;
            found = obj;
          }
        }
      }
    }
  }
  return found;
}

function isExplainedModelCodecDiff(
  relPath: string,
  oldSf: ts.SourceFile,
  newSf: ts.SourceFile,
  oldFn: ts.FunctionDeclaration,
  newFn: ts.FunctionDeclaration,
  isFromJson: boolean,
  addedProps: ReadonlySet<string>,
  addedSpread: boolean,
): boolean {
  const oldObj = findCodecObjectLiteral(oldFn);
  const newObj = findCodecObjectLiteral(newFn);
  if (!oldObj || !newObj) return false;

  const replaceSpanWithEmptyObject = (
    sf: ts.SourceFile,
    fn: ts.FunctionDeclaration,
    obj: ts.ObjectLiteralExpression,
  ): string => {
    const fnStart = fn.getStart(sf);
    const full = sf.text.slice(fnStart, fn.getEnd());
    const relStart = obj.getStart(sf) - fnStart;
    const relEnd = obj.getEnd() - fnStart;
    return `${full.slice(0, relStart)}{}${full.slice(relEnd)}`;
  };

  const oldSkeletonJs = transpileRuntimeJs(
    relPath,
    replaceSpanWithEmptyObject(oldSf, oldFn, oldObj),
  );
  const newSkeletonJs = transpileRuntimeJs(
    relPath,
    replaceSpanWithEmptyObject(newSf, newFn, newObj),
  );
  if (oldSkeletonJs !== newSkeletonJs) return false;

  const indexProps = (
    sf: ts.SourceFile,
    obj: ts.ObjectLiteralExpression,
  ): { props: Map<string, string>; spreads: string[] } | null => {
    const props = new Map<string, string>();
    const spreads: string[] = [];
    for (const el of obj.properties) {
      if (ts.isPropertyAssignment(el) && (ts.isIdentifier(el.name) || ts.isStringLiteral(el.name))) {
        const k = el.name.text;
        if (props.has(k)) return null;
        props.set(k, el.initializer.getText(sf));
      } else if (ts.isSpreadAssignment(el)) {
        spreads.push(transpileExprJs(relPath, el.expression.getText(sf)));
      } else {
        return null;
      }
    }
    return { props, spreads };
  };

  const oldIndexed = indexProps(oldSf, oldObj);
  const newIndexed = indexProps(newSf, newObj);
  if (!oldIndexed || !newIndexed) return false;

  const newSpreadSet = new Set(newIndexed.spreads);
  for (const s of oldIndexed.spreads) {
    if (!newSpreadSet.has(s)) return false;
  }
  const oldSpreadSet = new Set(oldIndexed.spreads);
  const expectedNewSpreadJs = transpileExprJs(relPath, isFromJson ? "json" : "value");
  for (const s of newIndexed.spreads) {
    if (!oldSpreadSet.has(s)) {
      if (!addedSpread || s !== expectedNewSpreadJs) return false;
    }
  }

  for (const [k, oldInitText] of oldIndexed.props) {
    const newInitText = newIndexed.props.get(k);
    if (newInitText === undefined) return false;
    const oldInitJs = transpileExprJs(relPath, oldInitText);
    const newInitJs = transpileExprJs(relPath, newInitText);
    if (!isBenignRuntimePatchOnly(oldInitJs, newInitJs)) return false;
  }

  for (const prop of newObj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    if (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name)) return false;
    const k = prop.name.text;
    if (oldIndexed.props.has(k)) continue;
    if (isFromJson) {
      if (!addedProps.has(k)) return false;
    } else {
      const accessedValueKeys = new Set<string>();
      const walkVal = (n: ts.Node): void => {
        if (
          ts.isElementAccessExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === "value" &&
          (ts.isStringLiteral(n.argumentExpression) ||
            ts.isNoSubstitutionTemplateLiteral(n.argumentExpression))
        ) {
          accessedValueKeys.add(n.argumentExpression.text);
        } else if (
          ts.isPropertyAccessExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === "value"
        ) {
          accessedValueKeys.add(n.name.text);
        }
        ts.forEachChild(n, walkVal);
      };
      walkVal(prop.initializer);
      if (accessedValueKeys.size === 0) return false;
      for (const p of accessedValueKeys) {
        if (!addedProps.has(p)) return false;
      }
    }
  }

  return true;
}

function stripTopLevelIfs(
  sf: ts.SourceFile,
  body: ts.Block,
  shouldStrip: (ifStmt: ts.IfStatement) => boolean,
): string {
  const kept = body.statements
    .filter((stmt) => !(ts.isIfStatement(stmt) && !stmt.elseStatement && shouldStrip(stmt)))
    .map((stmt) => stmt.getText(sf));
  return `{\n${kept.join("\n")}\n}`;
}

function collectReferencedTypeNames(typeNode: ts.TypeNode | undefined): Set<string> {
  const names = new Set<string>();
  if (!typeNode) return names;
  const walk = (n: ts.Node): void => {
    if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) {
      names.add(n.typeName.text);
    }
    ts.forEachChild(n, walk);
  };
  walk(typeNode);
  return names;
}

function hasUnexplainedRuntimeChangeInFile(params: {
  relPath: string;
  scope: string;
  oldSrc: string;
  newSrc: string;
  oldJs: string;
  newJs: string;
  oldDecls: FileDeclarations;
  newDecls: FileDeclarations;
  fileAdditiveChanges: readonly SurfaceChange[];
}): boolean {
  const {
    relPath,
    scope,
    oldSrc,
    newSrc,
    oldJs,
    newJs,
    oldDecls,
    newDecls,
    fileAdditiveChanges,
  } = params;

  if (fileAdditiveChanges.length === 0) {
    return !isBenignRuntimePatchOnly(oldJs, newJs);
  }
  if (isBenignRuntimePatchOnly(oldJs, newJs)) {
    return false;
  }

  const oldSf = ts.createSourceFile(relPath, oldSrc, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const newSf = ts.createSourceFile(relPath, newSrc, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const oldMap = indexTopLevelRuntimeStatements(relPath, oldSf);
  const newMap = indexTopLevelRuntimeStatements(relPath, newSf);
  if (!oldMap || !newMap) return true;

  const additiveSymbols = new Set(fileAdditiveChanges.map((c) => c.symbol));
  const addedPropsByIface = new Map<string, Set<string>>();
  const relaxedPropsByIface = new Map<string, Set<string>>();
  const addedSpreadModels = new Set<string>();

  for (const [ifaceName, newIface] of newDecls.interfaces) {
    const oldIface = oldDecls.interfaces.get(ifaceName);
    if (!oldIface) continue;
    const added = new Set<string>();
    const relaxed = new Set<string>();
    for (const [pName, newP] of newIface.props) {
      const oldP = oldIface.props.get(pName);
      if (!oldP && newP.optional) {
        added.add(pName);
      } else if (oldP && !oldP.optional && newP.optional) {
        relaxed.add(pName);
      }
    }
    if (added.size > 0) addedPropsByIface.set(ifaceName, added);
    if (relaxed.size > 0) relaxedPropsByIface.set(ifaceName, relaxed);

    const gainedRecordExtends =
      !oldIface.extendsTypes.includes("Record<string, unknown>") &&
      newIface.extendsTypes.includes("Record<string, unknown>");
    let gainedAnyIndex = false;
    for (const [k, idx] of newIface.indexSignatures) {
      if (!oldIface.indexSignatures.has(k) && isAnyIndexValueType(idx.valueType)) {
        gainedAnyIndex = true;
      }
    }
    if (gainedRecordExtends || gainedAnyIndex) {
      addedSpreadModels.add(ifaceName);
    }
  }

  const widenedTypeAliases = new Set<string>();
  for (const typeName of newDecls.typeAliases.keys()) {
    if (oldDecls.typeAliases.has(typeName) && additiveSymbols.has(`${scope}:${typeName}`)) {
      widenedTypeAliases.add(typeName);
    }
  }

  for (const key of oldMap.keys()) {
    if (!newMap.has(key)) return true;
  }

  for (const [key, newEntry] of newMap) {
    const oldEntry = oldMap.get(key);
    if (!oldEntry) {
      if (key.startsWith("reexport:")) {
        if (!fileAdditiveChanges.some((c) => c.category === "export")) return true;
        continue;
      }
      if (!newEntry.exported) return true;
      continue;
    }

    if (isBenignRuntimePatchOnly(oldEntry.js, newEntry.js)) continue;

    if (key.startsWith("enum:")) {
      const enumName = key.slice("enum:".length);
      if (oldDecls.enums.has(enumName) && newDecls.enums.has(enumName)) continue;
      return true;
    }

    if (key.startsWith("var:")) {
      const varName = key.slice("var:".length);
      if (oldDecls.enums.has(varName) && newDecls.enums.has(varName)) continue;
      return true;
    }

    if (key.startsWith("class:")) {
      const className = key.slice("class:".length);
      const oldClass = oldEntry.stmt as ts.ClassDeclaration;
      const newClass = newEntry.stmt as ts.ClassDeclaration;
      const oldHeritage = (oldClass.heritageClauses ?? [])
        .map((h) => printNodeNormalized(h, oldSf))
        .join(",");
      const newHeritage = (newClass.heritageClauses ?? [])
        .map((h) => printNodeNormalized(h, newSf))
        .join(",");
      if (oldHeritage !== newHeritage) return true;

      const indexClassMethods = (
        sf: ts.SourceFile,
        cls: ts.ClassDeclaration,
      ): Map<string, ts.MethodDeclaration> | null => {
        const methods = new Map<string, ts.MethodDeclaration>();
        for (const member of cls.members) {
          if (!ts.isMethodDeclaration(member)) {
            if (transpileRuntimeJs(relPath, `class __C { ${member.getText(sf)} }`) !== "class __C {\n}") {
              return null;
            }
            continue;
          }
          const mods = ts.getModifiers(member);
          if (
            mods?.some(
              (m) =>
                m.kind === ts.SyntaxKind.PrivateKeyword ||
                m.kind === ts.SyntaxKind.ProtectedKeyword,
            )
          ) {
            return null;
          }
          if (!ts.isIdentifier(member.name)) return null;
          if (methods.has(member.name.text)) return null;
          methods.set(member.name.text, member);
        }
        return methods;
      };

      const oldMethods = indexClassMethods(oldSf, oldClass);
      const newMethods = indexClassMethods(newSf, newClass);
      if (!oldMethods || !newMethods) return true;

      for (const mName of oldMethods.keys()) {
        if (!newMethods.has(mName)) return true;
      }

      for (const [mName, newMethod] of newMethods) {
        const oldMethod = oldMethods.get(mName);
        if (!oldMethod) continue;

        const oldMethodJs = transpileRuntimeJs(
          relPath,
          `class __C { ${oldMethod.getText(oldSf)} }`,
        );
        const newMethodJs = transpileRuntimeJs(
          relPath,
          `class __C { ${newMethod.getText(newSf)} }`,
        );
        if (isBenignRuntimePatchOnly(oldMethodJs, newMethodJs)) continue;
        if (!oldMethod.body || !newMethod.body) return true;

        const allowedReqProps = new Set<string>();
        for (const param of newMethod.parameters) {
          for (const refName of collectReferencedTypeNames(param.type)) {
            for (const p of addedPropsByIface.get(refName) ?? []) allowedReqProps.add(p);
            for (const p of relaxedPropsByIface.get(refName) ?? []) allowedReqProps.add(p);
          }
        }

        const allowedDirectParams = new Set<string>();
        if (additiveSymbols.has(`${scope}:${className}.${mName}`)) {
          for (let i = 0; i < newMethod.parameters.length; i += 1) {
            const nP = newMethod.parameters[i]!;
            const oP = oldMethod.parameters[i];
            if (!ts.isIdentifier(nP.name)) continue;
            if (!oP || (!oP.questionToken && Boolean(nP.questionToken))) {
              allowedDirectParams.add(nP.name.text);
            }
          }
        } else {
          const oldParamsJs = oldMethod.parameters
            .map((p) => (p.initializer ? transpileExprJs(relPath, p.initializer.getText(oldSf)) : ""))
            .join("|");
          const newParamsJs = newMethod.parameters
            .map((p) => (p.initializer ? transpileExprJs(relPath, p.initializer.getText(newSf)) : ""))
            .join("|");
          if (oldParamsJs !== newParamsJs) return true;
        }

        if (allowedReqProps.size === 0 && allowedDirectParams.size === 0) {
          return true;
        }

        const isAllowedParamGuard = (ifStmt: ts.IfStatement): boolean => {
          const cond = ifStmt.expression;
          let matchedAllowed = false;
          let matchedOtherParam = false;
          const walkCond = (n: ts.Node): void => {
            if (
              ts.isElementAccessExpression(n) &&
              ts.isIdentifier(n.expression) &&
              n.expression.text === "requestParameters" &&
              (ts.isStringLiteral(n.argumentExpression) ||
                ts.isNoSubstitutionTemplateLiteral(n.argumentExpression))
            ) {
              if (allowedReqProps.has(n.argumentExpression.text)) matchedAllowed = true;
              else matchedOtherParam = true;
            } else if (
              ts.isPropertyAccessExpression(n) &&
              ts.isIdentifier(n.expression) &&
              n.expression.text === "requestParameters"
            ) {
              if (allowedReqProps.has(n.name.text)) matchedAllowed = true;
              else matchedOtherParam = true;
            } else if (ts.isIdentifier(n) && allowedDirectParams.has(n.text)) {
              matchedAllowed = true;
            }
            ts.forEachChild(n, walkCond);
          };
          walkCond(cond);
          return matchedAllowed && !matchedOtherParam;
        };

        const strippedOldBodyJs = transpileRuntimeJs(
          relPath,
          `async function __m() ${stripTopLevelIfs(oldSf, oldMethod.body, isAllowedParamGuard)}`,
        );
        const strippedNewBodyJs = transpileRuntimeJs(
          relPath,
          `async function __m() ${stripTopLevelIfs(newSf, newMethod.body, isAllowedParamGuard)}`,
        );
        if (!isBenignRuntimePatchOnly(strippedOldBodyJs, strippedNewBodyJs)) {
          return true;
        }
      }
      continue;
    }

    if (key.startsWith("fn:")) {
      const fnName = key.slice("fn:".length);
      const oldFn = oldEntry.stmt as ts.FunctionDeclaration;
      const newFn = newEntry.stmt as ts.FunctionDeclaration;

      let matchedWidenedOneOf = false;
      for (const typeName of widenedTypeAliases) {
        if (
          fnName === `instanceOf${typeName}` ||
          fnName === `instanceOf${typeName}ForVariant` ||
          fnName === `${typeName}FromJSONForVariant` ||
          fnName === `${typeName}FromJSONTyped` ||
          fnName === `${typeName}ToJSONTyped`
        ) {
          matchedWidenedOneOf = true;
          break;
        }
      }
      if (matchedWidenedOneOf) continue;

      const codecMatch = /^(.+?)(FromJSONTyped|FromJSON|ToJSONTyped|ToJSON)$/.exec(fnName);
      if (codecMatch) {
        const modelName = codecMatch[1]!;
        const suffix = codecMatch[2]!;
        if (oldDecls.interfaces.has(modelName) && newDecls.interfaces.has(modelName)) {
          const isFromJson = suffix.startsWith("FromJSON");
          if (
            isExplainedModelCodecDiff(
              relPath,
              oldSf,
              newSf,
              oldFn,
              newFn,
              isFromJson,
              addedPropsByIface.get(modelName) ?? new Set(),
              addedSpreadModels.has(modelName),
            )
          ) {
            continue;
          }
        }
        return true;
      }

      const instMatch =
        /^instanceOf(.+)$/.exec(fnName) ?? /^findInvalid(.+)Field$/.exec(fnName);
      if (instMatch && oldFn.body && newFn.body) {
        const modelName = instMatch[1]!;
        const relaxedProps = relaxedPropsByIface.get(modelName) ?? new Set<string>();
        const addedProps = addedPropsByIface.get(modelName) ?? new Set<string>();
        const allowedNewProps = new Set<string>([...addedProps, ...relaxedProps]);
        const newIface = newDecls.interfaces.get(modelName);
        if (relaxedProps.size > 0 || addedProps.size > 0) {
          const unwrapParens = (n: ts.Expression): ts.Expression => {
            let cur = n;
            while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
            return cur;
          };

          const unwrapTypeAssertion = (n: ts.Expression): ts.Expression => {
            let cur = n;
            while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur)) {
              cur = cur.expression;
            }
            return cur;
          };

          const isIdent = (n: ts.Expression, name: string): boolean => {
            const u = unwrapParens(n);
            return ts.isIdentifier(u) && u.text === name;
          };

          const isStringLit = (n: ts.Expression, text: string): boolean => {
            const u = unwrapParens(n);
            return (
              (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) &&
              u.text === text
            );
          };

          const returnsFailureLiteralOnly = (stmt: ts.Statement): boolean => {
            const inner =
              ts.isBlock(stmt) && stmt.statements.length === 1
                ? stmt.statements[0]!
                : stmt;
            if (!ts.isReturnStatement(inner) || !inner.expression) return false;
            const expr = inner.expression;
            return (
              ts.isStringLiteral(expr) ||
              ts.isNoSubstitutionTemplateLiteral(expr) ||
              expr.kind === ts.SyntaxKind.FalseKeyword
            );
          };

          const collectReferencedValueProps = (
            expr: ts.Expression,
          ): { props: Set<string>; hasDynamicValueAccess: boolean } => {
            const props = new Set<string>();
            let hasDynamicValueAccess = false;
            const walkCond = (n: ts.Node): void => {
              if (
                ts.isBinaryExpression(n) &&
                n.operatorToken.kind === ts.SyntaxKind.InKeyword &&
                isIdent(n.right, "value")
              ) {
                const left = unwrapParens(n.left);
                if (ts.isStringLiteral(left) || ts.isNoSubstitutionTemplateLiteral(left)) {
                  props.add(left.text);
                } else {
                  hasDynamicValueAccess = true;
                }
              } else if (
                ts.isElementAccessExpression(n) &&
                isIdent(n.expression, "value")
              ) {
                const arg = unwrapParens(n.argumentExpression);
                if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
                  props.add(arg.text);
                } else {
                  hasDynamicValueAccess = true;
                }
              } else if (
                ts.isPropertyAccessExpression(n) &&
                isIdent(n.expression, "value")
              ) {
                props.add(n.name.text);
              }
              ts.forEachChild(n, walkCond);
            };
            walkCond(expr);
            return { props, hasDynamicValueAccess };
          };

          const extractValueProp = (n: ts.Expression): string | null => {
            const cur = unwrapParens(n);
            if (ts.isElementAccessExpression(cur) && isIdent(cur.expression, "value")) {
              const arg = unwrapParens(cur.argumentExpression);
              if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
                return arg.text;
              }
            }
            if (ts.isPropertyAccessExpression(cur) && isIdent(cur.expression, "value")) {
              return cur.name.text;
            }
            return null;
          };

          const flattenBinaryChain = (
            expr: ts.Expression,
            op: ts.SyntaxKind,
          ): ts.Expression[] => {
            const u = unwrapParens(expr);
            if (ts.isBinaryExpression(u) && u.operatorToken.kind === op) {
              return [
                ...flattenBinaryChain(u.left, op),
                ...flattenBinaryChain(u.right, op),
              ];
            }
            return [u];
          };

          const isStrictNotEqualTo = (
            expr: ts.Expression,
            expectedProp: string,
            rhsKind: "undefined" | "null",
          ): boolean => {
            const u = unwrapParens(expr);
            if (
              !ts.isBinaryExpression(u) ||
              u.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken
            ) {
              return false;
            }
            const matchesRhs = (n: ts.Expression): boolean => {
              const inner = unwrapParens(n);
              return rhsKind === "undefined"
                ? ts.isIdentifier(inner) && inner.text === "undefined"
                : inner.kind === ts.SyntaxKind.NullKeyword;
            };
            return (
              (extractValueProp(u.left) === expectedProp && matchesRhs(u.right)) ||
              (extractValueProp(u.right) === expectedProp && matchesRhs(u.left))
            );
          };

          const isTypeofNotEqual = (
            expr: ts.Expression,
            expectedProp: string,
            expectedTypeof: "string" | "boolean" | "number",
          ): boolean => {
            const u = unwrapParens(expr);
            if (
              !ts.isBinaryExpression(u) ||
              u.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken
            ) {
              return false;
            }
            const isTypeofProp = (n: ts.Expression): boolean => {
              const inner = unwrapParens(n);
              return (
                ts.isTypeOfExpression(inner) &&
                extractValueProp(inner.expression) === expectedProp
              );
            };
            return (
              (isTypeofProp(u.left) && isStringLit(u.right, expectedTypeof)) ||
              (isTypeofProp(u.right) && isStringLit(u.left, expectedTypeof))
            );
          };

          const isNegated = (expr: ts.Expression): ts.Expression | null => {
            const u = unwrapParens(expr);
            if (
              ts.isPrefixUnaryExpression(u) &&
              u.operator === ts.SyntaxKind.ExclamationToken
            ) {
              return unwrapParens(u.operand);
            }
            return null;
          };

          const isNumberIsNaNProp = (
            expr: ts.Expression,
            expectedProp: string,
          ): boolean => {
            const u = unwrapParens(expr);
            return (
              ts.isCallExpression(u) &&
              u.arguments.length === 1 &&
              ts.isPropertyAccessExpression(u.expression) &&
              isIdent(u.expression.expression, "Number") &&
              u.expression.name.text === "isNaN" &&
              extractValueProp(u.arguments[0]!) === expectedProp
            );
          };

          const isNotDateOrNaN = (
            expr: ts.Expression,
            expectedProp: string,
          ): boolean => {
            const parts = flattenBinaryChain(expr, ts.SyntaxKind.BarBarToken);
            if (parts.length !== 2) return false;
            const negated = isNegated(parts[0]!);
            const isNotInstanceOfDate =
              negated !== null &&
              ts.isBinaryExpression(negated) &&
              negated.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
              extractValueProp(negated.left) === expectedProp &&
              isIdent(negated.right, "Date");
            const second = unwrapParens(parts[1]!);
            const isGetTimeNaN =
              ts.isCallExpression(second) &&
              second.arguments.length === 1 &&
              ts.isPropertyAccessExpression(second.expression) &&
              isIdent(second.expression.expression, "Number") &&
              second.expression.name.text === "isNaN" &&
              (() => {
                const arg = unwrapParens(second.arguments[0]!);
                return (
                  ts.isCallExpression(arg) &&
                  arg.arguments.length === 0 &&
                  ts.isPropertyAccessExpression(arg.expression) &&
                  arg.expression.name.text === "getTime" &&
                  extractValueProp(arg.expression.expression) === expectedProp
                );
              })();
            return isNotInstanceOfDate && isGetTimeNaN;
          };

          const isNotInlineEnumIncludes = (
            expr: ts.Expression,
            expectedProp: string,
            enumName: string,
          ): boolean => {
            const negated = isNegated(expr);
            if (!negated || !ts.isCallExpression(negated) || negated.arguments.length !== 1) {
              return false;
            }
            if (extractValueProp(negated.arguments[0]!) !== expectedProp) return false;
            if (
              !ts.isPropertyAccessExpression(negated.expression) ||
              negated.expression.name.text !== "includes"
            ) {
              return false;
            }
            const recv = unwrapTypeAssertion(negated.expression.expression);
            return (
              ts.isCallExpression(recv) &&
              recv.arguments.length === 1 &&
              ts.isPropertyAccessExpression(recv.expression) &&
              isIdent(recv.expression.expression, "Object") &&
              recv.expression.name.text === "values" &&
              isIdent(recv.arguments[0]!, enumName)
            );
          };

          const isUnaryCallOnExpr = (
            expr: ts.Expression,
            fnName: string,
            checkArg: (arg: ts.Expression) => boolean,
          ): boolean => {
            const u = unwrapParens(expr);
            return (
              ts.isCallExpression(u) &&
              u.arguments.length === 1 &&
              isIdent(u.expression, fnName) &&
              checkArg(u.arguments[0]!)
            );
          };

          const isNotArrayOfModels = (
            expr: ts.Expression,
            expectedProp: string,
            elemType: string,
          ): boolean => {
            const parts = flattenBinaryChain(expr, ts.SyntaxKind.BarBarToken);
            if (parts.length !== 2) return false;
            const notArr = isNegated(parts[0]!);
            const isNotArray =
              notArr !== null &&
              ts.isCallExpression(notArr) &&
              notArr.arguments.length === 1 &&
              ts.isPropertyAccessExpression(notArr.expression) &&
              isIdent(notArr.expression.expression, "Array") &&
              notArr.expression.name.text === "isArray" &&
              extractValueProp(notArr.arguments[0]!) === expectedProp;
            if (!isNotArray) return false;

            const notEvery = isNegated(parts[1]!);
            if (
              !notEvery ||
              !ts.isCallExpression(notEvery) ||
              notEvery.arguments.length !== 1 ||
              !ts.isPropertyAccessExpression(notEvery.expression) ||
              notEvery.expression.name.text !== "every" ||
              extractValueProp(notEvery.expression.expression) !== expectedProp
            ) {
              return false;
            }
            const cb = unwrapParens(notEvery.arguments[0]!);
            if (
              !ts.isArrowFunction(cb) ||
              cb.parameters.length !== 1 ||
              !ts.isIdentifier(cb.parameters[0]!.name) ||
              ts.isBlock(cb.body)
            ) {
              return false;
            }
            const paramName = cb.parameters[0]!.name.text;
            const cbConjuncts = flattenBinaryChain(
              cb.body,
              ts.SyntaxKind.AmpersandAmpersandToken,
            );
            return (
              cbConjuncts.length === 2 &&
              isUnaryCallOnExpr(cbConjuncts[0]!, "isPlainObject", (a) => isIdent(a, paramName)) &&
              isUnaryCallOnExpr(cbConjuncts[1]!, `instanceOf${elemType}`, (a) =>
                isIdent(a, paramName),
              )
            );
          };

          const matchesDeclaredOptionalTypeGuard = (
            expr: ts.Expression,
            expectedProp: string,
            declaredType: string,
          ): boolean => {
            const conjuncts = flattenBinaryChain(
              expr,
              ts.SyntaxKind.AmpersandAmpersandToken,
            );
            if (conjuncts.length !== 2 && conjuncts.length !== 3) return false;
            if (!isStrictNotEqualTo(conjuncts[0]!, expectedProp, "undefined")) {
              return false;
            }

            const unionMembers = splitTopLevelUnion(declaredType);
            if (!unionMembers) return false;
            const nonUndefined = unionMembers
              .map((m) => m.trim())
              .filter((m) => m !== "undefined");
            const allowsNull = nonUndefined.includes("null");
            const coreTypes = nonUndefined.filter((m) => m !== "null");
            if (coreTypes.length !== 1) return false;
            const baseType = coreTypes[0]!;

            let checkExpr: ts.Expression;
            if (conjuncts.length === 3) {
              if (!allowsNull || !isStrictNotEqualTo(conjuncts[1]!, expectedProp, "null")) {
                return false;
              }
              checkExpr = conjuncts[2]!;
            } else {
              if (allowsNull) return false;
              checkExpr = conjuncts[1]!;
            }

            if (baseType === "string") {
              return isTypeofNotEqual(checkExpr, expectedProp, "string");
            }
            if (baseType === "boolean") {
              return isTypeofNotEqual(checkExpr, expectedProp, "boolean");
            }
            if (baseType === "number") {
              if (isTypeofNotEqual(checkExpr, expectedProp, "number")) return true;
              const parts = flattenBinaryChain(checkExpr, ts.SyntaxKind.BarBarToken);
              return (
                parts.length === 2 &&
                isTypeofNotEqual(parts[0]!, expectedProp, "number") &&
                isNumberIsNaNProp(parts[1]!, expectedProp)
              );
            }
            if (baseType === "Date") {
              return isNotDateOrNaN(checkExpr, expectedProp);
            }
            const arrMatch =
              /^Array<([A-Za-z_$][\w$]*)>$/.exec(baseType) ??
              /^([A-Za-z_$][\w$]*)\[\]$/.exec(baseType);
            if (arrMatch) {
              return isNotArrayOfModels(checkExpr, expectedProp, arrMatch[1]!);
            }
            if (/^[A-Za-z_$][\w$]*$/.test(baseType)) {
              if (isNotInlineEnumIncludes(checkExpr, expectedProp, baseType)) {
                return true;
              }
              const notInst = isNegated(checkExpr);
              if (
                notInst &&
                isUnaryCallOnExpr(notInst, `instanceOf${baseType}`, (a) =>
                  extractValueProp(a) === expectedProp,
                )
              ) {
                return true;
              }
              const parts = flattenBinaryChain(checkExpr, ts.SyntaxKind.BarBarToken);
              if (parts.length === 2) {
                const p0 = isNegated(parts[0]!);
                const p1 = isNegated(parts[1]!);
                if (
                  p0 &&
                  p1 &&
                  isUnaryCallOnExpr(p0, "isPlainObject", (a) =>
                    extractValueProp(a) === expectedProp,
                  ) &&
                  isUnaryCallOnExpr(p1, `instanceOf${baseType}`, (a) =>
                    extractValueProp(a) === expectedProp,
                  )
                ) {
                  return true;
                }
              }
            }
            return false;
          };

          const isRelaxedOldGuard = (ifStmt: ts.IfStatement): boolean => {
            if (relaxedProps.size === 0) return false;
            if (ifStmt.elseStatement || !returnsFailureLiteralOnly(ifStmt.thenStatement)) {
              return false;
            }
            const { props, hasDynamicValueAccess } = collectReferencedValueProps(ifStmt.expression);
            if (hasDynamicValueAccess || props.size === 0) return false;
            for (const p of props) {
              if (!relaxedProps.has(p)) return false;
            }
            return true;
          };

          const isOptionalNewGuard = (ifStmt: ts.IfStatement): boolean => {
            if (allowedNewProps.size === 0 || !newIface) return false;
            if (ifStmt.elseStatement || !returnsFailureLiteralOnly(ifStmt.thenStatement)) {
              return false;
            }
            const { props, hasDynamicValueAccess } = collectReferencedValueProps(ifStmt.expression);
            if (hasDynamicValueAccess || props.size !== 1) return false;
            const [onlyProp] = props;
            if (!onlyProp || !allowedNewProps.has(onlyProp)) return false;
            const propDecl = newIface.props.get(onlyProp);
            if (!propDecl || !propDecl.optional) return false;
            return matchesDeclaredOptionalTypeGuard(
              ifStmt.expression,
              onlyProp,
              propDecl.type,
            );
          };

          const strippedOldJs = transpileRuntimeJs(
            relPath,
            `function __f(value: any) ${stripTopLevelIfs(oldSf, oldFn.body, isRelaxedOldGuard)}`,
          );
          const strippedNewJs = transpileRuntimeJs(
            relPath,
            `function __f(value: any) ${stripTopLevelIfs(newSf, newFn.body, isOptionalNewGuard)}`,
          );
          if (isBenignRuntimePatchOnly(strippedOldJs, strippedNewJs)) {
            continue;
          }
        }
      }

      return true;
    }

    return true;
  }

  return false;
}

export function compareGeneratedFileMaps(
  oldFiles: ReadonlyMap<string, string>,
  newFiles: ReadonlyMap<string, string>,
  options: CompareGeneratedFileMapsOptions = {},
): SdkApiDiffResult {
  const breakingChanges: SurfaceChange[] = [];
  const additiveChanges: SurfaceChange[] = [];
  const changedFiles: string[] = [];
  const unclassifiedRuntimeFiles: string[] = [];
  let runtimeChanged = false;
  let requestOnlyByScope: Map<string, Set<string>> | null = null;
  const getRequestOnlySet = (scope: string): ReadonlySet<string> => {
    if (!requestOnlyByScope) {
      const oldMap = computeRequestOnlyModelsByScope(oldFiles, options.covariantOutputModels);
      const newMap = computeRequestOnlyModelsByScope(newFiles, options.covariantOutputModels);
      requestOnlyByScope = new Map();
      for (const [s, oldSet] of oldMap) {
        const newSet = newMap.get(s);
        const intersection = new Set<string>();
        if (newSet) {
          for (const modelName of oldSet) {
            if (newSet.has(modelName)) intersection.add(modelName);
          }
        }
        requestOnlyByScope.set(s, intersection);
      }
    }
    return requestOnlyByScope.get(scope) ?? new Set();
  };

  const allPaths = [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort();

  for (const relPath of allPaths) {
    // Skip barrel index files for declaration extraction (individual files own exports)
    // and skip hand-maintained runtime.ts.
    if (relPath.endsWith("/runtime.ts")) continue;
    const oldSrc = oldFiles.get(relPath);
    const newSrc = newFiles.get(relPath);
    if (oldSrc === newSrc) continue;

    changedFiles.push(relPath);
    const isBarrel =
      relPath.endsWith("/index.ts") &&
      (relPath.endsWith("/apis/index.ts") ||
        relPath.endsWith("/models/index.ts") ||
        /^src\/(?:trading|market-data)\/index\.ts$/.test(relPath));

    const oldJs = transpileRuntimeJs(relPath, oldSrc ?? "");
    const newJs = transpileRuntimeJs(relPath, newSrc ?? "");
    const fileRuntimeChanged = oldJs !== newJs;
    if (fileRuntimeChanged) {
      runtimeChanged = true;
    }

    const scope = targetPrefix(relPath);
    if (isBarrel) {
      const barrelDir = path.posix.dirname(relPath);
      const oldBarrels = oldSrc ? parseExports(oldSrc) : [];
      const newBarrels = newSrc ? parseExports(newSrc) : [];
      const barrelDiff = diffExports(oldBarrels, newBarrels);

      const resolveBarrelTargetFile = (entry: string): string | null => {
        const rawSpec = entry.startsWith("module:")
          ? entry.slice("module:".length)
          : entry.replace(/^(?:type-)?symbol:/, "").split("#")[0] ?? "";
        if (!rawSpec.startsWith("./")) return null;
        const normalized = rawSpec.endsWith(".ts") ? rawSpec : `${rawSpec}.ts`;
        return path.posix.join(barrelDir, normalized);
      };

      for (const removed of barrelDiff.removed) {
        const targetFile = resolveBarrelTargetFile(removed);
        // Skip entries whose target file was simultaneously deleted (already reported as breaking).
        if (targetFile && oldFiles.has(targetFile) && !newFiles.has(targetFile)) {
          continue;
        }
        breakingChanges.push({
          kind: "breaking",
          category: "export",
          symbol: `${scope}:${removed}`,
          detail: `re-export removed from ${relPath}`,
        });
      }
      for (const added of barrelDiff.added) {
        const targetFile = resolveBarrelTargetFile(added);
        // Skip entries whose target file was simultaneously added (already reported as additive).
        if (targetFile && !oldFiles.has(targetFile) && newFiles.has(targetFile)) {
          continue;
        }
        additiveChanges.push({
          kind: "additive",
          category: "export",
          symbol: `${scope}:${added}`,
          detail: `re-export added to ${relPath}`,
        });
      }
      continue;
    }

    const oldDecls = oldSrc ? extractDeclarations(relPath, oldSrc) : undefined;
    const newDecls = newSrc ? extractDeclarations(relPath, newSrc) : undefined;

    if (!oldDecls && newDecls) {
      for (const exp of [...newDecls.exports].sort()) {
        additiveChanges.push({
          kind: "additive",
          category: "export",
          symbol: `${scope}:${exp}`,
          detail: `added in ${relPath}`,
        });
      }
      continue;
    }
    if (oldDecls && !newDecls) {
      for (const exp of [...oldDecls.exports].sort()) {
        breakingChanges.push({
          kind: "breaking",
          category: "export",
          symbol: `${scope}:${exp}`,
          detail: `removed (${relPath} deleted)`,
        });
      }
      continue;
    }
    if (!oldDecls || !newDecls) continue;

    const breakingBefore = breakingChanges.length;
    const additiveBefore = additiveChanges.length;

    // 1. Exported classes & methods.
    for (const [className, oldMethods] of oldDecls.classes) {
      const newMethods = newDecls.classes.get(className);
      if (!newMethods) {
        breakingChanges.push({
          kind: "breaking",
          category: "class",
          symbol: `${scope}:${className}`,
          detail: "class removed",
        });
        continue;
      }
      for (const [mName, oldM] of oldMethods) {
        const newM = newMethods.get(mName);
        if (!newM) {
          breakingChanges.push({
            kind: "breaking",
            category: "method",
            symbol: `${scope}:${className}.${mName}`,
            detail: "method removed",
          });
        } else {
          compareMethods(
            `${scope}:${className}`,
            oldM,
            newM,
            breakingChanges,
            additiveChanges,
          );
        }
      }
      for (const mName of newMethods.keys()) {
        if (!oldMethods.has(mName)) {
          additiveChanges.push({
            kind: "additive",
            category: "method",
            symbol: `${scope}:${className}.${mName}`,
            detail: "method added",
          });
        }
      }
    }
    for (const className of newDecls.classes.keys()) {
      if (!oldDecls.classes.has(className)) {
        additiveChanges.push({
          kind: "additive",
          category: "class",
          symbol: `${scope}:${className}`,
          detail: "class added",
        });
      }
    }

    // 2. Exported interfaces & properties.
    for (const [ifaceName, oldIface] of oldDecls.interfaces) {
      const newIface = newDecls.interfaces.get(ifaceName);
      if (!newIface) {
        breakingChanges.push({
          kind: "breaking",
          category: "interface",
          symbol: `${scope}:${ifaceName}`,
          detail: "interface removed",
        });
        continue;
      }
      const oldExt = new Set(oldIface.extendsTypes);
      const newExt = new Set(newIface.extendsTypes);
      for (const ext of oldIface.extendsTypes) {
        if (!newExt.has(ext)) {
          breakingChanges.push({
            kind: "breaking",
            category: "interface",
            symbol: `${scope}:${ifaceName}`,
            detail: `removed extends ${ext}`,
          });
        }
      }
      for (const ext of newIface.extendsTypes) {
        if (!oldExt.has(ext)) {
          if (ext === "Record<string, unknown>") {
            additiveChanges.push({
              kind: "additive",
              category: "interface",
              symbol: `${scope}:${ifaceName}`,
              detail: `added extends ${ext}`,
            });
          } else {
            breakingChanges.push({
              kind: "breaking",
              category: "interface",
              symbol: `${scope}:${ifaceName}`,
              detail: `added extends ${ext}`,
            });
          }
        }
      }
      const isRequestOnly =
        oldIface.isApiFile || getRequestOnlySet(scope).has(ifaceName);
      for (const [pName, oldP] of oldIface.props) {
        const newP = newIface.props.get(pName);
        if (!newP) {
          breakingChanges.push({
            kind: "breaking",
            category: "property",
            symbol: `${scope}:${ifaceName}.${pName}`,
            detail: "property removed",
          });
          continue;
        }
        if (oldP.optional && !newP.optional) {
          breakingChanges.push({
            kind: "breaking",
            category: "property",
            symbol: `${scope}:${ifaceName}.${pName}`,
            detail: "property changed from optional to required",
          });
        } else if (!oldP.optional && newP.optional && !isRequestOnly) {
          breakingChanges.push({
            kind: "breaking",
            category: "property",
            symbol: `${scope}:${ifaceName}.${pName}`,
            detail: "response/model property changed from required to optional",
          });
        } else if (!oldP.optional && newP.optional && isRequestOnly) {
          additiveChanges.push({
            kind: "additive",
            category: "property",
            symbol: `${scope}:${ifaceName}.${pName}`,
            detail: "request property relaxed from required to optional",
          });
        }
        if (!oldP.readonly && newP.readonly) {
          breakingChanges.push({
            kind: "breaking",
            category: "property",
            symbol: `${scope}:${ifaceName}.${pName}`,
            detail: "property changed from mutable to readonly",
          });
        } else if (oldP.readonly && !newP.readonly) {
          additiveChanges.push({
            kind: "additive",
            category: "property",
            symbol: `${scope}:${ifaceName}.${pName}`,
            detail: "property relaxed from readonly to mutable",
          });
        }
        if (oldP.type !== newP.type && !isSameTopLevelUnion(oldP.type, newP.type)) {
          if (isRequestOnly && isPureUnionWidening(oldP.type, newP.type)) {
            additiveChanges.push({
              kind: "additive",
              category: "property",
              symbol: `${scope}:${ifaceName}.${pName}`,
              detail: `request property type widened from ${oldP.type} to ${newP.type}`,
            });
          } else {
            breakingChanges.push({
              kind: "breaking",
              category: "property",
              symbol: `${scope}:${ifaceName}.${pName}`,
              detail: `type changed from ${oldP.type} to ${newP.type}`,
            });
          }
        }
      }
      for (const [pName, newP] of newIface.props) {
        if (!oldIface.props.has(pName)) {
          if (newP.optional) {
            additiveChanges.push({
              kind: "additive",
              category: "property",
              symbol: `${scope}:${ifaceName}.${pName}`,
              detail: `optional property added (${newP.type})`,
            });
          } else {
            breakingChanges.push({
              kind: "breaking",
              category: "property",
              symbol: `${scope}:${ifaceName}.${pName}`,
              detail: `new required property added (${newP.type})`,
            });
          }
        }
      }
      for (const [keyType, oldIdx] of oldIface.indexSignatures) {
        const newIdx = newIface.indexSignatures.get(keyType);
        const idxSymbol = `${scope}:${ifaceName}[${keyType}]`;
        if (!newIdx) {
          breakingChanges.push({
            kind: "breaking",
            category: "property",
            symbol: idxSymbol,
            detail: `index signature [${keyType}]: ${oldIdx.valueType} removed`,
          });
          continue;
        }
        if (!oldIdx.readonly && newIdx.readonly) {
          breakingChanges.push({
            kind: "breaking",
            category: "property",
            symbol: idxSymbol,
            detail: "index signature changed from mutable to readonly",
          });
        } else if (oldIdx.readonly && !newIdx.readonly) {
          additiveChanges.push({
            kind: "additive",
            category: "property",
            symbol: idxSymbol,
            detail: "index signature relaxed from readonly to mutable",
          });
        }
        if (
          oldIdx.valueType !== newIdx.valueType &&
          !isSameTopLevelUnion(oldIdx.valueType, newIdx.valueType)
        ) {
          if (isRequestOnly && isPureUnionWidening(oldIdx.valueType, newIdx.valueType)) {
            additiveChanges.push({
              kind: "additive",
              category: "property",
              symbol: idxSymbol,
              detail: `request index signature widened from ${oldIdx.valueType} to ${newIdx.valueType}`,
            });
          } else {
            breakingChanges.push({
              kind: "breaking",
              category: "property",
              symbol: idxSymbol,
              detail: `index signature type changed from ${oldIdx.valueType} to ${newIdx.valueType}`,
            });
          }
        }
      }
      for (const [keyType, newIdx] of newIface.indexSignatures) {
        if (!oldIface.indexSignatures.has(keyType)) {
          const idxSymbol = `${scope}:${ifaceName}[${keyType}]`;
          if (isAnyIndexValueType(newIdx.valueType)) {
            additiveChanges.push({
              kind: "additive",
              category: "property",
              symbol: idxSymbol,
              detail: `index signature added (${newIdx.valueType})`,
            });
          } else {
            breakingChanges.push({
              kind: "breaking",
              category: "property",
              symbol: idxSymbol,
              detail: `new index signature added (${newIdx.valueType})`,
            });
          }
        }
      }
    }
    for (const ifaceName of newDecls.interfaces.keys()) {
      if (!oldDecls.interfaces.has(ifaceName)) {
        additiveChanges.push({
          kind: "additive",
          category: "interface",
          symbol: `${scope}:${ifaceName}`,
          detail: "interface added",
        });
      }
    }

    // 3. Exported enums (`enum` and `as const` enum objects).
    for (const [enumName, oldMembers] of oldDecls.enums) {
      const newMembers = newDecls.enums.get(enumName);
      if (!newMembers) {
        breakingChanges.push({
          kind: "breaking",
          category: "enum",
          symbol: `${scope}:${enumName}`,
          detail: "enum removed",
        });
        continue;
      }
      for (const [k, oldVal] of oldMembers) {
        const newVal = newMembers.get(k);
        if (newVal === undefined) {
          breakingChanges.push({
            kind: "breaking",
            category: "enum-member",
            symbol: `${scope}:${enumName}.${k}`,
            detail: `enum value ${oldVal} removed`,
          });
        } else if (newVal !== oldVal) {
          breakingChanges.push({
            kind: "breaking",
            category: "enum-member",
            symbol: `${scope}:${enumName}.${k}`,
            detail: `enum value changed from ${oldVal} to ${newVal}`,
          });
        }
      }
      for (const [k, newVal] of newMembers) {
        if (!oldMembers.has(k)) {
          additiveChanges.push({
            kind: "additive",
            category: "enum-member",
            symbol: `${scope}:${enumName}.${k}`,
            detail: `enum value ${newVal} added`,
          });
        }
      }
    }
    for (const enumName of newDecls.enums.keys()) {
      if (!oldDecls.enums.has(enumName)) {
        additiveChanges.push({
          kind: "additive",
          category: "enum",
          symbol: `${scope}:${enumName}`,
          detail: "enum added",
        });
      }
    }

    // 4. Exported type aliases.
    for (const [typeName, oldType] of oldDecls.typeAliases) {
      const newType = newDecls.typeAliases.get(typeName);
      if (newType === undefined) {
        breakingChanges.push({
          kind: "breaking",
          category: "type",
          symbol: `${scope}:${typeName}`,
          detail: "type alias removed",
        });
      } else if (newType !== oldType && !isSameTopLevelUnion(oldType, newType)) {
        const isRequestOnlyType = getRequestOnlySet(scope).has(typeName);
        if (
          isRequestOnlyType &&
          isPureUnionWidening(oldType, newType, { requireMultiMemberOld: true })
        ) {
          additiveChanges.push({
            kind: "additive",
            category: "type",
            symbol: `${scope}:${typeName}`,
            detail: `request type widened from ${oldType} to ${newType}`,
          });
        } else {
          breakingChanges.push({
            kind: "breaking",
            category: "type",
            symbol: `${scope}:${typeName}`,
            detail: `type changed from ${oldType} to ${newType}`,
          });
        }
      }
    }
    for (const typeName of newDecls.typeAliases.keys()) {
      if (!oldDecls.typeAliases.has(typeName)) {
        additiveChanges.push({
          kind: "additive",
          category: "type",
          symbol: `${scope}:${typeName}`,
          detail: "type alias added",
        });
      }
    }

    // 5. Exported functions (excluding internal FromJSON/ToJSON? Keep all exported functions checked).
    for (const [fnName, oldFn] of oldDecls.functions) {
      const newFn = newDecls.functions.get(fnName);
      if (!newFn) {
        breakingChanges.push({
          kind: "breaking",
          category: "function",
          symbol: `${scope}:${fnName}`,
          detail: "exported function removed",
        });
      } else {
        compareMethods(
          scope,
          { name: fnName, params: oldFn.params, returnType: oldFn.returnType },
          { name: fnName, params: newFn.params, returnType: newFn.returnType },
          breakingChanges,
          additiveChanges,
        );
      }
    }
    for (const fnName of newDecls.functions.keys()) {
      if (!oldDecls.functions.has(fnName)) {
        additiveChanges.push({
          kind: "additive",
          category: "function",
          symbol: `${scope}:${fnName}`,
          detail: "exported function added",
        });
      }
    }

    // 6. Non-enum exported const declarations.
    for (const [constName, oldSig] of oldDecls.consts) {
      const newSig = newDecls.consts.get(constName);
      if (newSig === undefined) {
        breakingChanges.push({
          kind: "breaking",
          category: "export",
          symbol: `${scope}:const:${constName}`,
          detail: "exported const removed",
        });
      } else if (newSig !== oldSig) {
        breakingChanges.push({
          kind: "breaking",
          category: "export",
          symbol: `${scope}:const:${constName}`,
          detail: `exported const changed from ${oldSig} to ${newSig}`,
        });
      }
    }
    for (const constName of newDecls.consts.keys()) {
      if (!oldDecls.consts.has(constName)) {
        additiveChanges.push({
          kind: "additive",
          category: "export",
          symbol: `${scope}:const:${constName}`,
          detail: "exported const added",
        });
      }
    }

    // 7. Named re-exports (`export { ... }`) on non-barrel files.
    for (const reExport of oldDecls.namedReExports) {
      if (!newDecls.namedReExports.has(reExport)) {
        breakingChanges.push({
          kind: "breaking",
          category: "export",
          symbol: `${scope}:${reExport}`,
          detail: `named export removed from ${relPath}`,
        });
      }
    }
    for (const reExport of newDecls.namedReExports) {
      if (!oldDecls.namedReExports.has(reExport)) {
        additiveChanges.push({
          kind: "additive",
          category: "export",
          symbol: `${scope}:${reExport}`,
          detail: `named export added to ${relPath}`,
        });
      }
    }

    // 8. Model wire-contract diff (`FromJSONTyped`, `ToJSONTyped`, `oneOf` discriminators, `instanceOf*`).
    if (relPath.includes("/models/") && oldSrc && newSrc) {
      const oldModelWire = extractModelWireContract(relPath, oldSrc);
      const newModelWire = extractModelWireContract(relPath, newSrc);
      compareModelWireContracts(scope, oldModelWire, newModelWire, newDecls, breakingChanges);
    }

    // 9. Per-file fail-closed runtime change accounting: flag any file whose
    // transpiled JS changed without a corresponding declaration/wire classification
    // on the specific modified runtime construct, even when another construct in
    // the same file had a valid additive change.
    if (
      fileRuntimeChanged &&
      breakingChanges.length === breakingBefore &&
      oldSrc !== undefined &&
      newSrc !== undefined &&
      hasUnexplainedRuntimeChangeInFile({
        relPath,
        scope,
        oldSrc,
        newSrc,
        oldJs,
        newJs,
        oldDecls,
        newDecls,
        fileAdditiveChanges: additiveChanges.slice(additiveBefore),
      })
    ) {
      unclassifiedRuntimeFiles.push(relPath);
    }
  }

  const breaking = breakingChanges.length > 0;
  let semver: SemverBump;
  if (breaking) {
    semver = "major";
  } else if (additiveChanges.length > 0) {
    semver = "minor";
  } else if (runtimeChanged) {
    semver = "patch";
  } else {
    semver = "none";
  }

  return {
    breaking,
    semver,
    runtimeChanged,
    unclassifiedRuntimeFiles,
    breakingChanges,
    additiveChanges,
    changedFiles,
  };
}

function readGitTreeTsFiles(
  repoRoot: string,
  baseRef: string,
  worktreeFiles: ReadonlyMap<string, string>,
): Map<string, string> {
  const resolvedCommit = capture("git", ["rev-parse", "--verify", `${baseRef}^{commit}`], {
    cwd: repoRoot,
  });
  if (!resolvedCommit) {
    throw new Error(`Unable to resolve git base ref "${baseRef}"`);
  }

  const listed = captureRaw(
    "git",
    ["ls-tree", "-r", "--name-only", resolvedCommit, "--", "src/trading", "src/market-data"],
    { cwd: repoRoot },
  );
  if (listed === null) {
    throw new Error(`Failed to list git tree for "${baseRef}" (${resolvedCommit})`);
  }

  const diffed = captureRaw(
    "git",
    ["diff", "--no-renames", "--name-only", resolvedCommit, "--", "src/trading", "src/market-data"],
    { cwd: repoRoot },
  );
  if (diffed === null) {
    throw new Error(`Failed to diff worktree against "${baseRef}" (${resolvedCommit})`);
  }
  const dirtyPaths = new Set(
    diffed
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );

  const out = new Map<string, string>();
  for (const rel of listed.split("\n").map((l) => l.trim()).filter((l) => l.endsWith(".ts"))) {
    if (rel.endsWith("/runtime.ts")) continue;
    if (!dirtyPaths.has(rel) && worktreeFiles.has(rel)) {
      out.set(rel, worktreeFiles.get(rel)!);
      continue;
    }
    const content = captureRaw("git", ["show", `${resolvedCommit}:${rel}`], { cwd: repoRoot });
    if (content === null) {
      throw new Error(`Failed to read "${rel}" from git commit ${resolvedCommit}`);
    }
    out.set(rel, content);
  }
  return out;
}

function readWorktreeTsFiles(repoRoot: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const target of ["trading", "market-data"] as const) {
    const base = path.join(repoRoot, "src", target);
    const rootIndex = path.join(base, "index.ts");
    if (fs.existsSync(rootIndex)) {
      out.set(`src/${target}/index.ts`, fs.readFileSync(rootIndex, "utf8"));
    }
    for (const sub of ["apis", "models"]) {
      const dir = path.join(base, sub);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir).sort()) {
        if (!name.endsWith(".ts")) continue;
        const full = path.join(dir, name);
        out.set(`src/${target}/${sub}/${name}`, fs.readFileSync(full, "utf8"));
      }
    }
  }
  return out;
}

/**
 * Scan hand-written public SDK facade modules (`src/orders.ts`, `src/client.ts`,
 * `src/marketDataShapes.ts`, `src/streaming/*.ts`) for exported return types so
 * request models returned by ergonomic builders (such as `CreateOrderRequest`)
 * are treated as covariant outputs rather than request-only inputs.
 */
export function collectHandWrittenCovariantModels(repoRoot: string): Set<string> {
  const models = new Set<string>();
  const candidateFiles = [
    path.join(repoRoot, "src", "orders.ts"),
    path.join(repoRoot, "src", "client.ts"),
    path.join(repoRoot, "src", "marketDataShapes.ts"),
  ];
  const streamingDir = path.join(repoRoot, "src", "streaming");
  if (fs.existsSync(streamingDir)) {
    for (const entry of fs.readdirSync(streamingDir).sort()) {
      if (entry.endsWith(".ts")) {
        candidateFiles.push(path.join(streamingDir, entry));
      }
    }
  }
  for (const fullPath of candidateFiles) {
    if (!fs.existsSync(fullPath)) continue;
    const src = fs.readFileSync(fullPath, "utf8");
    const decls = extractDeclarations(fullPath, src);
    for (const fn of decls.functions.values()) {
      for (const id of extractTypeIdentifiers(fn.returnType)) {
        models.add(id);
      }
    }
    for (const methods of decls.classes.values()) {
      for (const m of methods.values()) {
        for (const id of extractTypeIdentifiers(m.returnType)) {
          models.add(id);
        }
      }
    }
  }
  return models;
}

export function compareGeneratedTreesAgainstGit(
  repoRoot: string,
  baseRef = "HEAD",
): SdkApiDiffResult {
  const newFiles = readWorktreeTsFiles(repoRoot);
  const oldFiles = readGitTreeTsFiles(repoRoot, baseRef, newFiles);
  const covariantOutputModels = collectHandWrittenCovariantModels(repoRoot);
  return compareGeneratedFileMaps(oldFiles, newFiles, { covariantOutputModels });
}

export function formatSdkCompatReport(result: SdkApiDiffResult): string {
  const lines = ["# Generated TypeScript SDK compatibility report", ""];
  lines.push(
    `- **Breaking public SDK changes:** ${result.breaking ? "yes" : "no"}`,
    `- **Recommended semver bump:** \`${result.semver}\``,
    `- **Shipped runtime JS changed:** ${result.runtimeChanged ? "yes" : "no"}`,
    `- **Unclassified runtime JS files:** ${result.unclassifiedRuntimeFiles.length}`,
    `- **Generated TypeScript files changed:** ${result.changedFiles.length}`,
    "",
  );

  if (result.unclassifiedRuntimeFiles.length > 0) {
    lines.push("## Unclassified runtime JS changes (manual review required)", "");
    for (const f of result.unclassifiedRuntimeFiles) {
      lines.push(`- \`${sanitizeMarkdownInline(f)}\``);
    }
    lines.push("");
  }

  if (result.breakingChanges.length > 0) {
    lines.push("**Breaking TypeScript SDK compatibility changes detected.**", "");
    for (const change of result.breakingChanges) {
      lines.push(
        `- [BREAKING ${change.category}] \`${sanitizeMarkdownInline(change.symbol)}\`: ${sanitizeMarkdownInline(change.detail)}`,
      );
    }
    lines.push("");
  } else {
    lines.push("No breaking public TypeScript SDK compatibility changes detected.", "");
  }

  if (result.additiveChanges.length > 0) {
    lines.push("## Additive public TypeScript changes", "");
    const shown = result.additiveChanges.slice(0, 60);
    for (const change of shown) {
      lines.push(
        `- [${change.category}] \`${sanitizeMarkdownInline(change.symbol)}\`: ${sanitizeMarkdownInline(change.detail)}`,
      );
    }
    if (result.additiveChanges.length > shown.length) {
      lines.push(`- ... and ${result.additiveChanges.length - shown.length} more additive changes`);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * Format a safe, minimal `.changeset/openapi-adopt.md` for verified non-breaking
 * `minor` or `patch` updates. Returns `null` when `semver` is `"none"` or `"major"`.
 */
export function formatAutoChangeset(
  result: SdkApiDiffResult,
  changedApis: readonly string[],
): string | null {
  if (
    result.breaking ||
    result.unclassifiedRuntimeFiles.length > 0 ||
    (result.semver !== "minor" && result.semver !== "patch")
  ) {
    return null;
  }
  const rawApisLabel =
    changedApis.length > 0
      ? changedApis
          .map((api) => (api === "trading" ? "Trading" : api === "market-data" ? "Market Data" : api))
          .join(" and ")
      : "OpenAPI";
  const apisLabel =
    rawApisLabel
      .replace(/[#<>@[\]()]/g, "")
      .replace(/\s+/g, " ")
      .trim() || "OpenAPI";

  const summaryLines: string[] = [];
  if (result.semver === "minor") {
    const count = result.additiveChanges.length;
    const noun = count === 1 ? "change" : "changes";
    summaryLines.push(
      `Adopt upstream ${apisLabel} OpenAPI updates (${count} additive TypeScript API/model ${noun}).`,
    );

    const priorityOrder: Record<SurfaceChange["category"], number> = {
      class: 0,
      method: 1,
      interface: 2,
      enum: 3,
      "enum-member": 4,
      property: 5,
      type: 6,
      function: 7,
      export: 8,
    };
    const highlights: string[] = [];
    const seen = new Set<string>();
    const sortedChanges = [...result.additiveChanges].sort(
      (a, b) =>
        (priorityOrder[a.category] ?? 99) - (priorityOrder[b.category] ?? 99) ||
        a.symbol.localeCompare(b.symbol),
    );
    for (const change of sortedChanges) {
      const cleanSymbol = change.symbol
        .replace(/^src\/(?:trading|market-data):/, "")
        .replace(/^(?:class|interface|enum|type|const|function):/, "")
        .replace(/[#<>@[\]()]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!cleanSymbol || seen.has(cleanSymbol)) continue;
      seen.add(cleanSymbol);
      const rawDetail = change.detail
        .replace(/[#<>@[\]()]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      const cleanDetail =
        rawDetail.length > 160 ? `${rawDetail.slice(0, 157).trimEnd()}...` : rawDetail;
      highlights.push(
        cleanDetail ? `- ${cleanSymbol}: ${cleanDetail}` : `- ${cleanSymbol}`,
      );
    }
    const maxHighlights = 8;
    for (const item of highlights.slice(0, maxHighlights)) {
      summaryLines.push(item);
    }
    if (highlights.length > maxHighlights) {
      summaryLines.push(`- ... and ${highlights.length - maxHighlights} more`);
    }
  } else {
    summaryLines.push(
      `Adopt upstream ${apisLabel} OpenAPI runtime updates with no public TypeScript signature changes.`,
    );
  }

  // Strictly plain text: no `#` headings, no raw HTML, no `@mentions`, no Markdown links.
  const body = summaryLines
    .map((line) =>
      line
        .replace(/[#<>@[\]]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .join("\n");

  return `---\n"@alpacahq/alpaca-trade-api": ${result.semver}\n---\n\n${body}\n`;
}
