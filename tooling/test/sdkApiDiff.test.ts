import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  compareGeneratedFileMaps,
  compareGeneratedTreesAgainstGit,
  formatAutoChangeset,
  formatSdkCompatReport,
} from "../src/sdkApiDiff.js";
import { parseCliArgs } from "../src/sdkApiDiffCli.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

describe("sdkApiDiff", () => {
  it("returns semver: none for JSDoc-only edits so doc updates never trigger patch releases", () => {
    const oldSrc = `/** Old doc */\nexport interface Account {\n  /** Old field doc */\n  id?: string;\n}\nexport function AccountFromJSON(json: any): Account { return { id: json['id'] }; }\n`;
    const newSrc = `/** Updated doc */\nexport interface Account {\n  /** Updated field doc */\n  id?: string;\n}\nexport function AccountFromJSON(json: any): Account { return { id: json['id'] }; }\n`;

    const res = compareGeneratedFileMaps(
      new Map([["src/trading/models/Account.ts", oldSrc]]),
      new Map([["src/trading/models/Account.ts", newSrc]]),
    );

    expect(res.breaking).toBe(false);
    expect(res.runtimeChanged).toBe(false);
    expect(res.semver).toBe("none");
    expect(formatAutoChangeset(res, ["trading"])).toBeNull();
  });

  it("returns semver: patch when runtime JS changes without changing public declarations", () => {
    const oldSrc = `export interface Account { id?: string; }\nexport function AccountFromJSON(json: any): Account { return { id: json['id'] }; }\n`;
    const newSrc = `export interface Account { id?: string; }\nexport function AccountFromJSON(json: any): Account { return { id: json['id'] == null ? undefined : json['id'] }; }\n`;

    const res = compareGeneratedFileMaps(
      new Map([["src/trading/models/Account.ts", oldSrc]]),
      new Map([["src/trading/models/Account.ts", newSrc]]),
    );

    expect(res.breaking).toBe(false);
    expect(res.runtimeChanged).toBe(true);
    expect(res.semver).toBe("patch");
    expect(formatAutoChangeset(res, ["trading"])).toContain('"@alpacahq/alpaca-trade-api": patch');
  });

  it("returns semver: minor for added optional properties, enum values, and new Api methods", () => {
    const oldApi = `import * as runtime from '../runtime';
export class OrdersApi extends runtime.BaseAPI {
  async getOrder(initOverrides?: RequestInit | runtime.InitOverrideFunction): Promise<void> {}
}
export const OrderSide = { Buy: 'buy' } as const;
export type OrderSide = typeof OrderSide[keyof typeof OrderSide];
export interface Order { id: string; }
`;
    const newApi = `import * as runtime from '../runtime';
export class OrdersApi extends runtime.BaseAPI {
  async getOrder(initOverrides?: RequestInit | runtime.InitOverrideFunction): Promise<void> {}
  async listOrders(initOverrides?: RequestInit | runtime.InitOverrideFunction): Promise<void> {}
}
export const OrderSide = { Buy: 'buy', Sell: 'sell' } as const;
export type OrderSide = typeof OrderSide[keyof typeof OrderSide];
export interface Order { id: string; expiresAt?: Date; }
`;

    const res = compareGeneratedFileMaps(
      new Map([["src/trading/apis/OrdersApi.ts", oldApi]]),
      new Map([["src/trading/apis/OrdersApi.ts", newApi]]),
    );

    expect(res.breaking).toBe(false);
    expect(res.semver).toBe("minor");
    expect(res.additiveChanges.length).toBe(3);
    const changeset = formatAutoChangeset(res, ["trading"]);
    expect(changeset).toContain('"@alpacahq/alpaca-trade-api": minor');
    expect(changeset).toContain(
      "Adopt upstream Trading OpenAPI updates (3 additive TypeScript API/model changes).",
    );
    expect(changeset).not.toContain("#");
  });

  it("detects 0 -> 1 parameter shift (moving initOverrides) as breaking major", () => {
    const oldApi = `import * as runtime from '../runtime';
export class ClockApi extends runtime.BaseAPI {
  async clock(initOverrides?: RequestInit | runtime.InitOverrideFunction): Promise<void> {}
}`;
    const newApi = `import * as runtime from '../runtime';
export class ClockApi extends runtime.BaseAPI {
  async clock(requestParameters: ClockRequest = {}, initOverrides?: RequestInit | runtime.InitOverrideFunction): Promise<void> {}
}`;

    const res = compareGeneratedFileMaps(
      new Map([["src/trading/apis/ClockApi.ts", oldApi]]),
      new Map([["src/trading/apis/ClockApi.ts", newApi]]),
    );

    expect(res.breaking).toBe(true);
    expect(res.semver).toBe("major");
    expect(formatAutoChangeset(res, ["trading"])).toBeNull();
    expect(formatSdkCompatReport(res)).toContain("[BREAKING method]");
  });

  it("detects removed properties, newly required properties, enum removals, and deleted files as breaking", () => {
    const oldModel = `export const Side = { Buy: 'buy', Sell: 'sell' } as const;
export interface Order { id: string; symbol?: string; legacy?: string; }`;
    const newModel = `export const Side = { Buy: 'buy' } as const;
export interface Order { id: string; symbol: string; }`;

    const res = compareGeneratedFileMaps(
      new Map([
        ["src/trading/models/Order.ts", oldModel],
        ["src/trading/models/Deleted.ts", "export interface Deleted { a?: string; }"],
      ]),
      new Map([["src/trading/models/Order.ts", newModel]]),
    );

    expect(res.breaking).toBe(true);
    expect(res.semver).toBe("major");
    expect(res.breakingChanges.some((c) => c.symbol.includes("Side.Sell"))).toBe(true);
    expect(res.breakingChanges.some((c) => c.symbol.includes("Order.legacy"))).toBe(true);
    expect(res.breakingChanges.some((c) => c.symbol.includes("Order.symbol"))).toBe(true);
    expect(res.breakingChanges.some((c) => c.symbol.includes("Deleted"))).toBe(true);
  });

  it("treats top-level union member reordering as non-breaking and non-additive", () => {
    const oldSrc = `export type OrderSide = 'buy' | 'sell';\nexport interface Order { side: 'buy' | 'sell'; }\n`;
    const newSrc = `export type OrderSide = 'sell' | 'buy';\nexport interface Order { side: 'sell' | 'buy'; }\n`;

    const res = compareGeneratedFileMaps(
      new Map([["src/trading/models/Order.ts", oldSrc]]),
      new Map([["src/trading/models/Order.ts", newSrc]]),
    );

    expect(res.breaking).toBe(false);
    expect(res.additiveChanges).toEqual([]);
    expect(res.semver).toBe("none");
  });

  it("tracks interface extends heritage conservatively", () => {
    const withPassthrough = `export interface Account extends Record<string, unknown> { id: string; }\n`;
    const withoutPassthrough = `export interface Account { id: string; }\n`;
    const withOtherBase = `export interface Account extends BaseAccount { id: string; }\n`;

    // Removing extends Record<string, unknown> is breaking.
    const removedRes = compareGeneratedFileMaps(
      new Map([["src/trading/models/Account.ts", withPassthrough]]),
      new Map([["src/trading/models/Account.ts", withoutPassthrough]]),
    );
    expect(removedRes.breaking).toBe(true);
    expect(removedRes.semver).toBe("major");
    expect(removedRes.breakingChanges[0]?.detail).toContain("removed extends Record<string, unknown>");

    // Adding extends Record<string, unknown> is additive (index-signature passthrough).
    const addedPassthroughRes = compareGeneratedFileMaps(
      new Map([["src/trading/models/Account.ts", withoutPassthrough]]),
      new Map([["src/trading/models/Account.ts", withPassthrough]]),
    );
    expect(addedPassthroughRes.breaking).toBe(false);
    expect(addedPassthroughRes.semver).toBe("minor");

    // Adding any other base interface is conservatively breaking (may inherit required fields).
    const addedBaseRes = compareGeneratedFileMaps(
      new Map([["src/trading/models/Account.ts", withoutPassthrough]]),
      new Map([["src/trading/models/Account.ts", withOtherBase]]),
    );
    expect(addedBaseRes.breaking).toBe(true);
    expect(addedBaseRes.semver).toBe("major");
    expect(addedBaseRes.breakingChanges[0]?.detail).toContain("added extends BaseAccount");
  });

  it("fails closed on invalid git baseRef and reports zero changed files against HEAD on clean trees", () => {
    expect(() =>
      compareGeneratedTreesAgainstGit(REPO_ROOT, "refs/heads/definitely-does-not-exist-9f8e7d"),
    ).toThrow(/Unable to resolve git base ref/);

    const cleanDiff = compareGeneratedTreesAgainstGit(REPO_ROOT, "HEAD");
    expect(cleanDiff.changedFiles).toEqual([]);
    expect(cleanDiff.breaking).toBe(false);
    expect(cleanDiff.semver).toBe("none");
  });

  it("resolves sdkApiDiffCli --report-dir consistently relative to repoRoot", () => {
    const defaults = parseCliArgs([], REPO_ROOT);
    expect(defaults.reportDir).toBe(path.join(REPO_ROOT, ".work", "adopt"));

    const spaceArg = parseCliArgs(["--report-dir", ".work/custom"], REPO_ROOT);
    expect(spaceArg.reportDir).toBe(path.join(REPO_ROOT, ".work", "custom"));

    const eqArg = parseCliArgs(["--report-dir=.work/eq", "--base-ref=origin/master"], REPO_ROOT);
    expect(eqArg.reportDir).toBe(path.join(REPO_ROOT, ".work", "eq"));
    expect(eqArg.baseRef).toBe("origin/master");
  });

  it("enforces covariant vs contravariant union widening based on actual Api signatures", () => {
    const ordersApi = `import * as runtime from '../runtime';
import type { CreateOrderRequest, Order, TokenizationRequest } from '../models/index';
export interface PostOrderRequest { createOrderRequest: CreateOrderRequest; }
export class OrdersApi extends runtime.BaseAPI {
  async postOrder(requestParameters: PostOrderRequest): Promise<Order> { return {} as Order; }
  async getTokenizationRequest(): Promise<TokenizationRequest> { return {} as TokenizationRequest; }
}`;

    // 1. Response model (Order) widening string -> string | number is breaking (covariant output).
    const orderBreaking = compareGeneratedFileMaps(
      new Map([
        ["src/trading/apis/OrdersApi.ts", ordersApi],
        ["src/trading/models/Order.ts", "export interface Order { qty: string; }\n"],
      ]),
      new Map([
        ["src/trading/apis/OrdersApi.ts", ordersApi],
        ["src/trading/models/Order.ts", "export interface Order { qty: string | number; }\n"],
      ]),
    );
    expect(orderBreaking.breaking).toBe(true);
    expect(orderBreaking.semver).toBe("major");

    // 2. Model named *Request that is returned by an Api (TokenizationRequest) is treated as covariant output.
    const tokBreaking = compareGeneratedFileMaps(
      new Map([
        ["src/trading/apis/OrdersApi.ts", ordersApi],
        ["src/trading/models/TokenizationRequest.ts", "export interface TokenizationRequest { id: string; }\n"],
      ]),
      new Map([
        ["src/trading/apis/OrdersApi.ts", ordersApi],
        ["src/trading/models/TokenizationRequest.ts", "export interface TokenizationRequest { id?: string; }\n"],
      ]),
    );
    expect(tokBreaking.breaking).toBe(true);
    expect(tokBreaking.semver).toBe("major");

    // 3. True request-only input model (CreateOrderRequest) widening string -> string | number is additive (contravariant input).
    const reqWidening = compareGeneratedFileMaps(
      new Map([
        ["src/trading/apis/OrdersApi.ts", ordersApi],
        ["src/trading/models/CreateOrderRequest.ts", "export interface CreateOrderRequest { qty: string; }\n"],
      ]),
      new Map([
        ["src/trading/apis/OrdersApi.ts", ordersApi],
        ["src/trading/models/CreateOrderRequest.ts", "export interface CreateOrderRequest { qty: string | number; }\n"],
      ]),
    );
    expect(reqWidening.breaking).toBe(false);
    expect(reqWidening.semver).toBe("minor");

    // 4. Multi-member oneOf type alias widening is additive, while scalar -> union type alias change is breaking.
    const oneOfWidening = compareGeneratedFileMaps(
      new Map([["src/trading/models/Event.ts", "export type Event = A | B;\n"]]),
      new Map([["src/trading/models/Event.ts", "export type Event = A | B | C;\n"]]),
    );
    expect(oneOfWidening.breaking).toBe(false);
    expect(oneOfWidening.semver).toBe("minor");

    const scalarToUnion = compareGeneratedFileMaps(
      new Map([["src/trading/models/Price.ts", "export type Price = string;\n"]]),
      new Map([["src/trading/models/Price.ts", "export type Price = string | number;\n"]]),
    );
    expect(scalarToUnion.breaking).toBe(true);
    expect(scalarToUnion.semver).toBe("major");
  });
});
