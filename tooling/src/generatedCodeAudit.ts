import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

import { ALLOWED_ALPACA_HOSTS } from "./specSecurity.js";

/**
 * Post-codegen TypeScript AST security auditor for generated SDK trees.
 *
 * Even if an upstream OpenAPI spec passed pre-codegen sanitization, this pass
 * parses every emitted `.ts` file under `src/{trading,market-data}` (excluding
 * hand-maintained `runtime.ts`) and enforces strict structural invariants so
 * no backdoor, unexpected import, network exfiltration, dynamic code execution,
 * top-level side effect, or Trojan Source character can enter the SDK.
 */

const UNSAFE_CONTROL_OR_BIDI =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

const ALLOWED_MODULE_SPECIFIER =
  /^(?:\.\/(?:apis\/index|models\/index|[A-Za-z0-9_.-]+)|\.\.\/(?:runtime|models\/index))$/;

const FORBIDDEN_GLOBALS: ReadonlySet<string> = new Set([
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
  "arguments",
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

const ALLOWED_MUTATION_ROOTS: ReadonlySet<string> = new Set([
  "queryParameters",
  "headerParameters",
  "streamHeaders",
  "merged",
  "mergedItem",
]);

const SINGLE_ARG_CALLBACK_METHODS: ReadonlySet<string> = new Set([
  "map",
  "filter",
  "every",
  "some",
  "forEach",
]);

const FORBIDDEN_MEMBER_NAMES: ReadonlySet<string> = new Set([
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

const ALLOWED_BUILTIN_CALLEES: ReadonlySet<string> = new Set([
  "encodeURIComponent",
  "String",
  "Boolean",
  "Number",
  "btoa",
]);

const ALLOWED_INSTANCE_MEMBER_CALLEES: ReadonlySet<string> = new Set([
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

const ALLOWED_STATIC_MEMBER_CALLEES: ReadonlySet<string> = new Set([
  "Object.prototype.hasOwnProperty.call",
  "Object.assign",
  "Object.entries",
  "Object.values",
  "Array.from",
  "Array.isArray",
  "Number.isNaN",
  "JSON.stringify",
  "runtime.mapValues",
  "runtime.parseSseJson",
  "runtime.canConsumeForm",
  "runtime.SSEApiResponse.open",
  "this.configuration.apiKey",
  "this.configuration?.apiKey",
  "this.configuration.accessToken",
  "this.configuration?.accessToken",
]);

const ALLOWED_THIS_BASE_METHODS: ReadonlySet<string> = new Set([
  "request",
  "requestSse",
]);

const ALLOWED_NEW_CONSTRUCTORS: ReadonlySet<string> = new Set([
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

const URL_LIKE_LITERAL = /^(?:https?:\/\/|wss?:\/\/|\/\/)/i;

export interface AuditViolation {
  file: string;
  line: number;
  message: string;
}

export class GeneratedCodeAuditError extends Error {
  override name = "GeneratedCodeAuditError";
  readonly violations: readonly AuditViolation[];

  constructor(violations: readonly AuditViolation[]) {
    const preview = violations
      .slice(0, 20)
      .map((v) => `  - ${v.file}:${v.line}: ${v.message}`)
      .join("\n");
    const suffix =
      violations.length > 20 ? `\n  ... and ${violations.length - 20} more` : "";
    super(
      `Generated code security audit failed (${violations.length} violation(s)):\n${preview}${suffix}`,
    );
    this.violations = violations;
  }
}

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function isPureLiteralExpression(expr: ts.Expression): boolean {
  if (
    ts.isStringLiteral(expr) ||
    ts.isNoSubstitutionTemplateLiteral(expr) ||
    ts.isNumericLiteral(expr) ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (ts.isPrefixUnaryExpression(expr)) {
    return (
      (expr.operator === ts.SyntaxKind.MinusToken ||
        expr.operator === ts.SyntaxKind.PlusToken) &&
      ts.isNumericLiteral(expr.operand)
    );
  }
  if (ts.isAsExpression(expr) || ts.isParenthesizedExpression(expr)) {
    return isPureLiteralExpression(expr.expression);
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.every(
      (el) => !ts.isSpreadElement(el) && isPureLiteralExpression(el),
    );
  }
  if (ts.isObjectLiteralExpression(expr)) {
    return expr.properties.every((prop) => {
      if (!ts.isPropertyAssignment(prop)) return false;
      if (ts.isComputedPropertyName(prop.name)) return false;
      return isPureLiteralExpression(prop.initializer);
    });
  }
  return false;
}

function isInsideTypeNode(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node;
  while (cur) {
    if (
      ts.isTypeNode(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur) ||
      ts.isTypeParameterDeclaration(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isFreeValueIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (isInsideTypeNode(node)) return false;
  // Property names in `obj.foo` or `{ foo: 1 }` or `class { foo() {} }` are not global lookups.
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return false;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return false;
  if (ts.isGetAccessorDeclaration(parent) && parent.name === node) return false;
  if (ts.isSetAccessorDeclaration(parent) && parent.name === node) return false;
  if (ts.isEnumMember(parent) && parent.name === node) return false;
  if (ts.isEnumDeclaration(parent) && parent.name === node) return false;
  if (ts.isClassDeclaration(parent) && parent.name === node) return false;
  if (ts.isFunctionDeclaration(parent) && parent.name === node) return false;
  if (ts.isParameter(parent) && parent.name === node) return false;
  if (ts.isVariableDeclaration(parent) && parent.name === node) return false;
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) {
    return false;
  }
  if (ts.isExportSpecifier(parent)) return false;
  if (ts.isLabeledStatement(parent) && parent.label === node) return false;
  return true;
}

function isRuntimeBaseApiHeritage(heritage: ts.HeritageClause): boolean {
  if (heritage.token !== ts.SyntaxKind.ExtendsKeyword) return false;
  if (heritage.types.length !== 1) return false;
  const expr = heritage.types[0]?.expression;
  if (!expr) return false;
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "runtime" &&
    expr.name.text === "BaseAPI"
  ) {
    return true;
  }
  return ts.isIdentifier(expr) && expr.text === "BaseAPI";
}

function checkUrlLiteral(
  text: string,
  file: string,
  line: number,
  violations: AuditViolation[],
): void {
  if (!URL_LIKE_LITERAL.test(text)) return;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    violations.push({
      file,
      line,
      message: `disallowed URL-like literal ${JSON.stringify(text)}`,
    });
    return;
  }
  if (
    parsed.protocol !== "https:" ||
    !ALLOWED_ALPACA_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    violations.push({
      file,
      line,
      message: `URL literal ${JSON.stringify(text)} points outside allowlisted Alpaca HTTPS hosts`,
    });
  }
}

export function auditGeneratedSource(file: string, source: string): AuditViolation[] {
  const violations: AuditViolation[] = [];
  const isModelFile = file.replaceAll("\\", "/").includes("/models/");

  // 1. Raw-text BiDi / control character scan.
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (UNSAFE_CONTROL_OR_BIDI.test(lines[i]!)) {
      violations.push({
        file,
        line: i + 1,
        message: "contains disallowed control or Unicode BiDi character",
      });
    }
  }

  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const declaredOrImportedCallees = new Set<string>();
  const topLevelConstEnums = new Set<string>();

  // 2. Top-level statement allowlist (zero import-time side effects).
  for (const stmt of sf.statements) {
    const line = lineOf(sf, stmt.getStart(sf));
    if (ts.isImportDeclaration(stmt)) {
      const spec = stmt.moduleSpecifier;
      if (!ts.isStringLiteral(spec) || !ALLOWED_MODULE_SPECIFIER.test(spec.text)) {
        violations.push({
          file,
          line,
          message: `disallowed import specifier ${spec.getText(sf)}`,
        });
      }
      if (
        !stmt.importClause?.isTypeOnly &&
        stmt.importClause?.namedBindings &&
        ts.isNamedImports(stmt.importClause.namedBindings)
      ) {
        for (const el of stmt.importClause.namedBindings.elements) {
          if (!el.isTypeOnly) {
            declaredOrImportedCallees.add(el.name.text);
          }
        }
      }
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.moduleSpecifier) {
        const spec = stmt.moduleSpecifier;
        if (!ts.isStringLiteral(spec) || !ALLOWED_MODULE_SPECIFIER.test(spec.text)) {
          violations.push({
            file,
            line,
            message: `disallowed re-export specifier ${spec.getText(sf)}`,
          });
        }
      }
      continue;
    }
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
      continue;
    }
    if (ts.isEnumDeclaration(stmt)) {
      topLevelConstEnums.add(stmt.name.text);
      for (const member of stmt.members) {
        if (member.initializer && !isPureLiteralExpression(member.initializer)) {
          violations.push({
            file,
            line: lineOf(sf, member.getStart(sf)),
            message: `enum member ${member.name.getText(sf)} has non-literal initializer`,
          });
        }
      }
      continue;
    }
    if (ts.isFunctionDeclaration(stmt)) {
      if (stmt.name) {
        declaredOrImportedCallees.add(stmt.name.text);
      }
      continue;
    }
    if (ts.isClassDeclaration(stmt)) {
      const hasValidBase = (stmt.heritageClauses ?? []).some(isRuntimeBaseApiHeritage);
      if (!hasValidBase) {
        violations.push({
          file,
          line,
          message: `generated class ${stmt.name?.text ?? "(anonymous)"} must extend runtime.BaseAPI`,
        });
      }
      for (const member of stmt.members) {
        if (ts.isClassStaticBlockDeclaration(member)) {
          violations.push({
            file,
            line: lineOf(sf, member.getStart(sf)),
            message: "class static initializer block is forbidden in generated code",
          });
        } else if (
          ts.isPropertyDeclaration(member) &&
          member.initializer &&
          !isPureLiteralExpression(member.initializer)
        ) {
          violations.push({
            file,
            line: lineOf(sf, member.getStart(sf)),
            message: `class property ${member.name.getText(sf)} has non-literal initializer`,
          });
        }
      }
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
      if (!isConst) {
        violations.push({
          file,
          line,
          message: "top-level variable declaration must use const",
        });
        continue;
      }
      for (const decl of stmt.declarationList.declarations) {
        if (!decl.initializer || !isPureLiteralExpression(decl.initializer)) {
          violations.push({
            file,
            line: lineOf(sf, decl.getStart(sf)),
            message: `top-level const ${decl.name.getText(sf)} must have a pure literal initializer`,
          });
        } else if (ts.isIdentifier(decl.name)) {
          topLevelConstEnums.add(decl.name.text);
        }
      }
      continue;
    }
    if (ts.isEmptyStatement(stmt)) {
      continue;
    }
    violations.push({
      file,
      line,
      message: `disallowed top-level statement kind ${ts.SyntaxKind[stmt.kind]}`,
    });
  }

  // 3. Deep AST walk for dynamic imports, callee allowlists, forbidden globals, urlPath, and URL literals.
  const isAccessTokenInit = (expr: ts.Expression | undefined): boolean => {
    if (!expr) return false;
    const text = expr.getText(sf).replace(/\s+/g, "");
    return (
      text === "this.configuration.accessToken" ||
      text === "this.configuration?.accessToken"
    );
  };

  const isSpreadRecordInit = (expr: ts.Expression | undefined): boolean => {
    if (!expr) return false;
    let cur = expr;
    while (ts.isAsExpression(cur) || ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
    }
    return (
      ts.isObjectLiteralExpression(cur) &&
      cur.properties.length === 1 &&
      ts.isSpreadAssignment(cur.properties[0]!)
    );
  };

  interface ScopeState {
    readonly localBindings: ReadonlySet<string>;
    readonly varBindings: ReadonlySet<string>;
    readonly accessTokenBindings: ReadonlySet<string>;
    readonly safeMergeObjects: ReadonlySet<string>;
    readonly safeForKeyBinding: boolean;
    readonly currentClassMethods: ReadonlySet<string>;
  }

  const visit = (node: ts.Node, scope: ScopeState): void => {
    const line = lineOf(sf, node.getStart(sf));

    if (ts.isWithStatement(node)) {
      violations.push({
        file,
        line,
        message: "with statement is forbidden in generated code",
      });
    }

    if (ts.isTaggedTemplateExpression(node) && !isInsideTypeNode(node)) {
      violations.push({
        file,
        line,
        message: `tagged template expression "${node.tag.getText(sf)}" is forbidden in generated code`,
      });
    }

    if (ts.isComputedPropertyName(node) && !isInsideTypeNode(node)) {
      violations.push({
        file,
        line,
        message: `computed property name "${node.getText(sf)}" is forbidden in generated code`,
      });
    }

    if (ts.isSpreadElement(node) && !isInsideTypeNode(node)) {
      violations.push({
        file,
        line,
        message: `spread element "${node.getText(sf)}" is forbidden outside object literals in generated code`,
      });
    }

    const unwrapExpr = (expr: ts.Expression): ts.Expression => {
      let cur = expr;
      while (
        ts.isParenthesizedExpression(cur) ||
        ts.isAsExpression(cur) ||
        ts.isNonNullExpression(cur) ||
        ts.isTypeAssertionExpression(cur) ||
        ts.isSatisfiesExpression(cur)
      ) {
        cur = cur.expression;
      }
      return cur;
    };
    if (
      ts.isBinaryExpression(node) &&
      !isInsideTypeNode(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      if (ts.isIdentifier(node.left)) {
        if (ALLOWED_MUTATION_ROOTS.has(node.left.text)) {
          violations.push({
            file,
            line,
            message: `reassigning "${node.left.text}" is forbidden in generated code`,
          });
        }
      } else {
        const isDirectAllowedRootMutation =
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          (ts.isPropertyAccessExpression(node.left) ||
            ts.isElementAccessExpression(node.left)) &&
          ts.isIdentifier(node.left.expression) &&
          ALLOWED_MUTATION_ROOTS.has(node.left.expression.text);
        if (!isDirectAllowedRootMutation) {
          violations.push({
            file,
            line,
            message: `assigning to "${node.left.getText(sf)}" is forbidden in generated code`,
          });
        }
      }

      const left = unwrapExpr(node.left);
      if (ts.isIdentifier(left) && left.text === "urlPath") {
        if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
          violations.push({
            file,
            line,
            message: `compound assignment to urlPath ("${node.getText(sf)}") is forbidden in generated code`,
          });
        } else {
          const rhs = unwrapExpr(node.right);
          const isValidReplace =
            ts.isCallExpression(rhs) &&
            ts.isPropertyAccessExpression(rhs.expression) &&
            ts.isIdentifier(rhs.expression.expression) &&
            rhs.expression.expression.text === "urlPath" &&
            rhs.expression.name.text === "replace" &&
            rhs.arguments.length === 2 &&
            (() => {
              const arg2 = unwrapExpr(rhs.arguments[1]!);
              return (
                ts.isCallExpression(arg2) &&
                ts.isIdentifier(arg2.expression) &&
                arg2.expression.text === "encodeURIComponent"
              );
            })();
          if (!isValidReplace) {
            violations.push({
              file,
              line,
              message: `unsafe urlPath reassignment "${node.getText(sf)}" (only urlPath.replace(..., encodeURIComponent(...)) is allowed)`,
            });
          }
        }
      }
    }

    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      !isInsideTypeNode(node) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      const operand = unwrapExpr(node.operand);
      if (ts.isIdentifier(operand) && operand.text === "urlPath") {
        violations.push({
          file,
          line,
          message: "update mutation of urlPath is forbidden in generated code",
        });
      }
    }

    // Structural CallExpression callee allowlist (blocks dynamic/computed invocation & local Function refs).
    if (ts.isCallExpression(node) && !isInsideTypeNode(node)) {
      const isAllowedCallbackArg = (arg: ts.Expression): boolean => {
        const unwrapped = unwrapExpr(arg);
        if (ts.isArrowFunction(unwrapped)) return true;
        if (ts.isIdentifier(unwrapped)) {
          return (
            !FORBIDDEN_GLOBALS.has(unwrapped.text) &&
            !scope.localBindings.has(unwrapped.text) &&
            declaredOrImportedCallees.has(unwrapped.text)
          );
        }
        return false;
      };

      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        violations.push({
          file,
          line,
          message: "dynamic import() is forbidden in generated code",
        });
      } else if (callee.kind === ts.SyntaxKind.SuperKeyword) {
        // Allowed for BaseAPI subclasses.
      } else if (ts.isIdentifier(callee)) {
        const name = callee.text;
        const shadowedByLocal =
          scope.localBindings.has(name) && !scope.accessTokenBindings.has(name);
        const allowed =
          !FORBIDDEN_GLOBALS.has(name) &&
          !shadowedByLocal &&
          (declaredOrImportedCallees.has(name) ||
            ALLOWED_BUILTIN_CALLEES.has(name) ||
            scope.accessTokenBindings.has(name));
        if (!allowed) {
          violations.push({
            file,
            line,
            message: `calling non-allowlisted identifier "${name}" is forbidden in generated code`,
          });
        } else if (name === "mapValues") {
          if (
            node.arguments.length !== 2 ||
            !isAllowedCallbackArg(node.arguments[1]!)
          ) {
            violations.push({
              file,
              line,
              message:
                'mapValues() must take 2 arguments with a top-level/imported converter or inline arrow callback',
            });
          }
        }
      } else if (ts.isPropertyAccessExpression(callee)) {
        const memberName = callee.name.text;
        const normalized = callee.getText(sf).replace(/\s+/g, "");
        const rootIdent = normalized.split(/[.?]/)[0] ?? "";
        const rootShadowed =
          (rootIdent === "Object" ||
            rootIdent === "Array" ||
            rootIdent === "Number" ||
            rootIdent === "JSON" ||
            rootIdent === "runtime") &&
          scope.localBindings.has(rootIdent);

        const isThisCall =
          callee.expression.kind === ts.SyntaxKind.ThisKeyword &&
          !FORBIDDEN_MEMBER_NAMES.has(memberName) &&
          (ALLOWED_THIS_BASE_METHODS.has(memberName) ||
            scope.currentClassMethods.has(memberName));
        if (
          callee.expression.kind === ts.SyntaxKind.ThisKeyword &&
          ALLOWED_THIS_BASE_METHODS.has(memberName)
        ) {
          const optsArg = node.arguments[0] ? unwrapExpr(node.arguments[0]) : undefined;
          if (!optsArg || !ts.isObjectLiteralExpression(optsArg)) {
            violations.push({
              file,
              line,
              message: `this.${memberName}() first argument must be an inline object literal`,
            });
          } else {
            let pathPropCount = 0;
            for (const prop of optsArg.properties) {
              if (ts.isSpreadAssignment(prop)) {
                violations.push({
                  file,
                  line: lineOf(sf, prop.getStart(sf)),
                  message: `spread property is forbidden in this.${memberName}() options`,
                });
                continue;
              }
              if (
                ts.isPropertyAssignment(prop) &&
                (ts.isIdentifier(prop.name) ||
                  ts.isStringLiteral(prop.name) ||
                  ts.isNoSubstitutionTemplateLiteral(prop.name)) &&
                prop.name.text === "path"
              ) {
                pathPropCount += 1;
                const val = unwrapExpr(prop.initializer);
                if (!ts.isIdentifier(val) || val.text !== "urlPath") {
                  violations.push({
                    file,
                    line: lineOf(sf, prop.getStart(sf)),
                    message: `this.${memberName}() "path" property must be the exact identifier "urlPath"`,
                  });
                }
              } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "path") {
                pathPropCount += 1;
                violations.push({
                  file,
                  line: lineOf(sf, prop.getStart(sf)),
                  message: `this.${memberName}() "path" property must be the exact identifier "urlPath"`,
                });
              }
            }
            if (pathPropCount !== 1) {
              violations.push({
                file,
                line,
                message: `this.${memberName}() options must define exactly one "path: urlPath" property`,
              });
            }
          }
        }
        const isStaticCall =
          !rootShadowed && ALLOWED_STATIC_MEMBER_CALLEES.has(normalized);
        const isInstanceCall = ALLOWED_INSTANCE_MEMBER_CALLEES.has(memberName);

        if (!isThisCall && !isStaticCall && !isInstanceCall) {
          if (memberName === "call" || memberName === "apply" || memberName === "bind") {
            violations.push({
              file,
              line,
              message: `indirect function invocation ".${memberName}()" is forbidden in generated code`,
            });
          } else {
            violations.push({
              file,
              line,
              message: `disallowed member call ".${memberName}()" on "${callee.getText(sf)}" in generated code`,
            });
          }
        } else if (normalized === "runtime.mapValues") {
          if (
            node.arguments.length !== 2 ||
            !isAllowedCallbackArg(node.arguments[1]!)
          ) {
            violations.push({
              file,
              line,
              message:
                "runtime.mapValues() must take 2 arguments with a top-level/imported converter or inline arrow callback",
            });
          }
        } else if (normalized === "JSON.stringify" || normalized === "Array.from") {
          if (node.arguments.length !== 1) {
            violations.push({
              file,
              line,
              message: `${normalized}() must take exactly 1 argument in generated code`,
            });
          }
        } else if (isInstanceCall && SINGLE_ARG_CALLBACK_METHODS.has(memberName)) {
          if (
            node.arguments.length !== 1 ||
            !isAllowedCallbackArg(node.arguments[0]!)
          ) {
            violations.push({
              file,
              line,
              message: `.${memberName}() must take 1 argument that is a top-level/imported converter or inline arrow callback`,
            });
          }
        } else if (isInstanceCall && memberName === "replace") {
          const arg2 = node.arguments[1] ? unwrapExpr(node.arguments[1]) : undefined;
          const isSafeReplaceArg =
            arg2 !== undefined &&
            (ts.isStringLiteral(arg2) ||
              ts.isNoSubstitutionTemplateLiteral(arg2) ||
              ts.isTemplateExpression(arg2) ||
              ts.isCallExpression(arg2));
          if (node.arguments.length !== 2 || !isSafeReplaceArg) {
            violations.push({
              file,
              line,
              message:
                ".replace() must take 2 arguments with a non-callback string or call replacement",
            });
          }
        }
      } else {
        violations.push({
          file,
          line,
          message: `dynamic or indirect call expression "${callee.getText(sf)}" is forbidden in generated code`,
        });
      }
    }

    // Structural NewExpression constructor allowlist.
    if (ts.isNewExpression(node) && !isInsideTypeNode(node)) {
      const ctor = node.expression;
      const isAllowedIdent =
        ts.isIdentifier(ctor) &&
        ALLOWED_NEW_CONSTRUCTORS.has(ctor.text) &&
        !scope.localBindings.has(ctor.text);
      const isAllowedRuntimeCtor =
        ts.isPropertyAccessExpression(ctor) &&
        ts.isIdentifier(ctor.expression) &&
        ctor.expression.text === "runtime" &&
        !scope.localBindings.has("runtime") &&
        !FORBIDDEN_MEMBER_NAMES.has(ctor.name.text);
      if (!isAllowedIdent && !isAllowedRuntimeCtor) {
        violations.push({
          file,
          line,
          message: `disallowed constructor invocation "new ${ctor.getText(sf)}"`,
        });
      }
    }

    // Meta-properties (`import.meta`, `new.target`) and regex literals are never emitted.
    if (ts.isMetaProperty(node)) {
      violations.push({
        file,
        line,
        message: `meta-property "${node.getText(sf)}" is forbidden in generated code`,
      });
    }
    if (ts.isRegularExpressionLiteral(node)) {
      violations.push({
        file,
        line,
        message: "regex literal is forbidden in generated code",
      });
    }

    // Prototype / Function-constructor gadget blocks (`.constructor`, `["constructor"]`, `__proto__`, `prototype`, reflection helpers).
    if (ts.isPropertyAccessExpression(node)) {
      if (FORBIDDEN_MEMBER_NAMES.has(node.name.text)) {
        violations.push({
          file,
          line,
          message: `forbidden member access ".${node.name.text}"`,
        });
      } else if (node.name.text === "prototype") {
        const isAllowedHasOwn =
          ts.isIdentifier(node.expression) &&
          node.expression.text === "Object" &&
          !scope.localBindings.has("Object") &&
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.expression === node &&
          node.parent.name.text === "hasOwnProperty" &&
          ts.isPropertyAccessExpression(node.parent.parent) &&
          node.parent.parent.expression === node.parent &&
          node.parent.parent.name.text === "call";
        if (!isAllowedHasOwn) {
          violations.push({
            file,
            line,
            message: 'forbidden member access ".prototype"',
          });
        }
      }
    }
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) ||
        ts.isStringLiteral(node.name) ||
        ts.isNoSubstitutionTemplateLiteral(node.name)) &&
      FORBIDDEN_MEMBER_NAMES.has(node.name.text) &&
      !(isModelFile && node.name.text === "basePath")
    ) {
      violations.push({
        file,
        line,
        message: `forbidden object property "${node.name.text}"`,
      });
    }
    if (ts.isBindingElement(node)) {
      if (
        ts.isIdentifier(node.name) &&
        (FORBIDDEN_MEMBER_NAMES.has(node.name.text) ||
          ALLOWED_MUTATION_ROOTS.has(node.name.text) ||
          node.name.text === "urlPath")
      ) {
        violations.push({
          file,
          line,
          message: `forbidden destructuring binding "${node.name.text}"`,
        });
      }
      if (
        node.propertyName &&
        (ts.isIdentifier(node.propertyName) || ts.isStringLiteral(node.propertyName)) &&
        FORBIDDEN_MEMBER_NAMES.has(node.propertyName.text)
      ) {
        violations.push({
          file,
          line,
          message: `forbidden destructuring property "${node.propertyName.text}"`,
        });
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      !isInsideTypeNode(node) &&
      ts.isIdentifier(node.name) &&
      ALLOWED_MUTATION_ROOTS.has(node.name.text)
    ) {
      const isConst =
        ts.isVariableDeclarationList(node.parent) &&
        (node.parent.flags & ts.NodeFlags.Const) !== 0;
      const unwrappedInit = node.initializer ? unwrapExpr(node.initializer) : undefined;
      const isFreshObjectLiteral =
        isConst &&
        unwrappedInit !== undefined &&
        ts.isObjectLiteralExpression(unwrappedInit) &&
        (!(node.name.text === "merged" || node.name.text === "mergedItem") ||
          isSpreadRecordInit(node.initializer));
      if (!isFreshObjectLiteral) {
        violations.push({
          file,
          line,
          message: `"${node.name.text}" must be a const initialized to a fresh object literal`,
        });
      }
    }
    if (
      ts.isFunctionDeclaration(node) &&
      node.name &&
      ALLOWED_MUTATION_ROOTS.has(node.name.text)
    ) {
      violations.push({
        file,
        line,
        message: `function declaration shadowing "${node.name.text}" is forbidden in generated code`,
      });
    }
    if (ts.isElementAccessExpression(node) && !isInsideTypeNode(node)) {
      let arg = node.argumentExpression;
      while (ts.isAsExpression(arg) || ts.isParenthesizedExpression(arg)) {
        arg = arg.expression;
      }
      if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
        const isAllowedModelBasePath =
          isModelFile &&
          arg.text === "basePath" &&
          ts.isIdentifier(node.expression) &&
          (node.expression.text === "value" ||
            node.expression.text === "json" ||
            node.expression.text === "result") &&
          !scope.localBindings.has("this");
        if (
          (FORBIDDEN_MEMBER_NAMES.has(arg.text) && !isAllowedModelBasePath) ||
          arg.text === "prototype"
        ) {
          violations.push({
            file,
            line,
            message: `forbidden element access "[${JSON.stringify(arg.text)}]"`,
          });
        }
      } else if (ts.isNumericLiteral(arg)) {
        // Numeric literal index (e.g. arr[0]) is safe.
      } else if (ts.isIdentifier(arg)) {
        const recvText = node.expression.getText(sf).replace(/\s+/g, "");
        const isSafeIndexAccess =
          arg.text === "index" &&
          recvText === "candidate.value" &&
          !scope.varBindings.has("index");
        const isSafeKeyAccess =
          arg.text === "key" &&
          scope.safeForKeyBinding &&
          ts.isIdentifier(node.expression) &&
          ((topLevelConstEnums.has(node.expression.text) &&
            !scope.localBindings.has(node.expression.text)) ||
            scope.safeMergeObjects.has(node.expression.text));
        if (!isSafeIndexAccess && !isSafeKeyAccess) {
          violations.push({
            file,
            line,
            message: `dynamic element access "${node.getText(sf)}" is forbidden in generated code`,
          });
        }
      } else {
        violations.push({
          file,
          line,
          message: `computed bracket expression ${node.argumentExpression.getText(sf)} is forbidden in generated code`,
        });
      }
    }

    // Track locally declared parameter/variable names in function scopes so a
    // legitimate model property or parameter never triggers a false positive,
    // while preventing local shadowing of callees or safe dynamic-index bindings.
    let nextScope = scope;
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const methods = new Set<string>();
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          methods.add(member.name.text);
        }
      }
      nextScope = {
        ...scope,
        currentClassMethods: methods,
      };
    } else if (
      ts.isFunctionLike(node) ||
      ts.isBlock(node) ||
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node)
    ) {
      const added = new Set(scope.localBindings);
      const addedVars = new Set(scope.varBindings);
      const addedTokens = new Set(scope.accessTokenBindings);
      const addedMergeObjs = new Set(scope.safeMergeObjects);
      let safeKey = scope.safeForKeyBinding;

      if (ts.isFunctionLike(node)) {
        for (const param of node.parameters) {
          if (param.dotDotDotToken) {
            violations.push({
              file,
              line: lineOf(sf, param.getStart(sf)),
              message: "rest parameter is forbidden in generated code",
            });
          }
          if (ts.isIdentifier(param.name)) {
            if (
              param.name.text === "urlPath" ||
              ALLOWED_MUTATION_ROOTS.has(param.name.text)
            ) {
              violations.push({
                file,
                line: lineOf(sf, param.getStart(sf)),
                message: `parameter shadowing of "${param.name.text}" is forbidden in generated code`,
              });
            }
            added.add(param.name.text);
            addedTokens.delete(param.name.text);
            addedMergeObjs.delete(param.name.text);
            if (param.name.text === "key") safeKey = false;
          }
        }
      }
      if (ts.isForInStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
        const isConst = (node.initializer.flags & ts.NodeFlags.Const) !== 0;
        const decl = node.initializer.declarations[0];
        const targetIdent = ts.isIdentifier(node.expression) ? node.expression.text : "";
        if (
          isConst &&
          node.initializer.declarations.length === 1 &&
          decl &&
          ts.isIdentifier(decl.name) &&
          decl.name.text === "key" &&
          topLevelConstEnums.has(targetIdent) &&
          !added.has(targetIdent)
        ) {
          added.add("key");
          safeKey = true;
        }
      }
      if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
        const isConst = (node.initializer.flags & ts.NodeFlags.Const) !== 0;
        const decl = node.initializer.declarations[0];
        const iterText = node.expression.getText(sf).replace(/\s+/g, "");
        if (
          isConst &&
          node.initializer.declarations.length === 1 &&
          decl &&
          ts.isArrayBindingPattern(decl.name) &&
          decl.name.elements.length >= 1 &&
          ts.isBindingElement(decl.name.elements[0]!) &&
          ts.isIdentifier(decl.name.elements[0]!.name) &&
          decl.name.elements[0]!.name.text === "key" &&
          iterText.startsWith("Object.entries(") &&
          !added.has("Object")
        ) {
          added.add("key");
          safeKey = true;
        }
      }
      if (ts.isBlock(node)) {
        for (const s of node.statements) {
          if (ts.isVariableStatement(s)) {
            const isConst = (s.declarationList.flags & ts.NodeFlags.Const) !== 0;
            for (const d of s.declarationList.declarations) {
              if (ts.isIdentifier(d.name)) {
                const varName = d.name.text;
                added.add(varName);
                addedVars.add(varName);
                if (varName === "key") safeKey = false;
                if (isConst && isAccessTokenInit(d.initializer)) {
                  addedTokens.add(varName);
                } else {
                  addedTokens.delete(varName);
                }
                if (
                  isConst &&
                  (varName === "merged" || varName === "mergedItem") &&
                  isSpreadRecordInit(d.initializer)
                ) {
                  addedMergeObjs.add(varName);
                } else {
                  addedMergeObjs.delete(varName);
                }
              }
            }
          } else if (ts.isFunctionDeclaration(s) && s.name) {
            added.add(s.name.text);
            addedVars.add(s.name.text);
            if (s.name.text === "key") safeKey = false;
          }
        }
      }
      nextScope = {
        localBindings: added,
        varBindings: addedVars,
        accessTokenBindings: addedTokens,
        safeMergeObjects: addedMergeObjs,
        safeForKeyBinding: safeKey,
        currentClassMethods: scope.currentClassMethods,
      };
    }

    if (
      ts.isIdentifier(node) &&
      FORBIDDEN_GLOBALS.has(node.text) &&
      isFreeValueIdentifier(node) &&
      !nextScope.localBindings.has(node.text)
    ) {
      violations.push({
        file,
        line,
        message: `forbidden global identifier reference "${node.text}"`,
      });
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "urlPath") {
      const init = node.initializer;
      if (
        !init ||
        (!ts.isNoSubstitutionTemplateLiteral(init) && !ts.isStringLiteral(init))
      ) {
        violations.push({
          file,
          line,
          message: "urlPath initializer must be a literal without template substitutions",
        });
      } else if (!init.text.startsWith("/") || init.text.startsWith("//") || init.text.startsWith("/\\")) {
        violations.push({
          file,
          line,
          message: `urlPath literal ${JSON.stringify(init.text)} must be a single-slash relative API path`,
        });
      }
    }

    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      !isInsideTypeNode(node)
    ) {
      checkUrlLiteral(node.text, file, line, violations);
    }

    ts.forEachChild(node, (child) => visit(child, nextScope));
  };

  visit(sf, {
    localBindings: new Set(),
    varBindings: new Set(),
    accessTokenBindings: new Set(),
    safeMergeObjects: new Set(),
    safeForKeyBinding: false,
    currentClassMethods: new Set(),
  });
  return violations;
}

function readRegularTsFile(fullPath: string, repoRoot: string): string {
  const rel = path.relative(repoRoot, fullPath).split(path.sep).join("/");
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(fullPath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOOP" || code === "EFTYPE" || code === "EISDIR") {
      throw new GeneratedCodeAuditError([
        {
          file: rel,
          line: 1,
          message: "generated file must be a regular file, not a symlink",
        },
      ]);
    }
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new GeneratedCodeAuditError([
        {
          file: rel,
          line: 1,
          message: "generated file must be a regular file, not a symlink",
        },
      ]);
    }
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function collectGeneratedTsFiles(treeDir: string, repoRoot: string): string[] {
  const results: string[] = [];
  const rootIndex = path.join(treeDir, "index.ts");
  if (fs.existsSync(rootIndex)) {
    results.push(rootIndex);
  }
  for (const sub of ["apis", "models"]) {
    const dir = path.join(treeDir, sub);
    if (!fs.existsSync(dir)) continue;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (!entry.name.endsWith(".ts")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink() || !entry.isFile()) {
        throw new GeneratedCodeAuditError([
          {
            file: path.relative(repoRoot, full),
            line: 1,
            message: "generated file must be a regular file, not a symlink",
          },
        ]);
      }
      results.push(full);
    }
  }
  return results;
}

export function auditGeneratedTrees(
  repoRoot: string,
  targets: readonly ("trading" | "market-data")[] = ["trading", "market-data"],
): { filesChecked: number } {
  const violations: AuditViolation[] = [];
  let filesChecked = 0;

  for (const target of targets) {
    const treeDir = path.join(repoRoot, "src", target);
    const files = collectGeneratedTsFiles(treeDir, repoRoot);
    for (const fullPath of files) {
      const rel = path.relative(repoRoot, fullPath).split(path.sep).join("/");
      const source = readRegularTsFile(fullPath, repoRoot);
      violations.push(...auditGeneratedSource(rel, source));
      filesChecked += 1;
    }
  }

  if (violations.length > 0) {
    throw new GeneratedCodeAuditError(violations);
  }
  return { filesChecked };
}
