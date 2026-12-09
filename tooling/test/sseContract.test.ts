import { describe, expect, it } from "vitest";
import { assertSseContracts } from "../src/sseContract.js";

const operation = (overrides: Record<string, unknown> = {}) => ({
  operationId: "Subscribe",
  parameters: [
    { name: "until", in: "query", schema: { type: "string" } },
    { name: "Last-Event-Id", in: "header", schema: { type: "string" } },
  ],
  responses: {
    "200": {
      content: {
        "text/event-stream": {
          schema: {
            type: "array",
            items: { $ref: "#/components/schemas/Event" },
          },
        },
      },
    },
  },
  ...overrides,
});

const document = (op: Record<string, unknown>) => ({
  openapi: "3.1.0",
  servers: [
    { url: "https://paper-api.alpaca.markets" },
    { url: "https://api.alpaca.markets" },
  ],
  paths: { "/events": { get: op } },
  components: {
    schemas: {
      Event: {
        type: "object",
        "x-ts-strict-sse-model": true,
      },
    },
  },
});

describe("SSE generation contract", () => {
  it("accepts an explicitly marked supported SSE operation", () => {
    expect(() =>
      assertSseContracts(
        document(
          operation({
            "x-typescript-fetch-sse": true,
            "x-typescript-fetch-sse-reconnect": true,
            parameters: [
              {
                name: "until",
                in: "query",
                schema: { type: "string" },
                "x-typescript-fetch-sse-terminal": true,
              },
              {
                name: "Last-Event-Id",
                in: "header",
                schema: { type: "string" },
                "x-typescript-fetch-sse-last-event-id": true,
              },
            ],
            servers: [{ url: "https://stream.example.com" }],
          }),
        ),
      ),
    ).not.toThrow();
  });

  it("accepts only runtime-supported successful SSE statuses", () => {
    const withNoContent = operation({
      "x-typescript-fetch-sse": true,
      responses: {
        ...operation().responses,
        "204": { description: "Stop reconnecting" },
      },
    });
    expect(() =>
      assertSseContracts(document(withNoContent)),
    ).not.toThrow();

    for (const status of ["201", "206", "2XX"]) {
      const unsupported = operation({
        "x-typescript-fetch-sse": true,
        responses: {
          "200": operation().responses["200"],
          [status]: { description: "Unsupported success" },
        },
      });
      expect(() =>
        assertSseContracts(document(unsupported)),
      ).toThrowError(new RegExp(`status ${status} is unsupported`));
    }

    const contentfulNoContent = operation({
      "x-typescript-fetch-sse": true,
      responses: {
        ...operation().responses,
        "204": {
          content: {
            "text/event-stream":
              operation().responses["200"].content[
                "text/event-stream"
              ],
          },
        },
      },
    });
    expect(() =>
      assertSseContracts(document(contentfulNoContent)),
    ).toThrowError(/204 must not declare response content/);
  });

  it("rejects an unmarked event stream", () => {
    expect(() => assertSseContracts(document(operation()))).toThrowError(
      /missing x-typescript-fetch-sse/,
    );
  });

  it("rejects a stale marker on a non-SSE operation", () => {
    expect(() =>
      assertSseContracts(
        document({
          ...operation(),
          "x-typescript-fetch-sse": true,
          responses: {
            "200": {
              content: {
                "application/json": { schema: { type: "object" } },
              },
            },
          },
        }),
      ),
    ).toThrowError(/no successful text\/event-stream/);
  });

  it("rejects false markers and companion metadata without approval", () => {
    expect(() =>
      assertSseContracts(
        document(
          operation({
            "x-typescript-fetch-sse": false,
          }),
        ),
      ),
    ).toThrowError(/must be true when present/);

    const nonSse = {
      ...operation(),
      responses: { "200": { content: { "application/json": {} } } },
      "x-typescript-fetch-sse-reconnect": true,
    };
    expect(() => assertSseContracts(document(nonSse))).toThrowError(
      /requires x-typescript-fetch-sse: true/,
    );
  });

  it("rejects ambiguous or non-array SSE response shapes", () => {
    expect(() =>
      assertSseContracts(
        document(
          operation({
            "x-typescript-fetch-sse": true,
            responses: {
              "200": {
                content: {
                  "text/event-stream": {
                    schema: { $ref: "#/components/schemas/Event" },
                  },
                },
              },
            },
          }),
        ),
      ),
    ).toThrowError(/array whose items use one model \$ref/);
  });

  it("rejects invalid operation servers and sandbox indices", () => {
    expect(() =>
      assertSseContracts(
        document(
          operation({
            "x-typescript-fetch-sse": true,
            servers: [{ url: "http://stream.example.com" }],
          }),
        ),
      ),
    ).toThrowError(/must use a concrete HTTPS URL/);

    expect(() =>
      assertSseContracts(
        document(
          operation({
            "x-typescript-fetch-sse": true,
            servers: [{ url: "https://{tenant}.example.com" }],
          }),
        ),
      ),
    ).toThrowError(/must use a concrete HTTPS URL/);

    expect(() =>
      assertSseContracts(
        document(
          operation({
            "x-typescript-fetch-sse": true,
            "x-typescript-fetch-sse-sandbox-server-index": 2,
            servers: [{ url: "https://stream.example.com" }],
          }),
        ),
      ),
    ).toThrowError(/must reference an existing operation-level server/);
  });

  it("rejects SSE authentication the template cannot emit", () => {
    const spec = document(
      operation({
        "x-typescript-fetch-sse": true,
        security: [{ cookieKey: [] }],
      }),
    ) as Record<string, any>;
    spec.components.securitySchemes = {
      cookieKey: {
        type: "apiKey",
        in: "cookie",
        name: "session",
      },
    };

    expect(() => assertSseContracts(spec)).toThrowError(
      /cookieKey.*apiKey in cookie.*cannot be emitted/,
    );

    spec.paths["/events"].get.security = [{ missing: [] }];
    expect(() => assertSseContracts(spec)).toThrowError(
      /security scheme missing is unresolved/,
    );
  });

  it("accepts every authentication scheme the SSE template emits", () => {
    const spec = document(
      operation({
        "x-typescript-fetch-sse": true,
        security: [
          { headerKey: [], queryKey: [] },
          { basic: [] },
          { bearer: [] },
          { oauth: ["events:read"] },
        ],
      }),
    ) as Record<string, any>;
    spec.components.securitySchemes = {
      headerKey: {
        type: "apiKey",
        in: "header",
        name: "X-Key",
      },
      queryKey: {
        type: "apiKey",
        in: "query",
        name: "key",
      },
      basic: { type: "http", scheme: "basic" },
      bearer: { type: "http", scheme: "bearer" },
      oauth: {
        type: "oauth2",
        flows: {
          clientCredentials: {
            tokenUrl: "https://auth.example.com/token",
            scopes: { "events:read": "Read events" },
          },
        },
      },
    };

    expect(() => assertSseContracts(spec)).not.toThrow();
  });

  it("requires operation-level SSE servers when template metadata needs them", () => {
    const pathServers = document(
      operation({
        "x-typescript-fetch-sse": true,
      }),
    ) as Record<string, any>;
    pathServers.paths["/events"].servers = [
      { url: "https://stream.example.com" },
    ];
    expect(() => assertSseContracts(pathServers)).toThrowError(
      /path-level servers cannot be emitted/,
    );

    const rootServers = document(
      operation({
        "x-typescript-fetch-sse": true,
      }),
    ) as Record<string, any>;
    rootServers.servers = [
      { url: "https://paper-api.alpaca.markets" },
      { url: "https://api.alpaca.markets" },
    ];
    expect(() => assertSseContracts(rootServers)).not.toThrow();

    rootServers.paths["/events"].get[
      "x-typescript-fetch-sse-sandbox-server-index"
    ] = 0;
    expect(() => assertSseContracts(rootServers)).toThrowError(
      /must reference an existing operation-level server/,
    );
  });

  it("pins root-server fallback to the target runtime hosts", () => {
    const trading = document(
      operation({ "x-typescript-fetch-sse": true }),
    ) as Record<string, any>;
    trading.servers = [{ url: "https://api.example.com" }];
    expect(() =>
      assertSseContracts(trading, "trading"),
    ).toThrowError(/do not match the trading runtime hosts/);

    const marketData = document(
      operation({ "x-typescript-fetch-sse": true }),
    ) as Record<string, any>;
    marketData.servers = [
      { url: "https://data.alpaca.markets" },
      { url: "https://data.sandbox.alpaca.markets" },
    ];
    expect(() =>
      assertSseContracts(marketData, "market-data"),
    ).not.toThrow();

    marketData.servers = [
      { url: "https://data.sandbox.alpaca.markets" },
    ];
    expect(() =>
      assertSseContracts(marketData, "market-data"),
    ).toThrowError(/do not match the market-data runtime hosts/);

    marketData.paths["/events"].get.servers = [
      { url: "https://stream.data.alpaca.markets" },
    ];
    expect(() =>
      assertSseContracts(marketData, "market-data"),
    ).toThrowError(/do not match the market-data runtime hosts/);
  });

  it("resolves referenced parameters before checking extension metadata", () => {
    const spec = document(
      operation({
        "x-typescript-fetch-sse": true,
        parameters: [
          { $ref: "#/components/parameters/until" },
          { $ref: "#/components/parameters/lastEventId" },
        ],
      }),
    ) as Record<string, any>;
    spec.components.parameters = {
      until: {
        name: "until",
        in: "query",
        schema: { type: "string" },
        "x-typescript-fetch-sse-terminal": true,
      },
      lastEventId: {
        name: "Last-Event-Id",
        in: "header",
        schema: { type: "string" },
        "x-typescript-fetch-sse-last-event-id": true,
      },
    };

    expect(() => assertSseContracts(spec)).not.toThrow();
  });

  it("resolves referenced responses and rejects unresolved item models", () => {
    const spec = document(
      operation({
        "x-typescript-fetch-sse": true,
        responses: { "200": { $ref: "#/components/responses/events" } },
      }),
    ) as Record<string, any>;
    spec.components.responses = {
      events: operation().responses["200"],
    };

    expect(() => assertSseContracts(spec)).not.toThrow();

    spec.components.responses.events.content[
      "text/event-stream"
    ].schema.items.$ref = "#/components/schemas/Missing";
    expect(() => assertSseContracts(spec)).toThrowError(
      /array whose items use one model \$ref/,
    );
  });

  it("resolves path-item and chained response references", () => {
    const spec = document({}) as Record<string, any>;
    spec.paths["/events"] = { $ref: "#/components/pathItems/events" };
    spec.components.pathItems = {
      events: {
        get: operation({
          "x-typescript-fetch-sse": true,
          responses: { "200": { $ref: "#/components/responses/first" } },
        }),
      },
    };
    spec.components.responses = {
      first: { $ref: "#/components/responses/second" },
      second: operation().responses["200"],
    };

    expect(() => assertSseContracts(spec)).not.toThrow();
  });

  it("normalizes media types and rejects competing successful bodies", () => {
    const normalized = operation({
      "x-typescript-fetch-sse": true,
      responses: {
        "200": {
          content: {
            "Text/Event-Stream; charset=utf-8":
              operation().responses["200"].content["text/event-stream"],
          },
        },
      },
    });
    expect(() => assertSseContracts(document(normalized))).not.toThrow();

    const competing = structuredClone(normalized) as Record<string, any>;
    competing.responses["200"].content["application/json"] = {
      schema: { type: "object" },
    };
    expect(() => assertSseContracts(document(competing))).toThrowError(
      /competing media type/,
    );
  });

  it("rejects cyclic references and misplaced parameter markers", () => {
    const cyclic = document({}) as Record<string, any>;
    cyclic.paths["/events"] = { $ref: "#/components/pathItems/loop" };
    cyclic.components.pathItems = {
      loop: { $ref: "#/components/pathItems/loop" },
    };
    expect(() => assertSseContracts(cyclic)).toThrowError(
      /unresolved or cyclic/,
    );

    const misplaced = operation({
      "x-typescript-fetch-sse": true,
      parameters: [
        {
          name: "until",
          in: "header",
          "x-typescript-fetch-sse-terminal": true,
        },
      ],
    });
    expect(() => assertSseContracts(document(misplaced))).toThrowError(
      /only valid on query parameters/,
    );

    const misplacedInitialCursor = operation({
      "x-typescript-fetch-sse": true,
      parameters: [
        {
          name: "since",
          in: "header",
          "x-typescript-fetch-sse-initial-cursor": true,
        },
      ],
    });
    expect(() =>
      assertSseContracts(document(misplacedInitialCursor)),
    ).toThrowError(/x-typescript-fetch-sse-initial-cursor.*only valid on query/);
  });

  it("validates x-typescript-fetch-sse-initial-cursor on query parameters and rejects it on non-SSE ops", () => {
    const valid = operation({
      "x-typescript-fetch-sse": true,
      parameters: [
        {
          name: "since",
          in: "query",
          schema: { type: "string" },
          "x-typescript-fetch-sse-initial-cursor": true,
        },
      ],
    });
    expect(() => assertSseContracts(document(valid))).not.toThrow();

    const nonSse = {
      ...operation(),
      responses: { "200": { content: { "application/json": {} } } },
      parameters: [
        {
          name: "since",
          in: "query",
          schema: { type: "string" },
          "x-typescript-fetch-sse-initial-cursor": true,
        },
      ],
    };
    expect(() => assertSseContracts(document(nonSse))).toThrowError(
      /SSE parameter extensions require x-typescript-fetch-sse: true/,
    );
  });

  it("requires x-ts-strict-sse-model across SSE item, discriminator-mapped, and nested oneOf schemas", () => {
    const missingTopLevel = document(
      operation({ "x-typescript-fetch-sse": true }),
    ) as Record<string, any>;
    delete missingTopLevel.components.schemas.Event["x-ts-strict-sse-model"];
    expect(() => assertSseContracts(missingTopLevel)).toThrowError(
      /missing x-ts-strict-sse-model: true/,
    );

    const discriminated = document(
      operation({ "x-typescript-fetch-sse": true }),
    ) as Record<string, any>;
    discriminated.components.schemas = {
      Event: {
        discriminator: {
          propertyName: "event_type",
          mapping: {
            a: "#/components/schemas/EventA",
            b: "#/components/schemas/EventB",
          },
        },
        oneOf: [
          { $ref: "#/components/schemas/EventA" },
          { $ref: "#/components/schemas/EventB" },
        ],
      },
      EventA: { type: "object", "x-ts-strict-sse-model": true },
      EventB: { type: "object" },
    };
    expect(() => assertSseContracts(discriminated)).toThrowError(
      /Event\[b\].*missing x-ts-strict-sse-model: true/,
    );
    discriminated.components.schemas.EventB["x-ts-strict-sse-model"] = true;
    expect(() => assertSseContracts(discriminated)).not.toThrow();

    const nestedOneOf = document(
      operation({ "x-typescript-fetch-sse": true }),
    ) as Record<string, any>;
    nestedOneOf.components.schemas = {
      Event: {
        type: "object",
        "x-ts-strict-sse-model": true,
        allOf: [
          {
            type: "object",
            properties: {
              details: {
                "x-ts-strict-sse-model": true,
                oneOf: [{ $ref: "#/components/schemas/NestedUnion" }],
              },
              items: {
                type: "array",
                items: { $ref: "#/components/schemas/ArrayLeaf" },
              },
            },
          },
        ],
      },
      NestedUnion: {
        oneOf: [{ $ref: "#/components/schemas/Leaf" }],
      },
      Leaf: { type: "object" },
      ArrayLeaf: { type: "object" },
    };
    expect(() => assertSseContracts(nestedOneOf)).toThrowError(
      /NestedUnion.*missing x-ts-strict-sse-model: true/,
    );
    nestedOneOf.components.schemas.NestedUnion["x-ts-strict-sse-model"] = true;
    expect(() => assertSseContracts(nestedOneOf)).toThrowError(
      /Leaf.*missing x-ts-strict-sse-model: true/,
    );
    nestedOneOf.components.schemas.Leaf["x-ts-strict-sse-model"] = true;
    expect(() => assertSseContracts(nestedOneOf)).toThrowError(
      /ArrayLeaf.*missing x-ts-strict-sse-model: true/,
    );
    nestedOneOf.components.schemas.ArrayLeaf["x-ts-strict-sse-model"] = true;
    expect(() => assertSseContracts(nestedOneOf)).not.toThrow();
  });

  it("fails closed on unsupported strict SSE OpenAPI constructs", () => {
    const withEventSchema = (eventSchema: Record<string, unknown>, extraSchemas?: Record<string, unknown>) => {
      const doc = document(
        operation({ "x-typescript-fetch-sse": true }),
      ) as Record<string, any>;
      doc.components.schemas = {
        Event: eventSchema,
        ...extraSchemas,
      };
      return doc;
    };

    // Schema-level and property-level anyOf
    expect(() =>
      assertSseContracts(
        withEventSchema(
          {
            "x-ts-strict-sse-model": true,
            anyOf: [{ $ref: "#/components/schemas/Leaf" }],
          },
          { Leaf: { type: "object", "x-ts-strict-sse-model": true } },
        ),
      ),
    ).toThrowError(/unsupported anyOf union/);

    expect(() =>
      assertSseContracts(
        withEventSchema(
          {
            type: "object",
            "x-ts-strict-sse-model": true,
            properties: {
              payload: {
                anyOf: [{ $ref: "#/components/schemas/Leaf" }],
              },
            },
          },
          { Leaf: { type: "object", "x-ts-strict-sse-model": true } },
        ),
      ),
    ).toThrowError(/unsupported anyOf union/);

    // additionalProperties: true and schema map fail closed, while false is permitted
    expect(() =>
      assertSseContracts(
        withEventSchema({
          type: "object",
          "x-ts-strict-sse-model": true,
          additionalProperties: true,
        }),
      ),
    ).toThrowError(/unsupported additionalProperties/);

    expect(() =>
      assertSseContracts(
        withEventSchema({
          type: "object",
          "x-ts-strict-sse-model": true,
          properties: {
            tags: {
              type: "object",
              additionalProperties: { type: "string" },
            },
          },
        }),
      ),
    ).toThrowError(/unsupported additionalProperties/);

    expect(() =>
      assertSseContracts(
        withEventSchema({
          type: "object",
          "x-ts-strict-sse-model": true,
          additionalProperties: false,
          properties: {
            id: { type: "string" },
          },
        }),
      ),
    ).not.toThrow();

    // Inline free-form object property fails closed
    expect(() =>
      assertSseContracts(
        withEventSchema({
          type: "object",
          "x-ts-strict-sse-model": true,
          properties: {
            meta: { type: "object" },
          },
        }),
      ),
    ).toThrowError(/unsupported inline free-form object schema/);

    // Unresolved property, allOf, and oneOf $refs fail closed
    expect(() =>
      assertSseContracts(
        withEventSchema({
          type: "object",
          "x-ts-strict-sse-model": true,
          properties: {
            missing: { $ref: "#/components/schemas/DoesNotExist" },
          },
        }),
      ),
    ).toThrowError(/unresolved or cyclic/);

    expect(() =>
      assertSseContracts(
        withEventSchema({
          type: "object",
          "x-ts-strict-sse-model": true,
          allOf: [{ $ref: "#/components/schemas/DoesNotExist" }],
        }),
      ),
    ).toThrowError(/unresolved or cyclic/);

    expect(() =>
      assertSseContracts(
        withEventSchema({
          "x-ts-strict-sse-model": true,
          oneOf: [{ $ref: "#/components/schemas/DoesNotExist" }],
        }),
      ),
    ).toThrowError(/unresolved or cyclic/);

    // Non-composite oneOf variant fails closed
    expect(() =>
      assertSseContracts(
        withEventSchema({
          "x-ts-strict-sse-model": true,
          oneOf: [{ type: "string" }],
        }),
      ),
    ).toThrowError(/must be a composite object model/);

    // uniqueItems: true (Set) fails closed
    expect(() =>
      assertSseContracts(
        withEventSchema(
          {
            type: "object",
            "x-ts-strict-sse-model": true,
            properties: {
              items: {
                type: "array",
                uniqueItems: true,
                items: { $ref: "#/components/schemas/Leaf" },
              },
            },
          },
          { Leaf: { type: "object", "x-ts-strict-sse-model": true } },
        ),
      ),
    ).toThrowError(/unsupported uniqueItems/);

    // Non-composite and missing array items fail closed
    expect(() =>
      assertSseContracts(
        withEventSchema({
          type: "object",
          "x-ts-strict-sse-model": true,
          properties: {
            labels: {
              type: "array",
              items: { type: "string" },
            },
          },
        }),
      ),
    ).toThrowError(/unsupported non-composite items schema/);

    expect(() =>
      assertSseContracts(
        withEventSchema({
          type: "object",
          "x-ts-strict-sse-model": true,
          properties: {
            untyped: {
              type: "array",
            },
          },
        }),
      ),
    ).toThrowError(/missing or unresolved items schema/);

    // Required nullable properties fail closed; optional nullable properties remain allowed
    expect(() =>
      assertSseContracts(
        withEventSchema({
          type: "object",
          "x-ts-strict-sse-model": true,
          required: ["note"],
          properties: {
            note: { type: "string", nullable: true },
          },
        }),
      ),
    ).toThrowError(/required SSE property .* is nullable/);

    expect(() =>
      assertSseContracts(
        withEventSchema({
          type: "object",
          "x-ts-strict-sse-model": true,
          required: ["note"],
          properties: {
            note: { type: ["string", "null"] },
          },
        }),
      ),
    ).toThrowError(/required SSE property .* is nullable/);

    expect(() =>
      assertSseContracts(
        withEventSchema({
          type: "object",
          "x-ts-strict-sse-model": true,
          properties: {
            note: { type: "string", nullable: true },
          },
        }),
      ),
    ).not.toThrow();
  });

  it("rejects unsafe server URL components", () => {
    for (const url of [
      "https://user@example.com",
      "https://stream.example.com?token=x",
      "https://stream.example.com/#fragment",
      "https://stream.example.com/'unsafe",
    ]) {
      expect(() =>
        assertSseContracts(
          document(
            operation({
              "x-typescript-fetch-sse": true,
              servers: [{ url }],
            }),
          ),
        ),
      ).toThrowError(/must use a concrete HTTPS URL/);
    }
  });

  it("validates x-typescript-fetch-sse-idle-timeout-ms as a positive 32-bit integer on SSE operations", () => {
    expect(() =>
      assertSseContracts(
        document(
          operation({
            "x-typescript-fetch-sse": true,
            "x-typescript-fetch-sse-idle-timeout-ms": 45_000,
          }),
        ),
      ),
    ).not.toThrow();

    for (const badValue of [0, -1, 1.5, 0x80000000, "45000"]) {
      expect(() =>
        assertSseContracts(
          document(
            operation({
              "x-typescript-fetch-sse": true,
              "x-typescript-fetch-sse-idle-timeout-ms": badValue,
            }),
          ),
        ),
      ).toThrowError(/x-typescript-fetch-sse-idle-timeout-ms must be a positive 32-bit integer/);
    }

    const nonSse = {
      ...operation(),
      responses: { "200": { content: { "application/json": {} } } },
      "x-typescript-fetch-sse-idle-timeout-ms": 45_000,
    };
    expect(() => assertSseContracts(document(nonSse))).toThrowError(
      /requires x-typescript-fetch-sse: true/,
    );
  });

  it("enforces x-ts-activity-event-v2 and x-ts-activity-event-v2-details placement and NTA variant pin", () => {
    const marketDataDoc = document(
      operation({ "x-typescript-fetch-sse": true }),
    ) as Record<string, any>;
    marketDataDoc.servers = [
      { url: "https://data.alpaca.markets" },
      { url: "https://data.sandbox.alpaca.markets" },
    ];
    marketDataDoc.components.schemas.Event["x-ts-activity-event-v2"] = true;
    expect(() =>
      assertSseContracts(marketDataDoc, "market-data"),
    ).toThrowError(/x-ts-activity-event-v2 is only supported on the trading target/);

    const misplacedDetails = document(
      operation({ "x-typescript-fetch-sse": true }),
    ) as Record<string, any>;
    misplacedDetails.components.schemas.Event.properties = {
      details: {
        type: "object",
        "x-ts-strict-sse-model": true,
        "x-ts-activity-event-v2-details": true,
      },
    };
    expect(() => assertSseContracts(misplacedDetails, "trading")).toThrowError(
      /x-ts-activity-event-v2-details is not allowed at Event\.properties\.details/,
    );

    const driftedNta = document(
      operation({
        "x-typescript-fetch-sse": true,
        responses: {
          "200": {
            content: {
              "text/event-stream": {
                schema: {
                  type: "array",
                  items: { $ref: "#/components/schemas/ActivityEventV2" },
                },
              },
            },
          },
        },
      }),
    ) as Record<string, any>;
    driftedNta.components.schemas = {
      ActivityEventV2: {
        type: "object",
        "x-ts-strict-sse-model": true,
        "x-ts-activity-event-v2": true,
        required: ["activity_type", "details"],
        properties: {
          activity_type: { type: "string" },
          activity_subtype: { type: "string" },
          details: {
            "x-ts-strict-sse-model": true,
            "x-ts-activity-event-v2-details": true,
            oneOf: [
              { $ref: "#/components/schemas/ActivityV2DetailTRD" },
              { $ref: "#/components/schemas/ActivityV2DetailNTA" },
            ],
          },
        },
      },
      ActivityV2DetailTRD: {
        type: "object",
        "x-ts-strict-sse-model": true,
      },
      ActivityV2DetailNTA: {
        "x-ts-strict-sse-model": true,
        "x-ts-variant-dispatch-oneof": true,
        oneOf: [{ $ref: "#/components/schemas/FEEActivityV2" }],
      },
      FEEActivityV2: {
        type: "object",
        "x-ts-strict-sse-model": true,
      },
    };
    expect(() => assertSseContracts(driftedNta, "trading")).toThrowError(
      /ActivityV2DetailNTA\.oneOf variants drifted/,
    );

    delete driftedNta.components.schemas.ActivityV2DetailNTA[
      "x-ts-variant-dispatch-oneof"
    ];
    expect(() => assertSseContracts(driftedNta, "trading")).toThrowError(
      /ActivityV2DetailNTA must remain a oneOf schema marked with x-ts-variant-dispatch-oneof: true/,
    );

    const misplacedDispatch = document(
      operation({ "x-typescript-fetch-sse": true }),
    ) as Record<string, any>;
    misplacedDispatch.components.schemas.Event["x-ts-variant-dispatch-oneof"] =
      true;
    expect(() => assertSseContracts(misplacedDispatch, "trading")).toThrowError(
      /x-ts-variant-dispatch-oneof is not allowed at Event/,
    );
  });
});
