import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  collectHandWrittenCovariantModels,
  compareGeneratedFileMaps,
  compareGeneratedTreesAgainstGit,
  formatAutoChangeset,
  formatSdkCompatReport,
} from "../src/sdkApiDiff.js";
import { parseCliArgs } from "../src/sdkApiDiffCli.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trim();
}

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
    expect(changeset).toContain("- OrdersApi.listOrders: method added");
    expect(changeset).toContain("- OrderSide.Sell: enum value 'sell' added");
    expect(changeset).toContain("- Order.expiresAt: optional property added Date");
    expect(changeset).not.toContain("#");
  });

  it("classifies method parameter relaxations as minor and HTTP verb or URL path changes as breaking major", () => {
    const oldParamApi = `import * as runtime from '../runtime';
export class FooApi extends runtime.BaseAPI {
  async getFoo(id: string): Promise<void> {}
}`;
    const relaxedParamApi = `import * as runtime from '../runtime';
export class FooApi extends runtime.BaseAPI {
  async getFoo(id?: string | number): Promise<void> {}
}`;
    const relaxedRes = compareGeneratedFileMaps(
      new Map([["src/trading/apis/FooApi.ts", oldParamApi]]),
      new Map([["src/trading/apis/FooApi.ts", relaxedParamApi]]),
    );
    expect(relaxedRes.breaking).toBe(false);
    expect(relaxedRes.semver).toBe("minor");
    expect(relaxedRes.additiveChanges.length).toBe(2);
    expect(formatAutoChangeset(relaxedRes, ["trading"])).toContain(
      '"@alpacahq/alpaca-trade-api": minor',
    );

    const oldWireApi = `import * as runtime from '../runtime';
export class OrdersApi extends runtime.BaseAPI {
  async getOrderRaw(): Promise<runtime.ApiResponse<void>> {
    let urlPath = \`/v2/orders\`;
    const response = await this.request({ path: urlPath, method: 'GET' });
    return new runtime.VoidApiResponse(response);
  }
}`;
    const changedMethodWireApi = `import * as runtime from '../runtime';
export class OrdersApi extends runtime.BaseAPI {
  async getOrderRaw(): Promise<runtime.ApiResponse<void>> {
    let urlPath = \`/v2/orders\`;
    const response = await this.request({ path: urlPath, method: 'POST' });
    return new runtime.VoidApiResponse(response);
  }
}`;
    const changedPathWireApi = `import * as runtime from '../runtime';
export class OrdersApi extends runtime.BaseAPI {
  async getOrderRaw(): Promise<runtime.ApiResponse<void>> {
    let urlPath = \`/v3/orders\`;
    const response = await this.request({ path: urlPath, method: 'GET' });
    return new runtime.VoidApiResponse(response);
  }
}`;

    const verbBreak = compareGeneratedFileMaps(
      new Map([["src/trading/apis/OrdersApi.ts", oldWireApi]]),
      new Map([["src/trading/apis/OrdersApi.ts", changedMethodWireApi]]),
    );
    expect(verbBreak.breaking).toBe(true);
    expect(verbBreak.semver).toBe("major");
    expect(verbBreak.breakingChanges[0]?.detail).toContain("HTTP method changed from GET to POST");

    const pathBreak = compareGeneratedFileMaps(
      new Map([["src/trading/apis/OrdersApi.ts", oldWireApi]]),
      new Map([["src/trading/apis/OrdersApi.ts", changedPathWireApi]]),
    );
    expect(pathBreak.breaking).toBe(true);
    expect(pathBreak.semver).toBe("major");
    expect(pathBreak.breakingChanges[0]?.detail).toContain("URL path changed from /v2/orders to /v3/orders");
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

  it("fails closed on invalid git baseRef and compares clean and modified trees in an isolated git fixture", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-api-diff-git-"));
    tempDirs.push(tmpRoot);
    const tmpRepo = path.join(tmpRoot, "work");
    const tmpGitDir = path.join(tmpRoot, "work-git");
    fs.mkdirSync(tmpRepo, { recursive: true });

    git(tmpRepo, [
      "init",
      "--template=",
      "--initial-branch=master",
      `--separate-git-dir=${tmpGitDir}`,
    ]);
    git(tmpRepo, ["config", "user.name", "Test User"]);
    git(tmpRepo, ["config", "user.email", "test@example.com"]);

    const modelPath = path.join(tmpRepo, "src", "trading", "models", "Account.ts");
    fs.mkdirSync(path.dirname(modelPath), { recursive: true });
    fs.writeFileSync(modelPath, "export interface Account { id: string; }\n", "utf8");
    git(tmpRepo, ["add", "-A"]);
    git(tmpRepo, ["commit", "-m", "initial"]);

    expect(() =>
      compareGeneratedTreesAgainstGit(tmpRepo, "refs/heads/definitely-does-not-exist-9f8e7d"),
    ).toThrow(/Unable to resolve git base ref/);

    const cleanDiff = compareGeneratedTreesAgainstGit(tmpRepo, "HEAD");
    expect(cleanDiff.changedFiles).toEqual([]);
    expect(cleanDiff.breaking).toBe(false);
    expect(cleanDiff.semver).toBe("none");

    fs.writeFileSync(modelPath, "export interface Account { id: string; status?: string; }\n", "utf8");
    const dirtyDiff = compareGeneratedTreesAgainstGit(tmpRepo, "HEAD");
    expect(dirtyDiff.changedFiles).toEqual(["src/trading/models/Account.ts"]);
    expect(dirtyDiff.breaking).toBe(false);
    expect(dirtyDiff.semver).toBe("minor");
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

    // 4. Response/standalone oneOf type alias widening is breaking (covariant),
    //    while contravariant request-only oneOf type alias widening is additive,
    //    and scalar -> union type alias change is always breaking.
    const oneOfWidening = compareGeneratedFileMaps(
      new Map([["src/trading/models/Event.ts", "export type Event = A | B;\n"]]),
      new Map([["src/trading/models/Event.ts", "export type Event = A | B | C;\n"]]),
    );
    expect(oneOfWidening.breaking).toBe(true);
    expect(oneOfWidening.semver).toBe("major");

    const reqOneOfApi = `
export class SubmitApi {
  async submit(req: SubmitReq): Promise<void> {}
}
export interface SubmitReq { payload: EventInput; }
`;
    const reqOneOfWidening = compareGeneratedFileMaps(
      new Map([
        ["src/trading/apis/SubmitApi.ts", reqOneOfApi],
        ["src/trading/models/EventInput.ts", "export type EventInput = A | B;\n"],
      ]),
      new Map([
        ["src/trading/apis/SubmitApi.ts", reqOneOfApi],
        ["src/trading/models/EventInput.ts", "export type EventInput = A | B | C;\n"],
      ]),
    );
    expect(reqOneOfWidening.breaking).toBe(false);
    expect(reqOneOfWidening.semver).toBe("minor");

    // 5. Model that was request-only in oldFiles but becomes returned in newFiles is covariant (breaking).
    const newlyReturnedModel = compareGeneratedFileMaps(
      new Map([
        ["src/trading/apis/OrdersApi.ts", ordersApi],
        ["src/trading/models/CreateOrderRequest.ts", "export interface CreateOrderRequest { qty: string; }\n"],
      ]),
      new Map([
        [
          "src/trading/apis/OrdersApi.ts",
          `${ordersApi}\nexport class EchoApi { async echo(): Promise<CreateOrderRequest> { return {} as any; } }\n`,
        ],
        [
          "src/trading/models/CreateOrderRequest.ts",
          "export interface CreateOrderRequest { qty: string | number; }\n",
        ],
      ]),
    );
    expect(newlyReturnedModel.breaking).toBe(true);
    expect(newlyReturnedModel.semver).toBe("major");

    const scalarToUnion = compareGeneratedFileMaps(
      new Map([["src/trading/models/Price.ts", "export type Price = string;\n"]]),
      new Map([["src/trading/models/Price.ts", "export type Price = string | number;\n"]]),
    );
    expect(scalarToUnion.breaking).toBe(true);
    expect(scalarToUnion.semver).toBe("major");
  });

  it("flags newly added runtime RequiredError checks as breaking even when signatures are unchanged", () => {
    const oldApi = `
export class OrdersApi {
  async listOrders(req: any): Promise<void> {
    let urlPath = \`/v2/orders\`;
    await this.request({ path: urlPath, method: 'GET' });
  }
}
`;
    const newApi = `
export class OrdersApi {
  async listOrders(req: any): Promise<void> {
    if (req['status'] == null) {
      throw new runtime.RequiredError('status', 'Required parameter "status" was null or undefined.');
    }
    let urlPath = \`/v2/orders\`;
    await this.request({ path: urlPath, method: 'GET' });
  }
}
`;
    const diff = compareGeneratedFileMaps(
      new Map([["src/trading/apis/OrdersApi.ts", oldApi]]),
      new Map([["src/trading/apis/OrdersApi.ts", newApi]]),
    );
    expect(diff.breaking).toBe(true);
    expect(diff.semver).toBe("major");
    expect(
      diff.breakingChanges.some((c) => c.detail.includes("runtime required parameter check added")),
    ).toBe(true);
  });

  it("classifies readonly property modifier transitions accurately", () => {
    const mutableToReadonly = compareGeneratedFileMaps(
      new Map([["src/trading/models/Account.ts", "export interface Account { id: string; }\n"]]),
      new Map([
        ["src/trading/models/Account.ts", "export interface Account { readonly id: string; }\n"],
      ]),
    );
    expect(mutableToReadonly.breaking).toBe(true);
    expect(mutableToReadonly.semver).toBe("major");
    expect(mutableToReadonly.breakingChanges[0]?.detail).toContain("mutable to readonly");

    const readonlyToMutable = compareGeneratedFileMaps(
      new Map([
        ["src/trading/models/Account.ts", "export interface Account { readonly id: string; }\n"],
      ]),
      new Map([["src/trading/models/Account.ts", "export interface Account { id: string; }\n"]]),
    );
    expect(readonlyToMutable.breaking).toBe(false);
    expect(readonlyToMutable.semver).toBe("minor");
    expect(readonlyToMutable.additiveChanges[0]?.detail).toContain("readonly to mutable");
  });

  it("extracts and compares interface index signatures for additionalProperties", () => {
    const removedIdx = compareGeneratedFileMaps(
      new Map([
        [
          "src/trading/models/Meta.ts",
          "export interface Meta { [key: string]: string; id?: string; }\n",
        ],
      ]),
      new Map([["src/trading/models/Meta.ts", "export interface Meta { id?: string; }\n"]]),
    );
    expect(removedIdx.breaking).toBe(true);
    expect(removedIdx.semver).toBe("major");
    expect(removedIdx.breakingChanges[0]?.detail).toContain("index signature");

    const changedIdxType = compareGeneratedFileMaps(
      new Map([["src/trading/models/Meta.ts", "export interface Meta { [key: string]: string; }\n"]]),
      new Map([["src/trading/models/Meta.ts", "export interface Meta { [key: string]: number; }\n"]]),
    );
    expect(changedIdxType.breaking).toBe(true);
    expect(changedIdxType.semver).toBe("major");

    const readonlyIdx = compareGeneratedFileMaps(
      new Map([["src/trading/models/Meta.ts", "export interface Meta { [key: string]: string; }\n"]]),
      new Map([
        [
          "src/trading/models/Meta.ts",
          "export interface Meta { readonly [key: string]: string; }\n",
        ],
      ]),
    );
    expect(readonlyIdx.breaking).toBe(true);
    expect(readonlyIdx.semver).toBe("major");

    // Adding `[key: string]: unknown` breaks nominal consumer interfaces lacking index signatures.
    const addedUnknownIdx = compareGeneratedFileMaps(
      new Map([["src/trading/models/Meta.ts", "export interface Meta { id: string; }\n"]]),
      new Map([
        [
          "src/trading/models/Meta.ts",
          "export interface Meta { [key: string]: unknown; id: string; }\n",
        ],
      ]),
    );
    expect(addedUnknownIdx.breaking).toBe(true);
    expect(addedUnknownIdx.semver).toBe("major");

    // Adding `[key: string]: string | any` (template additionalPropertiesType with vars) is additive.
    const addedAnyIdx = compareGeneratedFileMaps(
      new Map([["src/trading/models/Meta.ts", "export interface Meta { id: string; }\n"]]),
      new Map([
        [
          "src/trading/models/Meta.ts",
          "export interface Meta { [key: string]: string | any; id: string; }\n",
        ],
      ]),
    );
    expect(addedAnyIdx.breaking).toBe(false);
    expect(addedAnyIdx.semver).toBe("minor");

    // Changing `string | any` to `number | any` (or `(Foo | Bar) | any` to `any`) keeps the
    // effective dictionary type `any`, so it is non-breaking and does not suppress Changesets.
    const equivalentAnyIdx = compareGeneratedFileMaps(
      new Map([
        [
          "src/trading/models/Meta.ts",
          "export interface Meta { [key: string]: string | any; id: string; }\n",
        ],
      ]),
      new Map([
        [
          "src/trading/models/Meta.ts",
          "export interface Meta { [key: string]: number | any; id: string; }\n",
        ],
      ]),
    );
    expect(equivalentAnyIdx.breaking).toBe(false);
    expect(equivalentAnyIdx.additiveChanges).toEqual([]);
    expect(equivalentAnyIdx.semver).toBe("none");

    const equivalentNestedAnyIdxWithAdditive = compareGeneratedFileMaps(
      new Map([
        [
          "src/trading/models/Meta.ts",
          "export interface Meta { [key: string]: (Foo | Bar) | any; id: string; }\n",
        ],
      ]),
      new Map([
        [
          "src/trading/models/Meta.ts",
          "export interface Meta { [key: string]: any; id: string; label?: string; }\n",
        ],
      ]),
    );
    expect(equivalentNestedAnyIdxWithAdditive.breaking).toBe(false);
    expect(equivalentNestedAnyIdxWithAdditive.semver).toBe("minor");

    // Narrowing `string | any` down to `number` removes `any` and breaks callers passing strings.
    const narrowedFromAnyIdx = compareGeneratedFileMaps(
      new Map([
        [
          "src/trading/models/Meta.ts",
          "export interface Meta { [key: string]: string | any; }\n",
        ],
      ]),
      new Map([["src/trading/models/Meta.ts", "export interface Meta { [key: string]: number; }\n"]]),
    );
    expect(narrowedFromAnyIdx.breaking).toBe(true);
    expect(narrowedFromAnyIdx.semver).toBe("major");
  });

  it("tracks barrel re-exports without double-counting simultaneous file additions or deletions", () => {
    // Removing a barrel re-export while the underlying model file still exists is breaking.
    const droppedReExport = compareGeneratedFileMaps(
      new Map([
        ["src/trading/models/index.ts", "export * from './Account';\nexport * from './Order';\n"],
        ["src/trading/models/Account.ts", "export interface Account { id: string; }\n"],
        ["src/trading/models/Order.ts", "export interface Order { id: string; }\n"],
      ]),
      new Map([
        ["src/trading/models/index.ts", "export * from './Account';\n"],
        ["src/trading/models/Account.ts", "export interface Account { id: string; }\n"],
        ["src/trading/models/Order.ts", "export interface Order { id: string; }\n"],
      ]),
    );
    expect(droppedReExport.breaking).toBe(true);
    expect(droppedReExport.semver).toBe("major");
    expect(droppedReExport.breakingChanges.some((c) => c.symbol.includes("module:./Order"))).toBe(true);

    // Simultaneously adding a new file and its barrel re-export only counts the file's exports once.
    const addedWithBarrel = compareGeneratedFileMaps(
      new Map([
        ["src/trading/models/index.ts", "export * from './Account';\n"],
        ["src/trading/models/Account.ts", "export interface Account { id: string; }\n"],
      ]),
      new Map([
        ["src/trading/models/index.ts", "export * from './Account';\nexport * from './Order';\n"],
        ["src/trading/models/Account.ts", "export interface Account { id: string; }\n"],
        ["src/trading/models/Order.ts", "export interface Order { id: string; }\n"],
      ]),
    );
    expect(addedWithBarrel.breaking).toBe(false);
    expect(addedWithBarrel.semver).toBe("minor");
    expect(addedWithBarrel.additiveChanges).toHaveLength(1);
    expect(addedWithBarrel.additiveChanges[0]?.symbol).toBe("src/trading:interface:Order");

    // Exposing an already-existing file via a barrel is additive.
    const exposedExisting = compareGeneratedFileMaps(
      new Map([
        ["src/trading/models/index.ts", "export * from './Account';\n"],
        ["src/trading/models/Account.ts", "export interface Account { id: string; }\n"],
        ["src/trading/models/Order.ts", "export interface Order { id: string; }\n"],
      ]),
      new Map([
        ["src/trading/models/index.ts", "export * from './Account';\nexport * from './Order';\n"],
        ["src/trading/models/Account.ts", "export interface Account { id: string; }\n"],
        ["src/trading/models/Order.ts", "export interface Order { id: string; }\n"],
      ]),
    );
    expect(exposedExisting.breaking).toBe(false);
    expect(exposedExisting.semver).toBe("minor");
    expect(exposedExisting.additiveChanges.some((c) => c.symbol.includes("module:./Order"))).toBe(true);
  });

  it("tracks non-enum exported consts, named re-exports, and removed query/header wire keys", () => {
    const constChanged = compareGeneratedFileMaps(
      new Map([
        [
          "src/trading/models/Constants.ts",
          "export const MAX_LIMIT = 500;\nconst internalVal = 1;\nexport { internalVal };\n",
        ],
      ]),
      new Map([
        [
          "src/trading/models/Constants.ts",
          "export const MAX_LIMIT = 1000;\nconst internalVal = 1;\n",
        ],
      ]),
    );
    expect(constChanged.breaking).toBe(true);
    expect(constChanged.semver).toBe("major");
    expect(constChanged.breakingChanges.some((c) => c.symbol.includes("const:MAX_LIMIT"))).toBe(true);
    expect(constChanged.breakingChanges.some((c) => c.symbol.includes("export:internalVal"))).toBe(true);

    const oldWireApi = `import * as runtime from '../runtime';
export class OrdersApi extends runtime.BaseAPI {
  async listOrdersRaw(req: { status?: string; traceId?: string }): Promise<runtime.ApiResponse<void>> {
    const queryParameters: any = {};
    const headerParameters: any = {};
    if (req.status !== undefined) { queryParameters['status'] = req.status; }
    if (req.traceId !== undefined) { headerParameters['X-Trace-Id'] = req.traceId; }
    let urlPath = \`/v2/orders\`;
    const response = await this.request({ path: urlPath, method: 'GET', headers: headerParameters, query: queryParameters });
    return new runtime.VoidApiResponse(response);
  }
}`;
    const renamedWireApi = `import * as runtime from '../runtime';
export class OrdersApi extends runtime.BaseAPI {
  async listOrdersRaw(req: { status?: string; traceId?: string }): Promise<runtime.ApiResponse<void>> {
    const queryParameters: any = {};
    const headerParameters: any = {};
    if (req.status !== undefined) { queryParameters['order_status'] = req.status; }
    if (req.traceId !== undefined) { headerParameters['X-Request-Id'] = req.traceId; }
    let urlPath = \`/v2/orders\`;
    const response = await this.request({ path: urlPath, method: 'GET', headers: headerParameters, query: queryParameters });
    return new runtime.VoidApiResponse(response);
  }
}`;
    const wireDiff = compareGeneratedFileMaps(
      new Map([["src/trading/apis/OrdersApi.ts", oldWireApi]]),
      new Map([["src/trading/apis/OrdersApi.ts", renamedWireApi]]),
    );
    expect(wireDiff.breaking).toBe(true);
    expect(wireDiff.semver).toBe("major");
    expect(wireDiff.breakingChanges.some((c) => c.detail.includes('query parameter wire key "status" removed'))).toBe(true);
    expect(wireDiff.breakingChanges.some((c) => c.detail.includes('header parameter wire key "X-Trace-Id" removed'))).toBe(true);

    // Adding a wire key alongside a new optional param does not emit a duplicate additive entry.
    const addedQueryApi = `import * as runtime from '../runtime';
export class OrdersApi extends runtime.BaseAPI {
  async listOrdersRaw(req: { status?: string; traceId?: string; limit?: number }): Promise<runtime.ApiResponse<void>> {
    const queryParameters: any = {};
    const headerParameters: any = {};
    if (req.status !== undefined) { queryParameters['status'] = req.status; }
    if (req.limit !== undefined) { queryParameters['limit'] = req.limit; }
    if (req.traceId !== undefined) { headerParameters['X-Trace-Id'] = req.traceId; }
    let urlPath = \`/v2/orders\`;
    const response = await this.request({ path: urlPath, method: 'GET', headers: headerParameters, query: queryParameters });
    return new runtime.VoidApiResponse(response);
  }
}`;
    const addedWireDiff = compareGeneratedFileMaps(
      new Map([["src/trading/apis/OrdersApi.ts", oldWireApi]]),
      new Map([["src/trading/apis/OrdersApi.ts", addedQueryApi]]),
    );
    expect(addedWireDiff.additiveChanges.some((c) => c.detail.includes("wire key"))).toBe(false);

    const cliOut = parseCliArgs(
      ["--changeset-out", ".work/adopt/candidate-changeset.md"],
      REPO_ROOT,
    );
    expect(cliOut.changesetOutPath).toBe(
      path.join(REPO_ROOT, ".work", "adopt", "candidate-changeset.md"),
    );
  });

  it("detects date/date-time flips, model JSON wire renames, discriminator changes, T -> any degradation, covariant facade models, and unclassified runtime changes", () => {
    // 1. Query param date <-> date-time flip and response wrapper change on /apis/*.ts.
    const oldDateApi = `import * as runtime from '../runtime';
export class CalendarApi extends runtime.BaseAPI {
  async getCalRaw(req: { start?: Date }): Promise<runtime.ApiResponse<any>> {
    const queryParameters: any = {};
    if (req.start !== undefined) { queryParameters['start'] = (req.start as any).toISOString().substring(0, 10); }
    let urlPath = \`/v2/calendar\`;
    const response = await this.request({ path: urlPath, method: 'GET', query: queryParameters });
    return new runtime.JSONApiResponse(response);
  }
}`;
    const newDateApi = `import * as runtime from '../runtime';
export class CalendarApi extends runtime.BaseAPI {
  async getCalRaw(req: { start?: Date }): Promise<runtime.ApiResponse<any>> {
    const queryParameters: any = {};
    if (req.start !== undefined) { queryParameters['start'] = (req.start as any).toISOString(); }
    let urlPath = \`/v2/calendar\`;
    const response = await this.request({ path: urlPath, method: 'GET', query: queryParameters });
    return new runtime.TextApiResponse(response);
  }
}`;
    const dateApiDiff = compareGeneratedFileMaps(
      new Map([["src/trading/apis/CalendarApi.ts", oldDateApi]]),
      new Map([["src/trading/apis/CalendarApi.ts", newDateApi]]),
    );
    expect(dateApiDiff.breaking).toBe(true);
    expect(dateApiDiff.semver).toBe("major");
    expect(dateApiDiff.breakingChanges.some((c) => c.detail.includes("serialization changed from date to date-time"))).toBe(true);
    expect(dateApiDiff.breakingChanges.some((c) => c.detail.includes("response wrapper changed from JSONApiResponse to TextApiResponse"))).toBe(true);

    // 2. Model wire key rename (`order_id` -> `order-id`) and ToJSON date format flip.
    const oldOrderModel = `export interface MiniOrder { orderId: string; tradeDate: Date; }
export function MiniOrderFromJSONTyped(json: any, ignoreDiscriminator: boolean): MiniOrder {
  return { 'orderId': json['order_id'], 'tradeDate': new Date(json['trade_date']) };
}
export function MiniOrderToJSONTyped(value?: MiniOrder | null): any {
  if (value == null) return value;
  return { 'order_id': value['orderId'], 'trade_date': value['tradeDate'].toISOString().substring(0, 10) };
}`;
    const newOrderModel = `export interface MiniOrder { orderId: string; tradeDate: Date; }
export function MiniOrderFromJSONTyped(json: any, ignoreDiscriminator: boolean): MiniOrder {
  return { 'orderId': json['order-id'], 'tradeDate': new Date(json['trade_date']) };
}
export function MiniOrderToJSONTyped(value?: MiniOrder | null): any {
  if (value == null) return value;
  return { 'order-id': value['orderId'], 'trade_date': value['tradeDate'].toISOString() };
}`;
    const modelWireDiff = compareGeneratedFileMaps(
      new Map([["src/trading/models/MiniOrder.ts", oldOrderModel]]),
      new Map([["src/trading/models/MiniOrder.ts", newOrderModel]]),
    );
    expect(modelWireDiff.breaking).toBe(true);
    expect(modelWireDiff.breakingChanges.some((c) => c.detail.includes("deserialization wire key(s) changed"))).toBe(true);
    expect(modelWireDiff.breakingChanges.some((c) => c.detail.includes("serialization wire key changed"))).toBe(true);
    expect(modelWireDiff.breakingChanges.some((c) => c.detail.includes("serialization date format changed from date to date-time"))).toBe(true);

    // 3. Discriminator tag change in oneOf FromJSONTyped.
    const oldOneOf = `export type Event = A | B;
export function EventFromJSONTyped(json: any): Event {
  switch (json['event']) {
    case 'fill': return AFromJSONTyped(json, true);
    default: return BFromJSONTyped(json, true);
  }
}`;
    const newOneOf = `export type Event = A | B;
export function EventFromJSONTyped(json: any): Event {
  switch (json['event_type']) {
    case 'filled': return AFromJSONTyped(json, true);
    default: return BFromJSONTyped(json, true);
  }
}`;
    const discDiff = compareGeneratedFileMaps(
      new Map([["src/trading/models/Event.ts", oldOneOf]]),
      new Map([["src/trading/models/Event.ts", newOneOf]]),
    );
    expect(discDiff.breaking).toBe(true);
    expect(discDiff.breakingChanges.some((c) => c.detail.includes("discriminator property changed"))).toBe(true);
    expect(discDiff.breakingChanges.some((c) => c.detail.includes('discriminator case "fill" removed'))).toBe(true);

    // 4. T -> any degradation on contravariant inputs is breaking.
    const reqAnyApi = `export interface SubmitReq { qty: string; }
export class SubmitApi { async submit(req: SubmitReq): Promise<void> {} }`;
    const reqAnyApiAfter = `export interface SubmitReq { qty: any; }
export class SubmitApi { async submit(req: SubmitReq): Promise<void> {} }`;
    const anyDiff = compareGeneratedFileMaps(
      new Map([["src/trading/apis/SubmitApi.ts", reqAnyApi]]),
      new Map([["src/trading/apis/SubmitApi.ts", reqAnyApiAfter]]),
    );
    expect(anyDiff.breaking).toBe(true);
    expect(anyDiff.semver).toBe("major");

    // 5. Hand-written facade return models (e.g. CreateOrderRequest from src/orders.ts) are seeded as covariant.
    const handWrittenCovariant = collectHandWrittenCovariantModels(REPO_ROOT);
    expect(handWrittenCovariant.has("CreateOrderRequest")).toBe(true);

    const ordersApi = `export interface PostOrderRequest { createOrderRequest: CreateOrderRequest; }
export class OrdersApi { async postOrder(req: PostOrderRequest): Promise<void> {} }`;
    const covariantRelax = compareGeneratedFileMaps(
      new Map([
        ["src/trading/apis/OrdersApi.ts", ordersApi],
        ["src/trading/models/CreateOrderRequest.ts", "export interface CreateOrderRequest { type: string; }\n"],
      ]),
      new Map([
        ["src/trading/apis/OrdersApi.ts", ordersApi],
        ["src/trading/models/CreateOrderRequest.ts", "export interface CreateOrderRequest { type?: string; }\n"],
      ]),
      { covariantOutputModels: handWrittenCovariant },
    );
    expect(covariantRelax.breaking).toBe(true);
    expect(covariantRelax.semver).toBe("major");

    // 6. Multi-file piggyback: additive Account.ts + unexplained runtime edit in Helper.ts flags unclassifiedRuntimeFiles.
    const piggyback = compareGeneratedFileMaps(
      new Map([
        ["src/trading/models/Account.ts", "export interface Account { id: string; }\n"],
        ["src/trading/models/Helper.ts", "export function normalize(x: string): string { return x.trim(); }\n"],
      ]),
      new Map([
        ["src/trading/models/Account.ts", "export interface Account { id: string; nickname?: string; }\n"],
        ["src/trading/models/Helper.ts", "export function normalize(x: string): string { return x.toUpperCase(); }\n"],
      ]),
    );
    expect(piggyback.breaking).toBe(false);
    expect(piggyback.unclassifiedRuntimeFiles).toEqual(["src/trading/models/Helper.ts"]);

    // 7. Strict SSE models using `const result = { ... }; return result;` and non-exported `findInvalid*Field` helpers.
    const strictSseBefore = `
function findInvalidSampleEventDetailsField(value: any): string | null {
  if (!('detailId' in value)) return 'detail_id';
  return null;
}
function findInvalidSampleEventField(value: any): string | null {
  if (!('eventId' in value)) return 'event_id';
  return findInvalidSampleEventDetailsField(value);
}
export interface SampleEvent { eventId: string; detailId?: string; }
export function instanceOfSampleEvent(value: object): value is SampleEvent {
  return findInvalidSampleEventField(value) === null;
}
export function SampleEventFromJSONTyped(json: any, ignoreDiscriminator: boolean): SampleEvent {
  const result = {
    'eventId': json['event_id'],
    'detailId': json['detail_id'],
  };
  return result;
}
`;
    const strictSseAfter = `
function findInvalidSampleEventDetailsField(value: any): string | null {
  if (!('detailId' in value)) return 'detail_id';
  if (!('extraReq' in value)) return 'extra_req';
  return null;
}
function findInvalidSampleEventField(value: any): string | null {
  if (!('eventId' in value)) return 'event_id';
  return findInvalidSampleEventDetailsField(value);
}
export interface SampleEvent { eventId: string; detailId?: string; }
export function instanceOfSampleEvent(value: object): value is SampleEvent {
  return findInvalidSampleEventField(value) === null;
}
export function SampleEventFromJSONTyped(json: any, ignoreDiscriminator: boolean): SampleEvent {
  const result = {
    'eventId': json['event-id'],
    'detailId': json['detail_id'],
  };
  return result;
}
`;
    const strictSseDiff = compareGeneratedFileMaps(
      new Map([["src/trading/models/SampleEvent.ts", strictSseBefore]]),
      new Map([["src/trading/models/SampleEvent.ts", strictSseAfter]]),
    );
    expect(strictSseDiff.breaking).toBe(true);
    expect(
      strictSseDiff.breakingChanges.some((c) =>
        c.detail.includes("deserialization wire key(s) changed from [event_id] to [event-id]"),
      ),
    ).toBe(true);
    expect(
      strictSseDiff.breakingChanges.some((c) =>
        c.detail.includes('instanceOf runtime guard added required key "extraReq"'),
      ),
    ).toBe(true);

    // 8. Dropping an existing null-safe array guard (`== null ? [] :`) is flagged in unclassifiedRuntimeFiles.
    const guardRemoval = compareGeneratedFileMaps(
      new Map([
        [
          "src/trading/models/Bars.ts",
          "export interface Bars { items: string[]; }\nexport function BarsFromJSON(json: any): Bars { return { items: json['items'] == null ? [] : json['items'] }; }\n",
        ],
      ]),
      new Map([
        [
          "src/trading/models/Bars.ts",
          "export interface Bars { items: string[]; }\nexport function BarsFromJSON(json: any): Bars { return { items: json['items'] }; }\n",
        ],
      ]),
    );
    expect(guardRemoval.unclassifiedRuntimeFiles).toEqual(["src/trading/models/Bars.ts"]);

    // 9. Same-file additive piggyback: adding an optional property MUST NOT mask
    //    dropped null-safe guards, altered wrapper functions, or modified existing API methods.
    const sameFileGuardPiggyback = compareGeneratedFileMaps(
      new Map([
        [
          "src/trading/models/Bars.ts",
          "export interface Bars { items: string[]; }\nexport function BarsFromJSONTyped(json: any, ignoreDiscriminator: boolean): Bars { return { items: json['items'] == null ? [] : json['items'] }; }\n",
        ],
      ]),
      new Map([
        [
          "src/trading/models/Bars.ts",
          "export interface Bars { items: string[]; nextPageToken?: string; }\nexport function BarsFromJSONTyped(json: any, ignoreDiscriminator: boolean): Bars { return { items: json['items'], nextPageToken: json['next_page_token'] }; }\n",
        ],
      ]),
    );
    expect(sameFileGuardPiggyback.unclassifiedRuntimeFiles).toEqual([
      "src/trading/models/Bars.ts",
    ]);

    const sameFileWrapperPiggyback = compareGeneratedFileMaps(
      new Map([
        [
          "src/trading/models/Account.ts",
          "export interface Account { id: string; }\nexport function AccountFromJSON(json: any): Account { return AccountFromJSONTyped(json, false); }\nexport function AccountFromJSONTyped(json: any, ignoreDiscriminator: boolean): Account { return { id: json['id'] }; }\n",
        ],
      ]),
      new Map([
        [
          "src/trading/models/Account.ts",
          "export interface Account { id: string; nickname?: string; }\nexport function AccountFromJSON(json: any): Account { return AccountFromJSONTyped(json, true); }\nexport function AccountFromJSONTyped(json: any, ignoreDiscriminator: boolean): Account { return { id: json['id'], nickname: json['nickname'] }; }\n",
        ],
      ]),
    );
    expect(sameFileWrapperPiggyback.unclassifiedRuntimeFiles).toEqual([
      "src/trading/models/Account.ts",
    ]);

    const sameFileApiMethodPiggyback = compareGeneratedFileMaps(
      new Map([
        [
          "src/market-data/apis/StockApi.ts",
          `import * as runtime from '../runtime';
export interface GetBarsRequest { symbols: string; }
export class StockApi extends runtime.BaseAPI {
  async getBarsRaw(requestParameters: GetBarsRequest): Promise<runtime.ApiResponse<void>> {
    const queryParameters: any = {};
    if (requestParameters['symbols'] != null) { queryParameters['symbols'] = requestParameters['symbols']; }
    const response = await this.request({ path: '/v2/stocks/bars', method: 'GET', query: queryParameters });
    return new runtime.VoidApiResponse(response);
  }
}\n`,
        ],
      ]),
      new Map([
        [
          "src/market-data/apis/StockApi.ts",
          `import * as runtime from '../runtime';
export interface GetBarsRequest { symbols: string; }
export class StockApi extends runtime.BaseAPI {
  async getBarsRaw(requestParameters: GetBarsRequest): Promise<runtime.ApiResponse<void>> {
    const queryParameters: any = { injected: 'unexpected' };
    if (requestParameters['symbols'] != null) { queryParameters['symbols'] = requestParameters['symbols']; }
    const response = await this.request({ path: '/v2/stocks/bars', method: 'GET', query: queryParameters });
    return new runtime.VoidApiResponse(response);
  }
  async getLatestBarsRaw(): Promise<runtime.ApiResponse<void>> {
    const response = await this.request({ path: '/v2/stocks/bars/latest', method: 'GET' });
    return new runtime.VoidApiResponse(response);
  }
}\n`,
        ],
      ]),
    );
    expect(sameFileApiMethodPiggyback.unclassifiedRuntimeFiles).toEqual([
      "src/market-data/apis/StockApi.ts",
    ]);

    // 10. Clean same-file additive model & API parameter updates do NOT trigger unclassifiedRuntimeFiles.
    const cleanSameFileAdditive = compareGeneratedFileMaps(
      new Map([
        [
          "src/trading/models/Account.ts",
          "export interface Account { id: string; }\nexport function AccountFromJSONTyped(json: any, ignoreDiscriminator: boolean): Account { return { id: json['id'] }; }\nexport function AccountToJSONTyped(value?: Account | null): any { if (value == null) return value; return { id: value['id'] }; }\n",
        ],
        [
          "src/market-data/apis/StockApi.ts",
          `import * as runtime from '../runtime';
export interface GetBarsRequest { symbols: string; }
export class StockApi extends runtime.BaseAPI {
  async getBarsRaw(requestParameters: GetBarsRequest): Promise<runtime.ApiResponse<void>> {
    const queryParameters: any = {};
    if (requestParameters['symbols'] != null) { queryParameters['symbols'] = requestParameters['symbols']; }
    const response = await this.request({ path: '/v2/stocks/bars', method: 'GET', query: queryParameters });
    return new runtime.VoidApiResponse(response);
  }
}\n`,
        ],
      ]),
      new Map([
        [
          "src/trading/models/Account.ts",
          "export interface Account { id: string; nickname?: string; }\nexport function AccountFromJSONTyped(json: any, ignoreDiscriminator: boolean): Account { return { id: json['id'], nickname: json['nickname'] == null ? undefined : json['nickname'] }; }\nexport function AccountToJSONTyped(value?: Account | null): any { if (value == null) return value; return { id: value['id'], nick_name: value['nickname'] }; }\n",
        ],
        [
          "src/market-data/apis/StockApi.ts",
          `import * as runtime from '../runtime';
export interface GetBarsRequest { symbols: string; limit?: number; }
export class StockApi extends runtime.BaseAPI {
  async getBarsRaw(requestParameters: GetBarsRequest): Promise<runtime.ApiResponse<void>> {
    const queryParameters: any = {};
    if (requestParameters['symbols'] != null) { queryParameters['symbols'] = requestParameters['symbols']; }
    if (requestParameters['limit'] != null) { queryParameters['limit'] = requestParameters['limit']; }
    const response = await this.request({ path: '/v2/stocks/bars', method: 'GET', query: queryParameters });
    return new runtime.VoidApiResponse(response);
  }
}\n`,
        ],
      ]),
    );
    expect(cleanSameFileAdditive.breaking).toBe(false);
    expect(cleanSameFileAdditive.semver).toBe("minor");
    expect(cleanSameFileAdditive.unclassifiedRuntimeFiles).toEqual([]);

    // 11. Dropped FromJSONTyped / ToJSONTyped / instanceOf field mappings when the TS interface keeps the property are breaking.
    const droppedCodecMapping = compareGeneratedFileMaps(
      new Map([
        [
          "src/trading/models/Order.ts",
          `export interface Order { id: string; symbol: string; }
export function instanceOfOrder(value: object): value is Order {
  if (!('id' in value)) return false;
  if (!('symbol' in value)) return false;
  return true;
}
export function OrderFromJSONTyped(json: any, ignoreDiscriminator: boolean): Order {
  return { id: json['id'], symbol: json['symbol'] };
}
export function OrderToJSONTyped(value?: Order | null): any {
  if (value == null) return value;
  return { id: value['id'], symbol: value['symbol'] };
}\n`,
        ],
      ]),
      new Map([
        [
          "src/trading/models/Order.ts",
          `export interface Order { id: string; symbol: string; subtag?: string; }
export function instanceOfOrder(value: object): value is Order {
  if (!('id' in value)) return false;
  return true;
}
export function OrderFromJSONTyped(json: any, ignoreDiscriminator: boolean): Order {
  return { id: json['id'], subtag: json['subtag'] } as any;
}
export function OrderToJSONTyped(value?: Order | null): any {
  if (value == null) return value;
  return { id: value['id'], subtag: value['subtag'] };
}\n`,
        ],
      ]),
    );
    expect(droppedCodecMapping.breaking).toBe(true);
    expect(droppedCodecMapping.semver).toBe("major");
    expect(
      droppedCodecMapping.breakingChanges.some((c) =>
        c.detail.includes('deserialization mapping for "symbol"'),
      ),
    ).toBe(true);
    expect(
      droppedCodecMapping.breakingChanges.some((c) =>
        c.detail.includes('serialization mapping for "symbol"'),
      ),
    ).toBe(true);
    expect(
      droppedCodecMapping.breakingChanges.some((c) =>
        c.detail.includes('instanceOf runtime guard dropped required key "symbol"'),
      ),
    ).toBe(true);
  });
});
