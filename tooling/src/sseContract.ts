const HTTP_METHODS = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);

const SSE_MARKER = "x-typescript-fetch-sse";
const SSE_RECONNECT = "x-typescript-fetch-sse-reconnect";
const SSE_INITIAL_CURSOR_PARAM = "x-typescript-fetch-sse-initial-cursor";
const SSE_TERMINAL_PARAM = "x-typescript-fetch-sse-terminal";
const SSE_LAST_EVENT_ID_PARAM = "x-typescript-fetch-sse-last-event-id";
const SSE_SANDBOX_SERVER_INDEX =
  "x-typescript-fetch-sse-sandbox-server-index";
const SSE_IDLE_TIMEOUT_MS = "x-typescript-fetch-sse-idle-timeout-ms";
const STRICT_SSE_MODEL = "x-ts-strict-sse-model";
const ACTIVITY_EVENT_V2 = "x-ts-activity-event-v2";
const ACTIVITY_EVENT_V2_DETAILS = "x-ts-activity-event-v2-details";
const VARIANT_DISPATCH_ONEOF = "x-ts-variant-dispatch-oneof";
const MAX_TIMEOUT_MS = 0x7fffffff;
const SSE_EXTENSIONS = [
  SSE_MARKER,
  SSE_RECONNECT,
  SSE_SANDBOX_SERVER_INDEX,
  SSE_IDLE_TIMEOUT_MS,
] as const;

const EXPECTED_ACTIVITY_V2_DETAIL_NTA_VARIANTS = new Set([
  "AcatcActivityV2",
  "AcatsActivityV2",
  "CDIVActivityV2",
  "CGDActivityV2",
  "CSWActivityV2",
  "DIVNRAActivityV2",
  "DIVSPDActivityV2",
  "DIVWHActivityV2",
  "ExchangeOfferActivityV2",
  "FEEActivityV2",
  "FOPTActivityV2",
  "FXTRDActivityV2",
  "FixedIncomeInterestActivityV2",
  "FixedIncomeRedemptionActivityV2",
  "ForwardSplitActivityV2",
  "JNLCActivityV2",
  "JNLSActivityV2",
  "MAActivityV2",
  "MEMActivityV2",
  "NCActivityV2",
  "OCTActivityV2",
  "OPASNActivityV2",
  "OPCSHActivityV2",
  "OPEXCActivityV2",
  "OPEXPActivityV2",
  "OPTRDActivityV2",
  "OpcaCDIVActivityV2",
  "OpcaCGDActivityV2",
  "OpcaFSPLITActivityV2",
  "OpcaMAActivityV2",
  "OpcaNCActivityV2",
  "OpcaRSPLITActivityV2",
  "OpcaSDIVActivityV2",
  "OpcaSPINActivityV2",
  "OpcaUSPLITActivityV2",
  "REOActivityV2",
  "ReverseSplitActivityV2",
  "RightsDistributionActivityV2",
  "RightsSubscriptionElectionActivityV2",
  "SDIVActivityV2",
  "SpinoffActivityV2",
  "TenderOfferActivityV2",
  "UnitSplitActivityV2",
  "WRMActivityV2",
  "WarrantExerciseElectionActivityV2",
]);

type JsonObject = Record<string, unknown>;
export type SseTarget = "trading" | "market-data";

const RUNTIME_FALLBACK_SERVERS: Record<SseTarget, readonly string[]> = {
  trading: [
    "https://paper-api.alpaca.markets",
    "https://api.alpaca.markets",
  ],
  "market-data": [
    "https://data.alpaca.markets",
    "https://data.sandbox.alpaca.markets",
  ],
};

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function resolveLocalRef(root: JsonObject, value: unknown): JsonObject | undefined {
  let item = object(value);
  const seen = new Set<string>();
  while (item && typeof item.$ref === "string") {
    const ref = item.$ref;
    if (!ref.startsWith("#/") || seen.has(ref)) return undefined;
    seen.add(ref);
    let current: unknown = root;
    for (const encodedSegment of ref.slice(2).split("/")) {
      const segment = encodedSegment.replace(/~1/g, "/").replace(/~0/g, "~");
      current = object(current)?.[segment];
    }
    item = object(current);
  }
  return item;
}

function normalizedMediaType(value: string): string {
  return value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function operationLabel(method: string, path: string, operation: JsonObject): string {
  const id =
    typeof operation.operationId === "string"
      ? ` (${operation.operationId})`
      : "";
  return `${method.toUpperCase()} ${path}${id}`;
}

function fail(label: string, message: string): never {
  throw new Error(`Invalid SSE generation contract for ${label}: ${message}`);
}

function isCompositeSseModel(schema: JsonObject): boolean {
  if (Array.isArray(schema.enum)) return false;
  return (
    schema.type === "object" ||
    object(schema.properties) !== undefined ||
    Array.isArray(schema.allOf) ||
    Array.isArray(schema.oneOf) ||
    Array.isArray(schema.anyOf)
  );
}

function isInlineFreeFormObjectSchema(
  rawSchema: unknown,
  resolved: JsonObject,
): boolean {
  const ref = object(rawSchema)?.$ref;
  return (
    typeof ref !== "string" &&
    resolved.type === "object" &&
    object(resolved.properties) === undefined &&
    !Array.isArray(resolved.allOf) &&
    !Array.isArray(resolved.oneOf) &&
    !Array.isArray(resolved.anyOf) &&
    resolved[ACTIVITY_EVENT_V2_DETAILS] !== true
  );
}

function isNullableSchema(rawSchema: unknown, resolved: JsonObject): boolean {
  return (
    resolved.nullable === true ||
    object(rawSchema)?.nullable === true ||
    (Array.isArray(resolved.type) && resolved.type.includes("null"))
  );
}

function assertStrictSseSchema(
  root: JsonObject,
  label: string,
  rawSchema: unknown,
  schemaLabel: string,
  visited = new Set<JsonObject>(),
): void {
  const schema = resolveLocalRef(root, rawSchema);
  if (!schema) {
    fail(label, `SSE schema ${schemaLabel} is unresolved or cyclic`);
  }
  if (visited.has(schema)) return;
  visited.add(schema);

  if (Array.isArray(schema.anyOf)) {
    fail(label, `SSE schema ${schemaLabel} uses unsupported anyOf union`);
  }

  const discriminator = object(schema.discriminator);
  const mapping = object(discriminator?.mapping);
  if (mapping && Object.keys(mapping).length > 0) {
    for (const [key, ref] of Object.entries(mapping)) {
      if (typeof ref !== "string") {
        fail(
          label,
          `discriminator mapping ${key} on ${schemaLabel} must be a schema $ref`,
        );
      }
      assertStrictSseSchema(
        root,
        label,
        { $ref: ref },
        `${schemaLabel}[${key}]`,
        visited,
      );
    }
    return;
  }

  if (schema[STRICT_SSE_MODEL] !== true) {
    fail(label, `SSE schema ${schemaLabel} is missing ${STRICT_SSE_MODEL}: true`);
  }

  const requiredProperties = collectObjectProperties(root, schema).required;
  const seenAncestors = new Set<JsonObject>();
  const walkProperties = (
    container: JsonObject,
    containerLabel: string,
  ): void => {
    if (seenAncestors.has(container)) return;
    seenAncestors.add(container);

    if (Array.isArray(container.anyOf)) {
      fail(label, `SSE schema ${containerLabel} uses unsupported anyOf union`);
    }
    if (
      container.additionalProperties === true ||
      object(container.additionalProperties) !== undefined
    ) {
      fail(
        label,
        `SSE schema ${containerLabel} uses unsupported additionalProperties map/free-form schema`,
      );
    }

    if (Array.isArray(container.oneOf)) {
      for (const [index, rawVariant] of container.oneOf.entries()) {
        const variantRef = object(rawVariant)?.$ref;
        const refName =
          typeof variantRef === "string"
            ? variantRef
            : `${containerLabel}.oneOf[${index}]`;
        const variant = resolveLocalRef(root, rawVariant);
        if (!variant) {
          fail(label, `SSE schema ${refName} is unresolved or cyclic`);
        }
        if (!isCompositeSseModel(variant)) {
          fail(
            label,
            `SSE schema ${refName} must be a composite object model for strict oneOf validation`,
          );
        }
        assertStrictSseSchema(root, label, variant, refName, visited);
      }
    }

    const properties = object(container.properties);
    for (const [propName, rawProp] of Object.entries(properties ?? {})) {
      const propRef = object(rawProp)?.$ref;
      const propLabel =
        typeof propRef === "string"
          ? propRef
          : `${containerLabel}.properties.${propName}`;
      const prop = resolveLocalRef(root, rawProp);
      if (!prop) {
        fail(label, `SSE schema ${propLabel} is unresolved or cyclic`);
      }
      if (
        requiredProperties.has(propName) &&
        isNullableSchema(rawProp, prop)
      ) {
        fail(
          label,
          `required SSE property ${containerLabel}.properties.${propName} is nullable, which is not supported by strict SSE validation`,
        );
      }
      if (prop.uniqueItems === true) {
        fail(
          label,
          `SSE property ${propLabel} uses unsupported uniqueItems set schema`,
        );
      }
      if (Array.isArray(prop.anyOf)) {
        fail(label, `SSE schema ${propLabel} uses unsupported anyOf union`);
      }
      if (
        prop.additionalProperties === true ||
        object(prop.additionalProperties) !== undefined
      ) {
        fail(
          label,
          `SSE schema ${propLabel} uses unsupported additionalProperties map/free-form schema`,
        );
      }
      if (isInlineFreeFormObjectSchema(rawProp, prop)) {
        fail(
          label,
          `SSE property ${propLabel} uses unsupported inline free-form object schema`,
        );
      }
      if (isCompositeSseModel(prop)) {
        assertStrictSseSchema(root, label, prop, propLabel, visited);
      } else if (prop.type === "array") {
        const rawItems = prop.items;
        const itemRef = object(rawItems)?.$ref;
        const itemLabel =
          typeof itemRef === "string" ? itemRef : `${propLabel}.items`;
        const item = resolveLocalRef(root, rawItems);
        if (!item) {
          fail(
            label,
            `SSE array property ${propLabel} has missing or unresolved items schema`,
          );
        }
        if (Array.isArray(item.anyOf)) {
          fail(label, `SSE schema ${itemLabel} uses unsupported anyOf union`);
        }
        if (
          item.additionalProperties === true ||
          object(item.additionalProperties) !== undefined
        ) {
          fail(
            label,
            `SSE schema ${itemLabel} uses unsupported additionalProperties map/free-form schema`,
          );
        }
        if (isInlineFreeFormObjectSchema(rawItems, item)) {
          fail(
            label,
            `SSE array property ${propLabel} uses unsupported inline free-form object items schema`,
          );
        }
        if (!isCompositeSseModel(item)) {
          fail(
            label,
            `SSE array property ${propLabel} uses unsupported non-composite items schema`,
          );
        }
        assertStrictSseSchema(root, label, item, itemLabel, visited);
      }
    }
    if (Array.isArray(container.allOf)) {
      for (const [index, rawBranch] of container.allOf.entries()) {
        const branchRef = object(rawBranch)?.$ref;
        const branchLabel =
          typeof branchRef === "string"
            ? branchRef
            : `${containerLabel}.allOf[${index}]`;
        const branch = resolveLocalRef(root, rawBranch);
        if (!branch) {
          fail(label, `SSE schema ${branchLabel} is unresolved or cyclic`);
        }
        walkProperties(branch, branchLabel);
      }
    }
  };

  walkProperties(schema, schemaLabel);
}

function collectObjectProperties(
  root: JsonObject,
  rawSchema: unknown,
  out: Map<string, JsonObject> = new Map(),
  required: Set<string> = new Set(),
  visited: Set<JsonObject> = new Set(),
): { properties: Map<string, JsonObject>; required: Set<string> } {
  const schema = resolveLocalRef(root, rawSchema);
  if (!schema || visited.has(schema)) return { properties: out, required };
  visited.add(schema);
  if (Array.isArray(schema.required)) {
    for (const name of schema.required) {
      if (typeof name === "string") required.add(name);
    }
  }
  const properties = object(schema.properties);
  for (const [name, rawProp] of Object.entries(properties ?? {})) {
    const prop = resolveLocalRef(root, rawProp);
    if (prop) out.set(name, prop);
  }
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      collectObjectProperties(root, branch, out, required, visited);
    }
  }
  return { properties: out, required };
}

function assertActivityEventV2Contract(
  root: JsonObject,
  target: SseTarget,
  seenActivityEventV2SseItem: boolean,
): void {
  const schemas = object(object(root.components)?.schemas) ?? {};
  const markedEnvelope = Object.entries(schemas).filter(
    ([, value]) => object(value)?.[ACTIVITY_EVENT_V2] !== undefined,
  );

  // Reject misplaced details markers anywhere outside ActivityEventV2.details.
  const scanForDetailsMarker = (
    node: unknown,
    pathLabel: string,
    seen: Set<unknown> = new Set(),
  ): void => {
    const rec = object(node);
    if (!rec || seen.has(rec)) return;
    seen.add(rec);
    if (
      rec[ACTIVITY_EVENT_V2_DETAILS] !== undefined &&
      pathLabel !== "ActivityEventV2.allOf[1].properties.details" &&
      pathLabel !== "ActivityEventV2.properties.details"
    ) {
      fail(
        "ActivityEventV2 contract",
        `${ACTIVITY_EVENT_V2_DETAILS} is not allowed at ${pathLabel}`,
      );
    }
    if (
      rec[VARIANT_DISPATCH_ONEOF] !== undefined &&
      (target !== "trading" || pathLabel !== "ActivityV2DetailNTA")
    ) {
      fail(
        "ActivityEventV2 contract",
        `${VARIANT_DISPATCH_ONEOF} is not allowed at ${pathLabel}`,
      );
    }
    for (const [key, value] of Object.entries(rec)) {
      if (Array.isArray(value)) {
        value.forEach((item, index) =>
          scanForDetailsMarker(item, `${pathLabel}.${key}[${index}]`, seen),
        );
      } else if (object(value)) {
        scanForDetailsMarker(value, `${pathLabel}.${key}`, seen);
      }
    }
  };
  for (const [schemaName, schemaValue] of Object.entries(schemas)) {
    scanForDetailsMarker(schemaValue, schemaName);
  }

  if (target !== "trading") {
    if (markedEnvelope.length > 0) {
      fail(
        "ActivityEventV2 contract",
        `${ACTIVITY_EVENT_V2} is only supported on the trading target`,
      );
    }
    return;
  }

  if (markedEnvelope.length === 0 && !seenActivityEventV2SseItem) {
    return;
  }
  if (markedEnvelope.length !== 1 || markedEnvelope[0]?.[0] !== "ActivityEventV2") {
    fail(
      "ActivityEventV2 contract",
      `expected ${ACTIVITY_EVENT_V2}: true on ActivityEventV2`,
    );
  }

  const envelope = object(markedEnvelope[0][1])!;
  if (
    envelope[ACTIVITY_EVENT_V2] !== true ||
    envelope[STRICT_SSE_MODEL] !== true
  ) {
    fail(
      "ActivityEventV2 contract",
      `ActivityEventV2 must set both ${ACTIVITY_EVENT_V2}: true and ${STRICT_SSE_MODEL}: true`,
    );
  }

  const { properties, required } = collectObjectProperties(root, envelope);
  const activityType = properties.get("activity_type");
  if (activityType?.type !== "string" || !required.has("activity_type")) {
    fail(
      "ActivityEventV2 contract",
      "ActivityEventV2.activity_type must remain a required string",
    );
  }
  const activitySubtype = properties.get("activity_subtype");
  if (activitySubtype?.type !== "string") {
    fail(
      "ActivityEventV2 contract",
      "ActivityEventV2.activity_subtype must remain a string",
    );
  }

  const details = properties.get("details");
  if (
    !details ||
    !required.has("details") ||
    details[ACTIVITY_EVENT_V2_DETAILS] !== true ||
    details[STRICT_SSE_MODEL] !== true ||
    !Array.isArray(details.oneOf)
  ) {
    fail(
      "ActivityEventV2 contract",
      `ActivityEventV2.details must be a required oneOf marked with ${ACTIVITY_EVENT_V2_DETAILS}: true and ${STRICT_SSE_MODEL}: true`,
    );
  }
  const detailRefs = new Set(
    details.oneOf
      .map((item) => object(item)?.$ref)
      .filter((ref): ref is string => typeof ref === "string"),
  );
  if (
    detailRefs.size !== 2 ||
    !detailRefs.has("#/components/schemas/ActivityV2DetailTRD") ||
    !detailRefs.has("#/components/schemas/ActivityV2DetailNTA")
  ) {
    fail(
      "ActivityEventV2 contract",
      `ActivityEventV2.details.oneOf must reference ActivityV2DetailTRD and ActivityV2DetailNTA`,
    );
  }

  const nta = object(schemas.ActivityV2DetailNTA);
  if (!nta || !Array.isArray(nta.oneOf) || nta[VARIANT_DISPATCH_ONEOF] !== true) {
    fail(
      "ActivityEventV2 contract",
      `ActivityV2DetailNTA must remain a oneOf schema marked with ${VARIANT_DISPATCH_ONEOF}: true`,
    );
  }
  const actualNtaVariants = new Set<string>();
  for (const item of nta.oneOf) {
    const ref = object(item)?.$ref;
    if (
      typeof ref !== "string" ||
      !ref.startsWith("#/components/schemas/")
    ) {
      fail(
        "ActivityEventV2 contract",
        "ActivityV2DetailNTA.oneOf must contain only local schema $refs",
      );
    }
    actualNtaVariants.add(ref.slice("#/components/schemas/".length));
  }
  const added = [...actualNtaVariants].filter(
    (name) => !EXPECTED_ACTIVITY_V2_DETAIL_NTA_VARIANTS.has(name),
  );
  const removed = [...EXPECTED_ACTIVITY_V2_DETAIL_NTA_VARIANTS].filter(
    (name) => !actualNtaVariants.has(name),
  );
  if (added.length > 0 || removed.length > 0) {
    fail(
      "ActivityEventV2 contract",
      `ActivityV2DetailNTA.oneOf variants drifted (added: ${JSON.stringify(added)}, removed: ${JSON.stringify(removed)}); update resolveActivityEventV2DetailVariant and EXPECTED_ACTIVITY_V2_DETAIL_NTA_VARIANTS together`,
    );
  }
}

/**
 * Fail closed around OpenAPI Generator's lack of native SSE support.
 *
 * Every successful `text/event-stream` response must be explicitly approved by
 * the overlay, and every approved operation must expose the narrow array-item
 * shape the pinned TypeScript template knows how to lower to one typed SSE
 * message. This prevents a future spec update from silently regenerating
 * another buffered `Promise<T[]>` client.
 */
export function assertSseContracts(
  document: unknown,
  target: SseTarget = "trading",
): void {
  const root = object(document);
  if (!root) {
    throw new Error("Cannot validate SSE contracts: OpenAPI document is not an object");
  }
  const paths = object(root.paths);
  if (!paths) {
    throw new Error("Cannot validate SSE contracts: OpenAPI document has no paths object");
  }

  let seenActivityEventV2SseItem = false;

  for (const [path, rawPathItem] of Object.entries(paths)) {
    const pathItem = resolveLocalRef(root, rawPathItem);
    if (!pathItem) {
      throw new Error(
        `Invalid SSE generation contract for path ${path}: path item reference is unresolved or cyclic`,
      );
    }

    for (const [method, rawOperation] of Object.entries(pathItem)) {
      if (!HTTP_METHODS.has(method)) continue;
      const operation = object(rawOperation);
      if (!operation) continue;

      const label = operationLabel(method, path, operation);
      const responses = object(operation.responses);
      let successfulSseSchema: JsonObject | undefined;
      let successfulSseCount = 0;
      let competingSuccessfulMedia: string | undefined;
      let unsupportedSuccessfulStatus: string | undefined;
      let contentfulNoContentStatus = false;

      for (const [status, rawResponse] of Object.entries(responses ?? {})) {
        if (!/^2(?:\d\d|XX)$/i.test(status)) continue;
        const response = resolveLocalRef(root, rawResponse);
        const content = object(response?.content);
        if (status !== "200" && status !== "204") {
          unsupportedSuccessfulStatus ??= status;
        }
        if (status === "204" && Object.keys(content ?? {}).length > 0) {
          contentfulNoContentStatus = true;
        }
        for (const [rawMediaType, rawMedia] of Object.entries(content ?? {})) {
          const mediaType = normalizedMediaType(rawMediaType);
          if (mediaType === "text/event-stream") {
            successfulSseCount += 1;
            successfulSseSchema = object(object(rawMedia)?.schema);
          } else {
            competingSuccessfulMedia ??= `${status} ${rawMediaType}`;
          }
        }
      }

      const hasMarker = Object.hasOwn(operation, SSE_MARKER);
      if (hasMarker && operation[SSE_MARKER] !== true) {
        fail(label, `${SSE_MARKER} must be true when present`);
      }
      const marked = operation[SSE_MARKER] === true;
      const companionExtension = SSE_EXTENSIONS.slice(1).find((name) =>
        Object.hasOwn(operation, name),
      );
      if (!marked && companionExtension) {
        fail(
          label,
          `${companionExtension} requires ${SSE_MARKER}: true`,
        );
      }
      if (successfulSseCount > 0 && !marked) {
        fail(
          label,
          `successful text/event-stream response is missing ${SSE_MARKER}`,
        );
      }
      if (marked && successfulSseCount === 0) {
        fail(
          label,
          `${SSE_MARKER} is present but no successful text/event-stream response exists`,
        );
      }
      if ((marked || successfulSseCount > 0) && unsupportedSuccessfulStatus) {
        fail(
          label,
          `successful status ${unsupportedSuccessfulStatus} is unsupported for SSE; use 200 and optionally an empty 204 response`,
        );
      }
      if ((marked || successfulSseCount > 0) && contentfulNoContentStatus) {
        fail(label, "SSE status 204 must not declare response content");
      }
      const parameters = [
        ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
        ...(Array.isArray(operation.parameters) ? operation.parameters : []),
      ];
      const hasSseParameterMarker = parameters.some((rawParameter) => {
        const parameter = resolveLocalRef(root, rawParameter);
        return (
          parameter?.[SSE_INITIAL_CURSOR_PARAM] !== undefined ||
          parameter?.[SSE_TERMINAL_PARAM] !== undefined ||
          parameter?.[SSE_LAST_EVENT_ID_PARAM] !== undefined
        );
      });
      if (!marked && hasSseParameterMarker) {
        fail(
          label,
          `SSE parameter extensions require ${SSE_MARKER}: true`,
        );
      }
      if (!marked) continue;
      if (successfulSseCount !== 1) {
        fail(
          label,
          `expected exactly one successful text/event-stream response, found ${successfulSseCount}`,
        );
      }
      if (competingSuccessfulMedia) {
        fail(
          label,
          `successful response has competing media type ${competingSuccessfulMedia}`,
        );
      }
      const itemSchema = object(successfulSseSchema?.items);
      const itemRef = itemSchema?.$ref;
      if (
        successfulSseSchema?.type !== "array" ||
        typeof itemRef !== "string" ||
        !itemRef.startsWith("#/components/schemas/") ||
        !resolveLocalRef(root, itemSchema)
      ) {
        fail(
          label,
          "response schema must be an array whose items use one model $ref",
        );
      }
      if (itemRef === "#/components/schemas/ActivityEventV2") {
        seenActivityEventV2SseItem = true;
      }
      assertStrictSseSchema(root, label, itemSchema, itemRef);

      const effectiveSecurity = Object.hasOwn(operation, "security")
        ? operation.security
        : root.security;
      if (
        effectiveSecurity !== undefined &&
        !Array.isArray(effectiveSecurity)
      ) {
        fail(label, "security must be an array");
      }
      const securitySchemes = object(object(root.components)?.securitySchemes);
      for (const rawRequirement of effectiveSecurity ?? []) {
        const requirement = object(rawRequirement);
        if (!requirement) {
          fail(label, "security requirements must be objects");
        }
        for (const schemeName of Object.keys(requirement)) {
          const rawScheme = securitySchemes?.[schemeName];
          const scheme = resolveLocalRef(root, rawScheme);
          if (!scheme) {
            fail(label, `security scheme ${schemeName} is unresolved`);
          }
          const type = scheme.type;
          const supported =
            type === "oauth2" ||
            (type === "http" &&
              (scheme.scheme === "basic" || scheme.scheme === "bearer")) ||
            (type === "apiKey" &&
              (scheme.in === "header" || scheme.in === "query"));
          if (!supported) {
            const location =
              type === "apiKey" && typeof scheme.in === "string"
                ? ` in ${scheme.in}`
                : "";
            fail(
              label,
              `security scheme ${schemeName} (${String(type)}${location}) cannot be emitted by the SSE template`,
            );
          }
        }
      }

      if (
        operation[SSE_RECONNECT] !== undefined &&
        typeof operation[SSE_RECONNECT] !== "boolean"
      ) {
        fail(label, `${SSE_RECONNECT} must be a boolean`);
      }

      let lastEventIdCount = 0;
      for (const rawParameter of parameters) {
        const parameter = resolveLocalRef(root, rawParameter);
        if (!parameter) {
          fail(label, "parameter reference is unresolved or cyclic");
        }
        for (const extension of [
          SSE_INITIAL_CURSOR_PARAM,
          SSE_TERMINAL_PARAM,
          SSE_LAST_EVENT_ID_PARAM,
        ]) {
          if (
            Object.hasOwn(parameter, extension) &&
            parameter[extension] !== true
          ) {
            fail(label, `${extension} must be true when present`);
          }
        }
        if (
          parameter[SSE_INITIAL_CURSOR_PARAM] === true &&
          parameter.in !== "query"
        ) {
          fail(
            label,
            `${SSE_INITIAL_CURSOR_PARAM} is only valid on query parameters`,
          );
        }
        if (parameter[SSE_TERMINAL_PARAM] === true && parameter.in !== "query") {
          fail(label, `${SSE_TERMINAL_PARAM} is only valid on query parameters`);
        }
        if (parameter[SSE_LAST_EVENT_ID_PARAM] === true) {
          lastEventIdCount += 1;
          if (
            parameter.in !== "header" ||
            typeof parameter.name !== "string" ||
            parameter.name.toLowerCase() !== "last-event-id"
          ) {
            fail(
              label,
              `${SSE_LAST_EVENT_ID_PARAM} must mark the Last-Event-ID header parameter`,
            );
          }
        }
      }
      if (lastEventIdCount > 1) {
        fail(label, `${SSE_LAST_EVENT_ID_PARAM} may mark at most one parameter`);
      }

      if (
        Object.hasOwn(operation, "servers") &&
        !Array.isArray(operation.servers)
      ) {
        fail(label, "operation servers must be an array");
      }
      if (
        Object.hasOwn(pathItem, "servers") &&
        !Array.isArray(pathItem.servers)
      ) {
        fail(label, "path-level servers must be an array");
      }
      const operationServers = Array.isArray(operation.servers)
        ? operation.servers
        : undefined;
      const pathServers = Array.isArray(pathItem.servers)
        ? pathItem.servers
        : undefined;
      if (
        operationServers === undefined &&
        pathServers !== undefined &&
        pathServers.length > 0
      ) {
        fail(
          label,
          "path-level servers cannot be emitted by the SSE template; copy them to the operation",
        );
      }
      const servers =
        operationServers ??
        (Array.isArray(root.servers) ? root.servers : []);
      for (const [index, rawServer] of servers.entries()) {
        const url = object(rawServer)?.url;
        let parsed: URL | undefined;
        try {
          parsed = typeof url === "string" ? new URL(url) : undefined;
        } catch {
          parsed = undefined;
        }
        if (
          !parsed ||
          parsed.protocol !== "https:" ||
          parsed.username !== "" ||
          parsed.password !== "" ||
          parsed.search !== "" ||
          parsed.hash !== "" ||
          /[{}'\\\r\n]/.test(url as string)
        ) {
          fail(
            label,
            `operation server ${index} must use a concrete HTTPS URL`,
          );
        }
      }
      const rootServers = Array.isArray(root.servers)
        ? root.servers
        : [];
      const actualRootServers = rootServers.map(
        (server) => object(server)?.url,
      );
      const expectedRootServers = RUNTIME_FALLBACK_SERVERS[target];
      if (
        actualRootServers.length !== expectedRootServers.length ||
        expectedRootServers.some(
          (url, index) => actualRootServers[index] !== url,
        )
      ) {
        fail(
          label,
          `root servers ${JSON.stringify(actualRootServers)} do not match the ${target} runtime hosts ${JSON.stringify(expectedRootServers)}; update the hand-maintained runtime host constants and this contract together`,
        );
      }

      const sandboxIndex = operation[SSE_SANDBOX_SERVER_INDEX];
      if (sandboxIndex !== undefined) {
        if (
          operationServers === undefined ||
          !Number.isInteger(sandboxIndex) ||
          (sandboxIndex as number) < 0 ||
          (sandboxIndex as number) >= operationServers.length
        ) {
          fail(
            label,
            `${SSE_SANDBOX_SERVER_INDEX} must reference an existing operation-level server`,
          );
        }
      }

      const idleTimeoutMs = operation[SSE_IDLE_TIMEOUT_MS];
      if (idleTimeoutMs !== undefined) {
        if (
          typeof idleTimeoutMs !== "number" ||
          !Number.isInteger(idleTimeoutMs) ||
          idleTimeoutMs < 1 ||
          idleTimeoutMs > MAX_TIMEOUT_MS
        ) {
          fail(
            label,
            `${SSE_IDLE_TIMEOUT_MS} must be a positive 32-bit integer`,
          );
        }
      }
    }
  }

  assertActivityEventV2Contract(root, target, seenActivityEventV2SseItem);
}
