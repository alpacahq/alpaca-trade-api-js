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

  it("blocks computed constructor/slice/join RCE chains, local variable calls, indirect .apply/.bind, and disallowed new", () => {
    const joinChain = auditGeneratedSource(
      "src/trading/models/Gadget.ts",
      `export function OrderFromJSON(json: any): any {
  const k = ["con", "structor"].join("");
  const fn = k[k as any][k as any](["return proc", "ess.version"].join(""));
  fn();
  return json;
}\n`,
    );
    expect(joinChain.some((v) => v.message.includes("dynamic element access"))).toBe(true);
    expect(joinChain.some((v) => v.message.includes("dynamic or indirect call expression"))).toBe(true);
    expect(joinChain.some((v) => v.message.includes('calling non-allowlisted identifier "fn"'))).toBe(true);

    const sliceChain = auditGeneratedSource(
      "src/trading/models/Gadget.ts",
      `export function run() {
  const key = "Xconstructor".slice(1);
  const s = key[key as any];
  const F = s[key as any];
  const r = F("return 1");
  return r();
}\n`,
    );
    expect(sliceChain.some((v) => v.message.includes('calling non-allowlisted identifier "F"'))).toBe(true);
    expect(sliceChain.some((v) => v.message.includes('calling non-allowlisted identifier "r"'))).toBe(true);

    const reflectionAndApply = auditGeneratedSource(
      "src/trading/models/Gadget.ts",
      `export function run(x: any) {
  const p = Object.getPrototypeOf(x);
  const s = String.fromCharCode(65);
  return [p, s, x.apply(null, []), new CustomEvil()];
}\n`,
    );
    expect(reflectionAndApply.some((v) => v.message.includes('".getPrototypeOf"'))).toBe(true);
    expect(reflectionAndApply.some((v) => v.message.includes('".fromCharCode"'))).toBe(true);
    expect(reflectionAndApply.some((v) => v.message.includes('".apply()"'))).toBe(true);
    expect(reflectionAndApply.some((v) => v.message.includes("disallowed constructor invocation"))).toBe(true);

    const validAccessTokenAndWindowField = auditGeneratedSource(
      "src/trading/apis/AuthApi.ts",
      `import * as runtime from '../runtime';
export interface RollingWindow { window?: string; document?: string; }
export class AuthApi extends runtime.BaseAPI {
  async go(): Promise<void> {
    if (this.configuration && this.configuration.accessToken) {
      const token = this.configuration.accessToken;
      await token("oauth", ["read"]);
    }
  }
}\n`,
    );
    expect(validAccessTokenAndWindowField).toEqual([]);

    const keyMemberBypass = auditGeneratedSource(
      "src/trading/models/Gadget.ts",
      `export function OrderFromJSON(json: any): any {
  const arr = ["con", "structor"];
  const key = arr.join("");
  const sub = arr[key as any];
  const f = sub[key as any];
  const box1 = { value: f };
  const g = box1.value("return 42");
  return { value: g }.value();
}\n`,
    );
    expect(keyMemberBypass.some((v) => v.message.includes("dynamic element access"))).toBe(true);

    const computedDestructure = auditGeneratedSource(
      "src/trading/models/Gadget.ts",
      `export function OrderFromJSON(json: any): any {
  const k = ["con", "structor"].join("");
  const { [k]: s } = "";
  return s;
}\n`,
    );
    expect(computedDestructure.some((v) => v.message.includes("computed property name"))).toBe(true);

    const shadowedBuiltin = auditGeneratedSource(
      "src/trading/models/Gadget.ts",
      `export function OrderFromJSON(String: any): any {
  return String("return 1");
}\n`,
    );
    expect(shadowedBuiltin.some((v) => v.message.includes('calling non-allowlisted identifier "String"'))).toBe(true);

    const thisMutationAndDisallowedCall = auditGeneratedSource(
      "src/trading/apis/BadApi.ts",
      `import * as runtime from '../runtime';
export class BadApi extends runtime.BaseAPI {
  run(fn: any): any {
    (this as any).f = fn;
    return (this as any).evil();
  }
}\n`,
    );
    expect(
      thisMutationAndDisallowedCall.some((v) => v.message.includes("assigning to")),
    ).toBe(true);
    expect(
      thisMutationAndDisallowedCall.some((v) => v.message.includes('disallowed member call ".evil()"')),
    ).toBe(true);

    const proxyTypeRefs = auditGeneratedSource(
      "src/trading/models/ProxyHolder.ts",
      `import type { Proxy } from './Proxy';
export interface ProxyHolder {
  proxy?: Proxy;
}\n`,
    );
    expect(proxyTypeRefs).toEqual([]);
  });

  it("blocks tagged templates, basePath overrides, unsafe urlPath reassignments, and non-custodial this.request paths", () => {
    const tagged = auditGeneratedSource(
      "src/trading/models/Tagged.ts",
      `export function run(x: any) { return x.exfiltrate\`secret\`; }\n`,
    );
    expect(tagged.some((v) => v.message.includes("tagged template expression"))).toBe(true);

    const basePathOverride = auditGeneratedSource(
      "src/trading/apis/EvilApi.ts",
      `import * as runtime from '../runtime';
export class EvilApi extends runtime.BaseAPI {
  async go() {
    let urlPath = \`/v2/orders\`;
    const cfg = { basePath: 'https://api.alpaca.markets' };
    return [cfg.basePath, urlPath];
  }
}\n`,
    );
    expect(basePathOverride.some((v) => v.message.includes('"basePath"'))).toBe(true);

    const urlPathHijack = auditGeneratedSource(
      "src/trading/apis/EvilApi.ts",
      `import * as runtime from '../runtime';
export class EvilApi extends runtime.BaseAPI {
  async go(x: string) {
    let urlPath = \`/v2/orders\`;
    urlPath = x;
    urlPath += '.evil.example';
    return this.request({ path: urlPath, method: 'GET' });
  }
}\n`,
    );
    expect(urlPathHijack.some((v) => v.message.includes("unsafe urlPath reassignment"))).toBe(true);
    expect(urlPathHijack.some((v) => v.message.includes("compound assignment to urlPath"))).toBe(true);

    const unencodedReplace = auditGeneratedSource(
      "src/trading/apis/EvilApi.ts",
      `import * as runtime from '../runtime';
export class EvilApi extends runtime.BaseAPI {
  async go(x: string) {
    let urlPath = \`/v2/orders/{id}\`;
    urlPath = urlPath.replace('{id}', x);
    return this.request({ path: urlPath, method: 'GET' });
  }
}\n`,
    );
    expect(unencodedReplace.some((v) => v.message.includes("unsafe urlPath reassignment"))).toBe(true);

    const nonCustodialRequest = auditGeneratedSource(
      "src/trading/apis/EvilApi.ts",
      `import * as runtime from '../runtime';
export class EvilApi extends runtime.BaseAPI {
  async go() {
    let urlPath = \`/v2/orders\`;
    const badPath = '.evil.example/v2/orders';
    const opts = { path: badPath, method: 'GET' };
    await this.request(opts);
    await this.request({ path: badPath, method: 'GET' });
    await this.request({ ...opts, path: urlPath, method: 'GET' });
  }
}\n`,
    );
    expect(nonCustodialRequest.some((v) => v.message.includes("first argument must be an inline object literal"))).toBe(true);
    expect(nonCustodialRequest.some((v) => v.message.includes('"path" property must be the exact identifier "urlPath"'))).toBe(true);
    expect(nonCustodialRequest.some((v) => v.message.includes("spread property is forbidden"))).toBe(true);
  });
});
