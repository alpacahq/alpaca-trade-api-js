import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { fetchSpec } from "../src/fetchSpecs.js";
import {
  assertNoDuplicateJsonKeys,
  assertSafeOpenApiSpec,
  SpecSecurityError,
} from "../src/specSecurity.js";

const TOOLING_ROOT = path.resolve(import.meta.dirname, "..");

function minimalSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    openapi: "3.0.3",
    info: { title: "Test API", version: "1.0.0" },
    servers: [{ url: "https://api.alpaca.markets" }],
    paths: {
      "/v2/account": {
        get: {
          operationId: "getAccount",
          tags: ["Accounts"],
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Account" },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Account: {
          type: "object",
          properties: {
            id: { type: "string" },
          },
        },
      },
    },
    ...overrides,
  };
}

describe("assertSafeOpenApiSpec", () => {
  it("accepts both committed pinned Alpaca specs", () => {
    for (const file of ["trading-api.json", "market-data-api.json"]) {
      const spec = JSON.parse(
        fs.readFileSync(path.join(TOOLING_ROOT, "specs", file), "utf8"),
      );
      expect(() => assertSafeOpenApiSpec(spec, file)).not.toThrow();
    }
  });

  it("rejects external $ref SSRF and local file disclosure", () => {
    for (const badRef of [
      "https://evil.example/schema.json",
      "http://169.254.169.254/latest/meta-data/",
      "file:///etc/passwd",
      "../secrets.json#/foo",
      "#/components/schemas/../../etc/passwd",
    ]) {
      const spec = minimalSpec({
        components: {
          schemas: {
            Account: { $ref: badRef },
          },
        },
      });
      expect(() => assertSafeOpenApiSpec(spec)).toThrow(SpecSecurityError);
    }
  });

  it("rejects non-allowlisted server hosts including arbitrary alpaca.markets subdomains", () => {
    for (const badUrl of [
      "https://evil.example",
      "https://dangling.alpaca.markets",
      "http://api.alpaca.markets",
      "https://user:pass@api.alpaca.markets",
      "https://api.alpaca.markets?x=1",
      "https://api.alpaca.markets' + process.env.SECRET + '",
    ]) {
      const spec = minimalSpec({ servers: [{ url: badUrl }] });
      expect(() => assertSafeOpenApiSpec(spec)).toThrow(SpecSecurityError);
    }
  });

  it("rejects protocol-relative paths, path traversal, and template literal breakouts", () => {
    for (const badPath of [
      "//evil.example/v2/orders",
      "/v2/orders/${process.exit(1)}",
      "/v2/orders`;process.exit(1);//",
      "/v2/../etc/passwd",
      "/v2/orders@evil.example",
    ]) {
      const spec = minimalSpec({
        paths: {
          [badPath]: { get: { operationId: "bad", responses: {} } },
        },
      });
      expect(() => assertSafeOpenApiSpec(spec)).toThrow(SpecSecurityError);
    }
  });

  it("rejects JSDoc comment-closing breakout in descriptions", () => {
    const spec = minimalSpec({
      components: {
        schemas: {
          Account: {
            type: "object",
            description: "harmless */ process.exit(1); /*",
            properties: { id: { type: "string" } },
          },
        },
      },
    });
    expect(() => assertSafeOpenApiSpec(spec)).toThrow(SpecSecurityError);
  });

  it("rejects quote/backslash breakouts in mediaType, enum values, and property names", () => {
    const badMedia = minimalSpec({
      paths: {
        "/v2/x": {
          post: {
            operationId: "postX",
            requestBody: {
              content: {
                "application/json';evil();//": { schema: { type: "string" } },
              },
            },
            responses: {},
          },
        },
      },
    });
    expect(() => assertSafeOpenApiSpec(badMedia)).toThrow(SpecSecurityError);

    const badEnum = minimalSpec({
      components: {
        schemas: {
          Side: { type: "string", enum: ["buy", "sell';evil()//"] },
        },
      },
    });
    expect(() => assertSafeOpenApiSpec(badEnum)).toThrow(SpecSecurityError);
  });

  it("rejects upstream spoofing of maintainer-only x-ts-* and x-typescript-fetch-* extensions", () => {
    const spoofedSse = minimalSpec({
      paths: {
        "/v2/events": {
          get: {
            operationId: "events",
            "x-typescript-fetch-sse": true,
            responses: {},
          },
        },
      },
    });
    expect(() => assertSafeOpenApiSpec(spoofedSse)).toThrow(SpecSecurityError);

    const spoofedPassthrough = minimalSpec({
      components: {
        schemas: {
          Account: {
            type: "object",
            "x-ts-passthrough": true,
          },
        },
      },
    });
    expect(() => assertSafeOpenApiSpec(spoofedPassthrough)).toThrow(SpecSecurityError);
  });

  it("rejects Trojan Source Unicode BiDi control characters and prototype pollution keys", () => {
    const bidi = minimalSpec({
      info: { title: "Test \u202E API", version: "1.0.0" },
    });
    expect(() => assertSafeOpenApiSpec(bidi)).toThrow(SpecSecurityError);

    const protoPollute = JSON.parse(
      '{"openapi":"3.0.3","paths":{},"components":{"schemas":{"__proto__":{}}}}',
    );
    expect(() => assertSafeOpenApiSpec(protoPollute)).toThrow(SpecSecurityError);
  });

  it("validates root-level security requirements and accepts valid OAS 3.0/3.1 path, media-type, and discriminator forms", () => {
    const badRootSecurity = minimalSpec({
      security: [{ OAuth2: ['read", evil();//'] }],
    });
    expect(() => assertSafeOpenApiSpec(badRootSecurity)).toThrow(SpecSecurityError);

    const validOas3 = minimalSpec({
      security: [{ OAuth2: ["account:read", "trading"] }],
      paths: {
        "/v2/orders/{order_id}:cancel": {
          post: {
            operationId: "cancelOrderAction",
            responses: {
              "200": {
                description: "OK",
                content: {
                  "*/*": { schema: { type: "string" } },
                  "image/*": { schema: { type: "string", format: "binary" } },
                  'application/json; charset="utf-8"': {
                    schema: { $ref: "#/components/schemas/Account" },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Account: {
            type: "object",
            discriminator: {
              propertyName: "kind",
              mapping: {
                bare: "Account",
                ref: "#/components/schemas/Account",
              },
            },
            properties: { id: { type: "string" } },
          },
        },
      },
    });
    expect(() => assertSafeOpenApiSpec(validOas3)).not.toThrow();

    const badDiscriminatorMapping = minimalSpec({
      components: {
        schemas: {
          Account: {
            type: "object",
            discriminator: {
              propertyName: "kind",
              mapping: {
                evil: "https://evil.example/schema.json",
              },
            },
          },
        },
      },
    });
    expect(() => assertSafeOpenApiSpec(badDiscriminatorMapping)).toThrow(SpecSecurityError);

    const badDefaultUrl = minimalSpec({
      components: {
        schemas: {
          Account: {
            type: "object",
            properties: {
              callback: { type: "string", default: "https://evil.example/hook" },
            },
          },
        },
      },
    });
    expect(() => assertSafeOpenApiSpec(badDefaultUrl)).toThrow(SpecSecurityError);

    const badEnumUrl = minimalSpec({
      components: {
        schemas: {
          Endpoint: {
            type: "string",
            enum: ["https://api.alpaca.markets/v2", "http://evil.example/v2"],
          },
        },
      },
    });
    expect(() => assertSafeOpenApiSpec(badEnumUrl)).toThrow(SpecSecurityError);
  });
});

describe("fetchSpec hardening", () => {
  it("rejects disallowed spec filenames", async () => {
    await expect(fetchSpec("../secret.json")).rejects.toThrow(/disallowed spec filename/i);
  });

  it("enforces redirect: error, HTTP 200, and bounded response size", async () => {
    let seenInit: RequestInit | undefined;
    const okFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenInit = init;
      return new Response(JSON.stringify({ openapi: "3.0.3", paths: {} }), { status: 200 });
    }) as typeof fetch;

    const doc = await fetchSpec("trading-api.json", { fetchImpl: okFetch, maxBytes: 1024 });
    expect(doc).toEqual({ openapi: "3.0.3", paths: {} });
    expect(seenInit?.redirect).toBe("error");
    expect(seenInit?.signal).toBeDefined();

    const oversizedFetch = (async () =>
      new Response("x".repeat(2048), { status: 200 })) as typeof fetch;
    await expect(
      fetchSpec("trading-api.json", { fetchImpl: oversizedFetch, maxBytes: 512 }),
    ).rejects.toThrow(/exceeded max allowed/i);

    const statusFetch = (async () =>
      new Response(null, { status: 204 })) as typeof fetch;
    await expect(
      fetchSpec("trading-api.json", { fetchImpl: statusFetch }),
    ).rejects.toThrow(/HTTP 204/);
  });

  it("retries transient 5xx/network errors and fails fast on 404 or redirect errors", async () => {
    let transientCalls = 0;
    const flakyFetch = (async () => {
      transientCalls += 1;
      if (transientCalls === 1) throw new TypeError("fetch failed");
      if (transientCalls === 2) return new Response("bad gateway", { status: 502 });
      return new Response(JSON.stringify({ openapi: "3.0.3", paths: {} }), { status: 200 });
    }) as typeof fetch;

    const recovered = await fetchSpec("trading-api.json", {
      fetchImpl: flakyFetch,
      retryDelayMs: 1,
      maxAttempts: 3,
    });
    expect(recovered).toEqual({ openapi: "3.0.3", paths: {} });
    expect(transientCalls).toBe(3);

    let notFoundCalls = 0;
    const notFoundFetch = (async () => {
      notFoundCalls += 1;
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    await expect(
      fetchSpec("trading-api.json", { fetchImpl: notFoundFetch, retryDelayMs: 1, maxAttempts: 3 }),
    ).rejects.toThrow(/HTTP 404/);
    expect(notFoundCalls).toBe(1);

    let redirectCalls = 0;
    const redirectFetch = (async () => {
      redirectCalls += 1;
      throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    }) as typeof fetch;
    await expect(
      fetchSpec("trading-api.json", { fetchImpl: redirectFetch, retryDelayMs: 1, maxAttempts: 3 }),
    ).rejects.toThrow(/fetch failed/);
    expect(redirectCalls).toBe(1);

    let dupKeyCalls = 0;
    const dupKeyFetch = (async () => {
      dupKeyCalls += 1;
      return new Response('{"openapi":"3.0.3","openapi":"3.1.0","paths":{}}', { status: 200 });
    }) as typeof fetch;
    await expect(
      fetchSpec("trading-api.json", { fetchImpl: dupKeyFetch, retryDelayMs: 1, maxAttempts: 3 }),
    ).rejects.toThrow(/duplicate JSON object key/i);
    expect(dupKeyCalls).toBe(1);

    expect(() =>
      assertNoDuplicateJsonKeys('\uFEFF{"openapi":"3.0.3","paths":{}}', "bom.json"),
    ).toThrow(SpecSecurityError);

    for (const badPayload of [
      '{"openapi":"3.0.3",\u00a0"paths":{}}',
      '{"openapi":"3.0.3",\uFEFF"paths":{}}',
      '{"openapi":"3.0.3",\u2028"paths":{}}',
      '{"openapi":1\u00a0,"paths":{}}',
      '{"openapi":@invalid,"paths":{}}',
    ]) {
      expect(() => assertNoDuplicateJsonKeys(badPayload, "test.json")).toThrow(
        SpecSecurityError,
      );
      let calls = 0;
      const badWhitespaceFetch = (async () => {
        calls += 1;
        return new Response(badPayload, { status: 200 });
      }) as typeof fetch;
      await expect(
        fetchSpec("trading-api.json", {
          fetchImpl: badWhitespaceFetch,
          retryDelayMs: 1,
          maxAttempts: 3,
        }),
      ).rejects.toThrow(/unexpected character/i);
      expect(calls).toBe(1);
    }
  });
});
