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

const FORBIDDEN_MEMBER_NAMES: ReadonlySet<string> = new Set([
  "constructor",
  "__proto__",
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

  // 3. Deep AST walk for dynamic imports, forbidden globals, urlPath, and URL literals.
  const visit = (node: ts.Node, localBindings: ReadonlySet<string>): void => {
    const line = lineOf(sf, node.getStart(sf));

    // Dynamic `import(...)`
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      violations.push({
        file,
        line,
        message: "dynamic import() is forbidden in generated code",
      });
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

    // Prototype / Function-constructor gadget blocks (`.constructor`, `["constructor"]`, `__proto__`).
    if (ts.isPropertyAccessExpression(node) && FORBIDDEN_MEMBER_NAMES.has(node.name.text)) {
      violations.push({
        file,
        line,
        message: `forbidden member access ".${node.name.text}"`,
      });
    }
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) ||
        ts.isStringLiteral(node.name) ||
        ts.isNoSubstitutionTemplateLiteral(node.name)) &&
      FORBIDDEN_MEMBER_NAMES.has(node.name.text)
    ) {
      violations.push({
        file,
        line,
        message: `forbidden object property "${node.name.text}"`,
      });
    }
    if (ts.isBindingElement(node)) {
      if (ts.isIdentifier(node.name) && FORBIDDEN_MEMBER_NAMES.has(node.name.text)) {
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
    if (ts.isElementAccessExpression(node) && !isInsideTypeNode(node)) {
      let arg = node.argumentExpression;
      while (ts.isAsExpression(arg) || ts.isParenthesizedExpression(arg)) {
        arg = arg.expression;
      }
      if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
        if (FORBIDDEN_MEMBER_NAMES.has(arg.text)) {
          violations.push({
            file,
            line,
            message: `forbidden element access "[${JSON.stringify(arg.text)}]"`,
          });
        }
      } else if (!ts.isNumericLiteral(arg) && !ts.isIdentifier(arg)) {
        violations.push({
          file,
          line,
          message: `computed bracket expression ${node.argumentExpression.getText(sf)} is forbidden in generated code`,
        });
      }
    }

    // Track locally declared parameter/variable names in function scopes so a
    // legitimate model property or parameter never triggers a false positive,
    // while still checking free global references.
    let nextBindings = localBindings;
    if (
      ts.isFunctionLike(node) ||
      ts.isBlock(node) ||
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node)
    ) {
      const added = new Set(localBindings);
      if (ts.isFunctionLike(node)) {
        for (const param of node.parameters) {
          if (ts.isIdentifier(param.name)) added.add(param.name.text);
        }
      }
      if (ts.isBlock(node)) {
        for (const s of node.statements) {
          if (ts.isVariableStatement(s)) {
            for (const d of s.declarationList.declarations) {
              if (ts.isIdentifier(d.name)) added.add(d.name.text);
            }
          } else if (ts.isFunctionDeclaration(s) && s.name) {
            added.add(s.name.text);
          }
        }
      }
      nextBindings = added;
    }

    if (
      ts.isIdentifier(node) &&
      FORBIDDEN_GLOBALS.has(node.text) &&
      isFreeValueIdentifier(node) &&
      !nextBindings.has(node.text)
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

    ts.forEachChild(node, (child) => visit(child, nextBindings));
  };

  visit(sf, new Set());
  return violations;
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
    const entries = fs.readdirSync(dir).sort();
    for (const entry of entries) {
      if (!entry.endsWith(".ts")) continue;
      const full = path.join(dir, entry);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink() || !stat.isFile()) {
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
      const source = fs.readFileSync(fullPath, "utf8");
      violations.push(...auditGeneratedSource(rel, source));
      filesChecked += 1;
    }
  }

  if (violations.length > 0) {
    throw new GeneratedCodeAuditError(violations);
  }
  return { filesChecked };
}
