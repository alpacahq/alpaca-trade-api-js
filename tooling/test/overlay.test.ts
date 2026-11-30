import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { applyOverlay, OverlayDriftError } from "../src/overlay.js";

describe("applyOverlay", () => {
  it("applies add patches without mutating the input", () => {
    const input = { components: { schemas: { A: {} } } };
    const out = applyOverlay(input, [
      { op: "add", path: "/components/schemas/A/x-ts-passthrough", value: true },
    ]) as typeof input & { components: { schemas: { A: { "x-ts-passthrough"?: boolean } } } };
    expect(out.components.schemas.A["x-ts-passthrough"]).toBe(true);
    expect((input.components.schemas.A as Record<string, unknown>)["x-ts-passthrough"]).toBeUndefined();
  });

  it("throws OverlayDriftError when a target path is missing", () => {
    expect(() =>
      applyOverlay({}, [
        { op: "replace", path: "/paths/~1z/get/parameters/0/schema", value: {} },
      ]),
    ).toThrow(OverlayDriftError);
  });

  it("drift error names the offending op + path", () => {
    try {
      applyOverlay({}, [{ op: "replace", path: "/nope", value: 1 }]);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(OverlayDriftError);
      expect((err as OverlayDriftError).message).toMatch(/overlay drift/);
      expect((err as OverlayDriftError).message).toContain("/nope");
    }
  });

  it("rejects reordered trading SSE terminal parameters", () => {
    const root = resolve(import.meta.dirname, "..");
    const spec = JSON.parse(
      readFileSync(resolve(root, "specs/trading-api.json"), "utf8"),
    );
    const overlay = JSON.parse(
      readFileSync(resolve(root, "overlays/trading.patch.json"), "utf8"),
    );
    const parameters =
      spec.paths["/v2beta1/events/activities"].get.parameters;
    [parameters[1], parameters[2]] = [parameters[2], parameters[1]];

    expect(() => applyOverlay(spec, overlay)).toThrowError(
      expect.objectContaining({
        name: "OverlayDriftError",
        message: expect.stringContaining(
          "/paths/~1v2beta1~1events~1activities/get/parameters/1/name",
        ),
      }),
    );
  });

  it("keeps the corporate-action event count aligned with its mapping", () => {
    const root = resolve(import.meta.dirname, "..");
    const spec = JSON.parse(
      readFileSync(resolve(root, "specs/market-data-api.json"), "utf8"),
    );
    const overlay = JSON.parse(
      readFileSync(resolve(root, "overlays/market-data.patch.json"), "utf8"),
    );
    const output = applyOverlay(spec, overlay) as typeof spec;
    const eventSchema =
      output.components.schemas.corporate_action_event;
    const variantCount = Object.keys(eventSchema.discriminator.mapping).length;

    expect(variantCount).toBe(16);
    expect(eventSchema.description).toContain(
      `${variantCount} per-type schemas`,
    );
  });

  it("preserves Stock v3 response timestamps as full-precision strings", () => {
    const root = resolve(import.meta.dirname, "..");
    const spec = JSON.parse(
      readFileSync(resolve(root, "specs/market-data-api.json"), "utf8"),
    );
    const overlay = JSON.parse(
      readFileSync(resolve(root, "overlays/market-data.patch.json"), "utf8"),
    );
    const output = applyOverlay(spec, overlay) as typeof spec;
    const schemas = output.components.schemas;
    const timestampSchemaNames = Object.entries(spec.components.schemas)
      .filter(
        ([name, schema]: [string, any]) =>
          name.startsWith("stock_v3_") &&
          schema.properties?.t?.$ref === "#/components/schemas/timestamp",
      )
      .map(([name]) => name);

    expect(timestampSchemaNames).not.toHaveLength(0);
    for (const schemaName of timestampSchemaNames) {
      expect(schemas[schemaName].properties.t).toEqual({
        description: "Timestamp in RFC-3339 format with nanosecond precision.",
        type: "string",
      });
    }
  });

  it("rejects drift in the shared timestamp schema", () => {
    const root = resolve(import.meta.dirname, "..");
    const spec = JSON.parse(
      readFileSync(resolve(root, "specs/market-data-api.json"), "utf8"),
    );
    const overlay = JSON.parse(
      readFileSync(resolve(root, "overlays/market-data.patch.json"), "utf8"),
    );
    spec.components.schemas.timestamp.format = "date";

    expect(() => applyOverlay(spec, overlay)).toThrowError(
      expect.objectContaining({
        name: "OverlayDriftError",
        message: expect.stringContaining("/components/schemas/timestamp"),
      }),
    );
  });

  it("marks every Stock v3 map-of-array field for nested conversion", () => {
    const root = resolve(import.meta.dirname, "..");
    const spec = JSON.parse(
      readFileSync(resolve(root, "specs/market-data-api.json"), "utf8"),
    );
    const overlay = JSON.parse(
      readFileSync(resolve(root, "overlays/market-data.patch.json"), "utf8"),
    );
    const output = applyOverlay(spec, overlay) as typeof spec;
    const schemas = output.components.schemas;
    const mapArrayFields = Object.entries(spec.components.schemas).flatMap(
      ([schemaName, schema]: [string, any]) => {
        if (!schemaName.startsWith("stock_v3_")) return [];
        return Object.entries(schema.properties ?? {}).flatMap(
          ([propertyName, property]: [string, any]) => {
            const itemRef = property.additionalProperties?.items?.$ref;
            if (
              typeof itemRef !== "string" ||
              !itemRef.startsWith("#/components/schemas/stock_v3_")
            ) {
              return [];
            }
            const itemSchemaName = itemRef.split("/").at(-1) as string;
            const modelName = itemSchemaName
              .split("_")
              .map((part) => `${part[0].toUpperCase()}${part.slice(1)}`)
              .join("");
            return [{ schemaName, propertyName, modelName }];
          },
        );
      },
    );

    expect(mapArrayFields).not.toHaveLength(0);
    for (const { schemaName, propertyName, modelName } of mapArrayFields) {
      expect(
        schemas[schemaName].properties[propertyName]["x-ts-map-array-model"],
      ).toBe(modelName);
    }

    const objectMapFields = Object.entries(spec.components.schemas).flatMap(
      ([schemaName, schema]: [string, any]) => {
        if (!schemaName.startsWith("stock_v3_")) return [];
        return Object.entries(schema.properties ?? {}).flatMap(
          ([propertyName, property]: [string, any]) =>
            typeof property.additionalProperties?.$ref === "string"
              ? [{ schemaName, propertyName }]
              : [],
        );
      },
    );

    expect(objectMapFields).not.toHaveLength(0);
    for (const { schemaName, propertyName } of objectMapFields) {
      expect(
        schemas[schemaName].properties[propertyName]["x-ts-map-array-model"],
      ).toBeUndefined();
    }
  });

  it("marks Account.account_number as preserving explicit null", () => {
    const root = resolve(import.meta.dirname, "..");
    const spec = JSON.parse(
      readFileSync(resolve(root, "specs/trading-api.json"), "utf8"),
    );
    const overlay = JSON.parse(
      readFileSync(resolve(root, "overlays/trading.patch.json"), "utf8"),
    );
    const output = applyOverlay(spec, overlay) as typeof spec;

    expect(
      output.components.schemas.Account.properties.account_number[
        "x-ts-preserve-explicit-null"
      ],
    ).toBe(true);
  });
});
