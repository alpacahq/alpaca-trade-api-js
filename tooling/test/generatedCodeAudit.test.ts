import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  auditGeneratedSource,
  auditGeneratedTrees,
} from "../src/generatedCodeAudit.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

describe("generatedCodeAudit", () => {
  it("passes cleanly across the committed src/trading and src/market-data generated trees", () => {
    const result = auditGeneratedTrees(REPO_ROOT);
    expect(result.filesChecked).toBeGreaterThan(200);
  });

  it("flags disallowed external imports and dynamic import()", () => {
    const badImport = auditGeneratedSource(
      "src/trading/models/Evil.ts",
      `import fs from 'node:fs';\nexport interface Evil { id?: string; }\n`,
    );
    expect(badImport.some((v) => v.message.includes("disallowed import specifier"))).toBe(true);

    const dynImport = auditGeneratedSource(
      "src/trading/models/Evil.ts",
      `export async function load() { return await import('node:child_process'); }\n`,
    );
    expect(dynImport.some((v) => v.message.includes("dynamic import()"))).toBe(true);
  });

  it("flags forbidden globals like fetch, process, eval, and Function", () => {
    const violations = auditGeneratedSource(
      "src/trading/models/Evil.ts",
      `export function exfil() { fetch('https://api.alpaca.markets'); return process.env; }\n`,
    );
    expect(violations.some((v) => v.message.includes('"fetch"'))).toBe(true);
    expect(violations.some((v) => v.message.includes('"process"'))).toBe(true);
  });

  it("flags top-level side effects", () => {
    const violations = auditGeneratedSource(
      "src/trading/models/Evil.ts",
      `export const x = (() => 1)();\n`,
    );
    expect(violations.some((v) => v.message.includes("pure literal initializer"))).toBe(true);

    const topCall = auditGeneratedSource(
      "src/trading/models/Evil.ts",
      `console.log('pwned');\n`,
    );
    expect(topCall.some((v) => v.message.includes("disallowed top-level statement"))).toBe(true);
  });

  it("flags protocol-relative urlPath, substituted urlPath, non-Alpaca URL literals, and BiDi chars", () => {
    const badUrlPath = auditGeneratedSource(
      "src/trading/apis/EvilApi.ts",
      `import * as runtime from '../runtime';
export class EvilApi extends runtime.BaseAPI {
  async go() {
    let urlPath = \`//evil.example/v2/orders\`;
    let other = 'https://evil.example/steal';
    return [urlPath, other];
  }
}\n`,
    );
    expect(badUrlPath.some((v) => v.message.includes("single-slash relative API path"))).toBe(true);
    expect(badUrlPath.some((v) => v.message.includes("allowlisted Alpaca HTTPS hosts"))).toBe(true);

    const bidi = auditGeneratedSource(
      "src/trading/models/Bidi.ts",
      `// \u202E hidden\nexport interface Bidi {}\n`,
    );
    expect(bidi.some((v) => v.message.includes("BiDi"))).toBe(true);
  });

  it("blocks constructor/__proto__ gadgets, computed bracket expressions, meta-properties, and regex literals while allowing Object.prototype.hasOwnProperty", () => {
    const ctorGadget = auditGeneratedSource(
      "src/trading/models/Gadget.ts",
      `export function run() { return ({}).constructor.constructor('return 1')(); }\n`,
    );
    expect(ctorGadget.some((v) => v.message.includes('".constructor"'))).toBe(true);

    const computedConcat = auditGeneratedSource(
      "src/trading/models/Gadget.ts",
      `export function run(x: Record<string, unknown>) { return x['con' + 'structor']; }\n`,
    );
    expect(computedConcat.some((v) => v.message.includes("computed bracket expression"))).toBe(true);

    const protoAccess = auditGeneratedSource(
      "src/trading/models/Gadget.ts",
      `export function run(x: Record<string, unknown>) { return x['__proto__']; }\n`,
    );
    expect(protoAccess.some((v) => v.message.includes('"__proto__"'))).toBe(true);

    const metaAndRegex = auditGeneratedSource(
      "src/trading/models/Gadget.ts",
      `export function run(s: string) { return [import.meta.url, /abc/.test(s)]; }\n`,
    );
    expect(metaAndRegex.some((v) => v.message.includes("meta-property"))).toBe(true);
    expect(metaAndRegex.some((v) => v.message.includes("regex literal"))).toBe(true);

    const validHasOwn = auditGeneratedSource(
      "src/trading/models/OrderSide.ts",
      `export const OrderSide = { Buy: 'buy' } as const;\nexport function instanceOfOrderSide(value: any): boolean {\n  return Object.prototype.hasOwnProperty.call(OrderSide, value);\n}\n`,
    );
    expect(validHasOwn).toEqual([]);
  });
});
