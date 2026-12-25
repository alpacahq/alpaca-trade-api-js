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
  breakingChanges: SurfaceChange[];
  additiveChanges: SurfaceChange[];
  changedFiles: string[];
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
    // Widening to `any` or `T | any` is safe for contravariant inputs, but not for
    // exported `oneOf` type aliases (`requireMultiMemberOld`) where callers narrow variants.
    return !requireMultiMemberOld;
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
        outputSeeds: new Set(),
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

function extractWireContract(
  body: ts.Block | undefined,
): {
  httpMethod?: string;
  urlPath?: string;
  requiredRuntimeParams?: string[];
  queryKeys?: string[];
  headerKeys?: string[];
} {
  if (!body) return {};
  let httpMethod: string | undefined;
  let urlPath: string | undefined;
  const requiredSet = new Set<string>();
  const queryKeySet = new Set<string>();
  const headerKeySet = new Set<string>();

  const visit = (node: ts.Node): void => {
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
      if (
        ts.isElementAccessExpression(node.left) &&
        ts.isIdentifier(node.left.expression) &&
        (ts.isStringLiteral(node.left.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(node.left.argumentExpression))
      ) {
        const target = node.left.expression.text;
        const wireKey = node.left.argumentExpression.text;
        if (target === "queryParameters") queryKeySet.add(wireKey);
        else if (target === "headerParameters") headerKeySet.add(wireKey);
      } else if (
        ts.isPropertyAccessExpression(node.left) &&
        ts.isIdentifier(node.left.expression)
      ) {
        const target = node.left.expression.text;
        const wireKey = node.left.name.text;
        if (target === "queryParameters") queryKeySet.add(wireKey);
        else if (target === "headerParameters") headerKeySet.add(wireKey);
      }
    }

    if (
      ts.isNewExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "runtime" &&
      node.expression.name.text === "RequiredError" &&
      node.arguments &&
      node.arguments.length >= 1
    ) {
      const firstArg = node.arguments[0]!;
      if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
        requiredSet.add(firstArg.text);
      }
    }

    if (
      httpMethod === undefined &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
      (node.expression.name.text === "request" ||
        node.expression.name.text === "requestSse")
    ) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
        for (const prop of firstArg.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
            prop.name.text === "method" &&
            (ts.isStringLiteral(prop.initializer) ||
              ts.isNoSubstitutionTemplateLiteral(prop.initializer))
          ) {
            httpMethod = prop.initializer.text.toUpperCase();
            break;
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(body);
  return {
    httpMethod,
    urlPath,
    requiredRuntimeParams: requiredSet.size > 0 ? [...requiredSet].sort() : undefined,
    queryKeys: queryKeySet.size > 0 ? [...queryKeySet].sort() : undefined,
    headerKeys: headerKeySet.size > 0 ? [...headerKeySet].sort() : undefined,
  };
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
        const wire = isApiFile ? extractWireContract(member.body) : {};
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

export function compareGeneratedFileMaps(
  oldFiles: ReadonlyMap<string, string>,
  newFiles: ReadonlyMap<string, string>,
): SdkApiDiffResult {
  const breakingChanges: SurfaceChange[] = [];
  const additiveChanges: SurfaceChange[] = [];
  const changedFiles: string[] = [];
  let runtimeChanged = false;
  let requestOnlyByScope: Map<string, Set<string>> | null = null;
  const getRequestOnlySet = (scope: string): ReadonlySet<string> => {
    if (!requestOnlyByScope) {
      const oldMap = computeRequestOnlyModelsByScope(oldFiles);
      const newMap = computeRequestOnlyModelsByScope(newFiles);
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

    if (
      transpileRuntimeJs(relPath, oldSrc ?? "") !== transpileRuntimeJs(relPath, newSrc ?? "")
    ) {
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

export function compareGeneratedTreesAgainstGit(
  repoRoot: string,
  baseRef = "HEAD",
): SdkApiDiffResult {
  const newFiles = readWorktreeTsFiles(repoRoot);
  const oldFiles = readGitTreeTsFiles(repoRoot, baseRef, newFiles);
  return compareGeneratedFileMaps(oldFiles, newFiles);
}

export function formatSdkCompatReport(result: SdkApiDiffResult): string {
  const lines = ["# Generated TypeScript SDK compatibility report", ""];
  lines.push(
    `- **Breaking public SDK changes:** ${result.breaking ? "yes" : "no"}`,
    `- **Recommended semver bump:** \`${result.semver}\``,
    `- **Shipped runtime JS changed:** ${result.runtimeChanged ? "yes" : "no"}`,
    `- **Generated TypeScript files changed:** ${result.changedFiles.length}`,
    "",
  );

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
  if (result.breaking || (result.semver !== "minor" && result.semver !== "patch")) {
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
